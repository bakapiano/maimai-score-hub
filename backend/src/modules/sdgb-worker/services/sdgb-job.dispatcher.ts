import { Injectable, Logger, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  AddRivalPayload,
  AddRivalResult,
  GetRivalHashPayload,
  GetRivalHashResult,
  GetUserMapPayload,
  GetUserMapResult,
  ScanQrPayload,
  ScanQrResult,
} from '@maimai-score-hub/shared';

import { RedisService } from '../../../common/redis/redis.service';
import type { SdgbJobView } from './sdgb-job.view';
import { SdgbNatsRpcError, SdgbNatsRpcService } from './sdgb-nats-rpc.service';

const NATS_INFLIGHT_TTL_MS = 5 * 60 * 1000;
const SHARED_ADD_RIVAL_TTL_SECONDS = 10 * 60;
const SHARED_ADD_RIVAL_DEFAULT_TIMEOUT_MS = 90_000;
const SHARED_ADD_RIVAL_EXPIRY_GRACE_MS = 30_000;
const SHARED_ADD_RIVAL_POLL_MS = 250;

type SharedAddRivalRunningRecord = {
  status: 'running';
  jobId: string;
  idempotencyKey: string;
  startedAtMs: number;
  expiresAtMs: number;
  payload: AddRivalPayload;
  requesterTag: string | null;
  priority: number;
};

type SharedAddRivalTerminalRecord = {
  status: 'completed' | 'failed';
  jobId: string;
  idempotencyKey: string;
  view: SdgbJobView;
  completedAtMs: number;
};

type SharedAddRivalRecord =
  | SharedAddRivalRunningRecord
  | SharedAddRivalTerminalRecord;

function isRunningAddRivalRecord(
  record: SharedAddRivalRecord,
): record is SharedAddRivalRunningRecord {
  return record.status === 'running';
}

interface TrackedNatsAddRival {
  jobId: string;
  idempotencyKey: string;
  promise: Promise<SdgbJobView>;
  createdAtMs: number;
}

/**
 * Backend RPC façade for calling Go sdgb-worker over NATS Core Request-Reply.
 * Zero MongoDB `sdgb_jobs` writes and zero 500ms polling for all stateless RPCs.
 */
@Injectable()
export class SdgbJobDispatcher {
  private readonly logger = new Logger(SdgbJobDispatcher.name);
  private readonly natsAddRivalByJobId = new Map<string, TrackedNatsAddRival>();
  private readonly natsAddRivalByIdemKey = new Map<
    string,
    TrackedNatsAddRival
  >();

  constructor(
    private readonly natsRpc: SdgbNatsRpcService,
    @Optional() private readonly redis?: RedisService,
  ) {}

  async scanQr(
    payload: ScanQrPayload,
    opts?: DispatcherOptions,
  ): Promise<ScanQrResult> {
    return this.runNats('scan_qr', () =>
      this.natsRpc.scanQr(payload, {
        timeoutMs: opts?.timeoutMs,
        idempotencyKey: opts?.idempotencyKey,
      }),
    );
  }

  async getRivalHash(
    payload: GetRivalHashPayload,
    opts?: DispatcherOptions,
  ): Promise<
    GetRivalHashResult & { unchanged?: boolean; musicCount?: number }
  > {
    return this.runNats('get_rival_hash', () =>
      this.natsRpc.getRivalHash(
        { ...payload, prevHash: opts?.prevHash },
        {
          timeoutMs: opts?.timeoutMs,
          idempotencyKey: opts?.idempotencyKey,
        },
      ),
    );
  }

  async getUserMap(
    payload: GetUserMapPayload,
    opts?: DispatcherOptions,
  ): Promise<
    GetUserMapResult & {
      unchanged?: boolean;
      fingerprint?: string;
      distanceSum?: number;
      mapCount?: number;
    }
  > {
    return this.runNats('get_user_map', () =>
      this.natsRpc.getUserMap(
        { ...payload, prevFingerprint: opts?.prevFingerprint },
        {
          timeoutMs: opts?.timeoutMs,
          idempotencyKey: opts?.idempotencyKey,
        },
      ),
    );
  }

  async addRival(
    payload: AddRivalPayload,
    opts?: DispatcherOptions,
  ): Promise<AddRivalResult> {
    return this.runNats('add_rival', () =>
      this.natsRpc.addRival(payload, {
        timeoutMs: opts?.timeoutMs,
        idempotencyKey: opts?.idempotencyKey,
      }),
    );
  }

  async addRivalTerminal(
    payload: AddRivalPayload,
    opts: DispatcherOptions & { idempotencyKey: string },
  ): Promise<SdgbJobView> {
    const view = await this.enqueueAddRival(payload, opts);
    if (view.status === 'completed' || view.status === 'failed') {
      return view;
    }
    return this.waitForTerminal(view.id, {
      timeoutMs: opts.timeoutMs,
      idempotencyKey: opts.idempotencyKey,
    });
  }

  async enqueueAddRival(
    payload: AddRivalPayload,
    opts: DispatcherOptions & { idempotencyKey: string },
  ): Promise<SdgbJobView> {
    this.pruneTrackedAddRivals();
    const localExisting = this.natsAddRivalByIdemKey.get(opts.idempotencyKey);
    if (localExisting) {
      return buildSyntheticJobView({
        id: localExisting.jobId,
        jobType: 'add_rival',
        status: 'queued',
        payload,
        idempotencyKey: opts.idempotencyKey,
        requesterTag: opts.tag ?? null,
        priority: opts.priority ?? 0,
      });
    }

    if (this.redis) {
      const resolved = await this.claimOrResolveSharedAddRival(payload, opts);
      if (resolved.existingView) {
        return resolved.existingView;
      }
      const tracked = this.startTrackedNatsAddRival(
        payload,
        opts,
        resolved.claimedJobId,
        resolved.runningRecord,
      );
      return buildSyntheticJobView({
        id: tracked.jobId,
        jobType: 'add_rival',
        status: 'queued',
        payload,
        idempotencyKey: opts.idempotencyKey,
        requesterTag: opts.tag ?? null,
        priority: opts.priority ?? 0,
      });
    }

    const tracked = this.startTrackedNatsAddRival(payload, opts);
    return buildSyntheticJobView({
      id: tracked.jobId,
      jobType: 'add_rival',
      status: 'queued',
      payload,
      idempotencyKey: opts.idempotencyKey,
      requesterTag: opts.tag ?? null,
      priority: opts.priority ?? 0,
    });
  }

  async waitForTerminal(
    jobId: string,
    opts: { timeoutMs?: number; idempotencyKey?: string } = {},
  ): Promise<SdgbJobView> {
    const tracked = this.natsAddRivalByJobId.get(jobId);
    if (tracked) {
      return this.awaitTracked(tracked, opts.timeoutMs);
    }
    return this.waitForSharedAddRivalTerminal(jobId, opts);
  }

  private async runNats<T>(
    jobType: 'scan_qr' | 'get_rival_hash' | 'get_user_map' | 'add_rival',
    call: () => Promise<T>,
  ): Promise<T> {
    try {
      return await call();
    } catch (err) {
      if (err instanceof SdgbNatsRpcError) {
        throw new SdgbJobFailedError(
          buildSyntheticJobView({
            id: `nats:${randomUUID()}`,
            jobType,
            status: 'failed',
            payload: {},
            error: err.message,
            errorCode: err.code,
            failureClass: err.failureClass,
            outcomeUnknown: err.outcomeUnknown,
            lastWorkerId: err.workerMeta?.workerId ?? null,
          }),
        );
      }
      throw err;
    }
  }

  private sharedIdemKey(idempotencyKey: string): string {
    return this.redis!.key(`sdgb:add-rival:idem:${idempotencyKey}`);
  }

  private sharedJobKey(jobId: string): string {
    return this.redis!.key(`sdgb:add-rival:job:${jobId}`);
  }

  private async claimOrResolveSharedAddRival(
    payload: AddRivalPayload,
    opts: DispatcherOptions & { idempotencyKey: string },
  ): Promise<{
    claimedJobId?: string;
    runningRecord?: SharedAddRivalRunningRecord;
    existingView?: SdgbJobView;
  }> {
    const redis = this.redis!;
    const idemKey = this.sharedIdemKey(opts.idempotencyKey);
    const runTimeoutMs =
      opts.timeoutMs && opts.timeoutMs > 0
        ? opts.timeoutMs
        : SHARED_ADD_RIVAL_DEFAULT_TIMEOUT_MS;

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const now = Date.now();
      const jobId = `nats:${randomUUID()}`;
      const runningRecord: SharedAddRivalRunningRecord = {
        status: 'running',
        jobId,
        idempotencyKey: opts.idempotencyKey,
        startedAtMs: now,
        expiresAtMs: now + runTimeoutMs + SHARED_ADD_RIVAL_EXPIRY_GRACE_MS,
        payload,
        requesterTag: opts.tag ?? null,
        priority: opts.priority ?? 0,
      };

      const claimed = await redis.setNx(
        idemKey,
        JSON.stringify(runningRecord),
        SHARED_ADD_RIVAL_TTL_SECONDS * 1000,
      );
      if (claimed) {
        await redis
          .setJson(
            this.sharedJobKey(jobId),
            { idempotencyKey: opts.idempotencyKey },
            { ttlSeconds: SHARED_ADD_RIVAL_TTL_SECONDS },
          )
          .catch(() => undefined);
        return { claimedJobId: jobId, runningRecord };
      }

      const existing = await redis.getJson<SharedAddRivalRecord>(idemKey);
      if (!existing) {
        continue;
      }
      if (!isRunningAddRivalRecord(existing)) {
        return { existingView: existing.view };
      }
      if (Date.now() >= existing.expiresAtMs) {
        const resolvedView = await this.tryExpireSharedRunningRecord(existing);
        if (resolvedView) {
          return { existingView: resolvedView };
        }
        continue;
      }
      return {
        existingView: buildSyntheticJobView({
          id: existing.jobId,
          jobType: 'add_rival',
          status: 'queued',
          payload: existing.payload,
          idempotencyKey: existing.idempotencyKey,
          requesterTag: existing.requesterTag,
          priority: existing.priority,
        }),
      };
    }

    throw new Error(
      `Failed to claim shared add_rival state for ${opts.idempotencyKey}`,
    );
  }

  private async tryExpireSharedRunningRecord(
    running: SharedAddRivalRunningRecord,
  ): Promise<SdgbJobView | null> {
    const expiredView = this.buildExpiredAddRivalView(
      running.jobId,
      running.idempotencyKey,
      running.payload,
      'ADD_RIVAL_OWNER_EXPIRED',
      'Add-rival prerequisite coordinator expired before recording outcome',
    );
    return this.casSharedAddRivalTerminal(running, expiredView);
  }

  private async casSharedAddRivalTerminal(
    expectedRunning: SharedAddRivalRunningRecord,
    candidateView: SdgbJobView,
  ): Promise<SdgbJobView | null> {
    if (!this.redis) {
      return candidateView;
    }
    const idemKey = this.sharedIdemKey(expectedRunning.idempotencyKey);
    const terminalRecord: SharedAddRivalTerminalRecord = {
      status: candidateView.status === 'completed' ? 'completed' : 'failed',
      jobId: candidateView.id,
      idempotencyKey: expectedRunning.idempotencyKey,
      view: candidateView,
      completedAtMs: Date.now(),
    };
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const swapped = await this.redis.compareAndSetJson(
          idemKey,
          expectedRunning,
          terminalRecord,
          SHARED_ADD_RIVAL_TTL_SECONDS,
        );
        if (swapped) {
          await this.redis
            .setJson(
              this.sharedJobKey(candidateView.id),
              { idempotencyKey: expectedRunning.idempotencyKey },
              { ttlSeconds: SHARED_ADD_RIVAL_TTL_SECONDS },
            )
            .catch(() => undefined);
          return candidateView;
        }
        const winner = await this.redis.getJson<SharedAddRivalRecord>(idemKey);
        if (!winner) {
          return null;
        }
        if (!isRunningAddRivalRecord(winner)) {
          return winner.jobId === expectedRunning.jobId ? winner.view : null;
        }
        return null;
      } catch (err) {
        lastErr = err;
        this.logger.warn(
          `shared add_rival CAS attempt ${attempt + 1} failed job=${candidateView.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
        try {
          const reconciled =
            await this.redis.getJson<SharedAddRivalRecord>(idemKey);
          if (reconciled && !isRunningAddRivalRecord(reconciled)) {
            if (reconciled.jobId === expectedRunning.jobId) {
              return reconciled.view;
            }
            return null;
          }
        } catch (readErr) {
          lastErr = readErr;
        }
      }
    }
    throw new Error(
      `Shared add_rival terminal CAS indeterminate for job ${candidateView.id}: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
    );
  }

  private async waitForSharedAddRivalTerminal(
    jobId: string,
    opts: { timeoutMs?: number; idempotencyKey?: string },
  ): Promise<SdgbJobView> {
    if (!this.redis) {
      return this.buildExpiredAddRivalView(
        jobId,
        opts.idempotencyKey ?? null,
        {},
        'ADD_RIVAL_STATE_MISSING',
        `No local or shared NATS add_rival state found for ${jobId}`,
      );
    }

    const mapped = await this.redis.getJson<{ idempotencyKey?: string }>(
      this.sharedJobKey(jobId),
    );
    const idempotencyKey =
      mapped?.idempotencyKey ?? opts.idempotencyKey ?? null;
    if (!idempotencyKey) {
      return this.buildExpiredAddRivalView(
        jobId,
        null,
        {},
        'ADD_RIVAL_STATE_MISSING',
        `No shared NATS add_rival state found for ${jobId}`,
      );
    }

    const timeoutMs =
      opts.timeoutMs && opts.timeoutMs > 0
        ? opts.timeoutMs
        : SHARED_ADD_RIVAL_DEFAULT_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    const idemKey = this.sharedIdemKey(idempotencyKey);

    while (true) {
      const record = await this.redis.getJson<SharedAddRivalRecord>(idemKey);
      if (!record) {
        return this.buildExpiredAddRivalView(
          jobId,
          idempotencyKey,
          {},
          'ADD_RIVAL_STATE_MISSING',
          `Shared NATS add_rival state expired for ${jobId}`,
        );
      }
      if (record.jobId !== jobId) {
        return this.buildExpiredAddRivalView(
          jobId,
          idempotencyKey,
          {},
          'ADD_RIVAL_JOB_MISMATCH',
          `Shared NATS add_rival record belongs to ${record.jobId}, not ${jobId}`,
        );
      }
      if (!isRunningAddRivalRecord(record)) {
        return record.view;
      }
      const now = Date.now();
      if (now >= record.expiresAtMs) {
        const resolvedView = await this.tryExpireSharedRunningRecord(record);
        if (resolvedView) {
          return resolvedView;
        }
        continue;
      }
      if (now >= deadline) {
        throw new Error(`sdgb job ${jobId} timed out after ${timeoutMs}ms`);
      }
      const waitMs = Math.min(
        SHARED_ADD_RIVAL_POLL_MS,
        Math.max(1, Math.min(deadline, record.expiresAtMs) - now),
      );
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }

  private buildExpiredAddRivalView(
    jobId: string,
    idempotencyKey: string | null,
    payload: Record<string, unknown>,
    errorCode: string,
    error: string,
  ): SdgbJobView {
    return buildSyntheticJobView({
      id: jobId,
      jobType: 'add_rival',
      status: 'failed',
      payload,
      error,
      errorCode,
      failureClass: 'outcome_unknown',
      outcomeUnknown: true,
      idempotencyKey,
    });
  }

  private startTrackedNatsAddRival(
    payload: AddRivalPayload,
    opts: DispatcherOptions & { idempotencyKey: string },
    presetJobId?: string,
    runningRecord?: SharedAddRivalRunningRecord,
  ): TrackedNatsAddRival {
    this.pruneTrackedAddRivals();
    const existing = this.natsAddRivalByIdemKey.get(opts.idempotencyKey);
    if (existing) {
      return existing;
    }
    const jobId = presetJobId ?? `nats:${randomUUID()}`;
    const createdAtMs = Date.now();
    const trackedRef: { current?: TrackedNatsAddRival } = {};
    const evictIfSame = () => {
      if (
        trackedRef.current &&
        this.natsAddRivalByJobId.get(jobId) === trackedRef.current
      ) {
        this.natsAddRivalByJobId.delete(jobId);
      }
      if (
        trackedRef.current &&
        this.natsAddRivalByIdemKey.get(opts.idempotencyKey) ===
          trackedRef.current
      ) {
        this.natsAddRivalByIdemKey.delete(opts.idempotencyKey);
      }
    };
    const promise = this.natsRpc
      .addRival(payload, {
        timeoutMs: opts.timeoutMs,
        idempotencyKey: opts.idempotencyKey,
      })
      .then((result) =>
        buildSyntheticJobView({
          id: jobId,
          jobType: 'add_rival',
          status: 'completed',
          payload,
          result: {
            returnCode1: result.returnCode1,
            returnCode2: result.returnCode2,
          },
          idempotencyKey: opts.idempotencyKey,
          requesterTag: opts.tag ?? null,
          priority: opts.priority ?? 0,
          lastWorkerId: result.workerMeta?.workerId ?? null,
        }),
      )
      .catch((err: unknown) => {
        const rpcErr = err instanceof SdgbNatsRpcError ? err : null;
        return buildSyntheticJobView({
          id: jobId,
          jobType: 'add_rival',
          status: 'failed',
          payload,
          error: err instanceof Error ? err.message : String(err),
          errorCode: rpcErr?.code ?? 'NATS_RPC_ERROR',
          failureClass: rpcErr?.failureClass ?? null,
          outcomeUnknown: rpcErr?.outcomeUnknown ?? false,
          idempotencyKey: opts.idempotencyKey,
          requesterTag: opts.tag ?? null,
          priority: opts.priority ?? 0,
          lastWorkerId: rpcErr?.workerMeta?.workerId ?? null,
        });
      })
      .then(async (view) => {
        if (runningRecord) {
          try {
            const finalView = await this.casSharedAddRivalTerminal(
              runningRecord,
              view,
            );
            if (!finalView) {
              evictIfSame();
              throw new Error(
                `Shared add_rival terminal transition lost ownership for job ${view.id}`,
              );
            }
            return finalView;
          } catch (casErr) {
            evictIfSame();
            throw casErr;
          }
        }
        return view;
      });
    void promise.catch(() => undefined);

    const tracked: TrackedNatsAddRival = {
      jobId,
      idempotencyKey: opts.idempotencyKey,
      promise,
      createdAtMs,
    };
    trackedRef.current = tracked;
    this.natsAddRivalByJobId.set(jobId, tracked);
    this.natsAddRivalByIdemKey.set(opts.idempotencyKey, tracked);
    return tracked;
  }

  private async awaitTracked(
    tracked: TrackedNatsAddRival,
    timeoutMs?: number,
  ): Promise<SdgbJobView> {
    if (!timeoutMs || timeoutMs <= 0) {
      return tracked.promise;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        tracked.promise,
        new Promise<SdgbJobView>((_, reject) => {
          timer = setTimeout(() => {
            reject(
              new Error(
                `sdgb job ${tracked.jobId} timed out after ${timeoutMs}ms`,
              ),
            );
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private pruneTrackedAddRivals(): void {
    const cutoff = Date.now() - NATS_INFLIGHT_TTL_MS;
    for (const [jobId, entry] of this.natsAddRivalByJobId.entries()) {
      if (entry.createdAtMs < cutoff) {
        this.natsAddRivalByJobId.delete(jobId);
        this.natsAddRivalByIdemKey.delete(entry.idempotencyKey);
      }
    }
  }
}

export interface DispatcherOptions {
  timeoutMs?: number;
  tag?: string;
  priority?: number;
  idempotencyKey?: string;
  prevHash?: string;
  prevFingerprint?: string;
}

export class SdgbJobFailedError extends Error {
  readonly jobId: string;
  readonly outcomeUnknown: boolean;
  readonly failureClass: SdgbJobView['failureClass'];

  constructor(job: SdgbJobView) {
    super(job.error ?? `sdgb job ${job.id} failed`);
    this.name = 'SdgbJobFailedError';
    this.jobId = job.id;
    this.outcomeUnknown = job.outcomeUnknown;
    this.failureClass = job.failureClass;
  }
}

function buildSyntheticJobView(input: {
  id: string;
  jobType: SdgbJobView['jobType'];
  status: SdgbJobView['status'];
  payload: Record<string, unknown>;
  result?: Record<string, unknown> | null;
  error?: string | null;
  errorCode?: string | null;
  failureClass?: SdgbJobView['failureClass'];
  outcomeUnknown?: boolean;
  idempotencyKey?: string | null;
  requesterTag?: string | null;
  priority?: number;
  lastWorkerId?: string | null;
}): SdgbJobView {
  const nowIso = new Date().toISOString();
  return {
    id: input.id,
    jobType: input.jobType,
    lane:
      input.jobType === 'get_rival_hash' || input.jobType === 'get_user_map'
        ? 'probe'
        : 'interactive',
    routingVersion: 2,
    priority: input.priority ?? 0,
    idempotencyKey: input.idempotencyKey ?? null,
    status: input.status,
    stage: null,
    cleanupStatus: 'not_required',
    cleanupErrorCode: null,
    cleanupUpdatedAt: null,
    cleanupBlockedUntil: null,
    progress: null,
    payload: input.payload,
    result: input.result ?? null,
    resultStorage: input.result ? 'inline' : null,
    resultRef: null,
    resultSummary: null,
    error: input.error ?? null,
    errorCode: input.errorCode ?? null,
    executionToken: null,
    executionWorkerId: null,
    executionMembershipEpoch: null,
    executionNetworkEpoch: null,
    attempt: 0,
    maxAttempts: 1,
    retryAt: null,
    retryReason: null,
    failureClass: input.failureClass ?? null,
    lastWorkerId: input.lastWorkerId ?? null,
    outcomeUnknown: input.outcomeUnknown ?? false,
    requesterTag: input.requesterTag ?? null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}
