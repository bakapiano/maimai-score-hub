import { Injectable, Optional } from '@nestjs/common';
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

import { SdgbJobService } from './sdgb-job.service';
import type { SdgbJobView } from './sdgb-job.view';
import { SdgbNatsRpcError, SdgbNatsRpcService } from './sdgb-nats-rpc.service';

const NATS_INFLIGHT_TTL_MS = 5 * 60 * 1000;

interface TrackedNatsAddRival {
  jobId: string;
  idempotencyKey: string;
  promise: Promise<SdgbJobView>;
  createdAtMs: number;
}

/**
 * Sugar for backend-side producers that want to call sdgb-worker like a
 * function: enqueue + waitForCompletion in one shot. Keeps consumers
 * (CabinetService, AutoUpdateScheduler) free of the polling/error-handling
 * boilerplate.
 *
 * When `SDGB_TRANSPORT=nats` is enabled, interactive & stateless RPCs execute
 * directly over NATS Core Request-Reply with zero MongoDB `sdgb_jobs` writes
 * and zero 500ms polling.
 */
@Injectable()
export class SdgbJobDispatcher {
  private readonly natsAddRivalByJobId = new Map<string, TrackedNatsAddRival>();
  private readonly natsAddRivalByIdemKey = new Map<
    string,
    TrackedNatsAddRival
  >();

  constructor(
    private readonly jobs: SdgbJobService,
    @Optional() private readonly natsRpc?: SdgbNatsRpcService,
  ) {}

  async scanQr(
    payload: ScanQrPayload,
    opts?: DispatcherOptions,
  ): Promise<ScanQrResult> {
    if (this.natsRpc?.isEnabled()) {
      return this.runNats('scan_qr', () =>
        this.natsRpc!.scanQr(payload, {
          timeoutMs: opts?.timeoutMs,
          idempotencyKey: opts?.idempotencyKey,
        }),
      );
    }
    return this.run<ScanQrResult>('scan_qr', payload, opts);
  }

  async getRivalHash(
    payload: GetRivalHashPayload,
    opts?: DispatcherOptions,
  ): Promise<
    GetRivalHashResult & { unchanged?: boolean; musicCount?: number }
  > {
    if (this.natsRpc?.isEnabled()) {
      return this.runNats('get_rival_hash', () =>
        this.natsRpc!.getRivalHash(
          { ...payload, prevHash: opts?.prevHash },
          {
            timeoutMs: opts?.timeoutMs,
            idempotencyKey: opts?.idempotencyKey,
          },
        ),
      );
    }
    return this.run<GetRivalHashResult>('get_rival_hash', payload, opts);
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
    if (this.natsRpc?.isEnabled()) {
      return this.runNats('get_user_map', () =>
        this.natsRpc!.getUserMap(
          { ...payload, prevFingerprint: opts?.prevFingerprint },
          {
            timeoutMs: opts?.timeoutMs,
            idempotencyKey: opts?.idempotencyKey,
          },
        ),
      );
    }
    return this.run<GetUserMapResult>('get_user_map', payload, opts);
  }

  async addRival(
    payload: AddRivalPayload,
    opts?: DispatcherOptions,
  ): Promise<AddRivalResult> {
    if (this.natsRpc?.isEnabled()) {
      return this.runNats('add_rival', () =>
        this.natsRpc!.addRival(payload, {
          timeoutMs: opts?.timeoutMs,
          idempotencyKey: opts?.idempotencyKey,
        }),
      );
    }
    return this.run<AddRivalResult>('add_rival', payload, opts);
  }

  async addRivalTerminal(
    payload: AddRivalPayload,
    opts: DispatcherOptions & { idempotencyKey: string },
  ): Promise<SdgbJobView> {
    if (this.natsRpc?.isEnabled()) {
      const tracked = this.startTrackedNatsAddRival(payload, opts);
      return this.awaitTracked(tracked, opts.timeoutMs);
    }
    const enqueued = await this.enqueueAddRival(payload, opts);
    return this.waitForTerminal(enqueued.id, opts);
  }

  async enqueueAddRival(
    payload: AddRivalPayload,
    opts: DispatcherOptions & { idempotencyKey: string },
  ): Promise<SdgbJobView> {
    if (this.natsRpc?.isEnabled()) {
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
    return this.jobs.enqueue({
      jobType: 'add_rival',
      payload,
      requesterTag: opts.tag ?? null,
      idempotencyKey: opts.idempotencyKey,
      priority: opts.priority,
    });
  }

  async waitForTerminal(
    jobId: string,
    opts: { timeoutMs?: number } = {},
  ): Promise<SdgbJobView> {
    const tracked = this.natsAddRivalByJobId.get(jobId);
    if (tracked) {
      return this.awaitTracked(tracked, opts.timeoutMs);
    }
    return this.jobs.waitForTerminal(jobId, opts);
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

  private startTrackedNatsAddRival(
    payload: AddRivalPayload,
    opts: DispatcherOptions & { idempotencyKey: string },
  ): TrackedNatsAddRival {
    this.pruneTrackedAddRivals();
    const existing = this.natsAddRivalByIdemKey.get(opts.idempotencyKey);
    if (existing) {
      return existing;
    }
    const jobId = `nats:${randomUUID()}`;
    const createdAtMs = Date.now();
    const promise = this.natsRpc!.addRival(payload, {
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
      });

    const tracked: TrackedNatsAddRival = {
      jobId,
      idempotencyKey: opts.idempotencyKey,
      promise,
      createdAtMs,
    };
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

  private async run<T>(
    jobType: 'scan_qr' | 'get_rival_hash' | 'get_user_map' | 'add_rival',
    payload: Record<string, unknown>,
    opts?: DispatcherOptions,
  ): Promise<T> {
    const enqueued = await this.jobs.enqueue({
      jobType,
      payload,
      requesterTag: opts?.tag ?? null,
      idempotencyKey: opts?.idempotencyKey ?? null,
      priority: opts?.priority,
    });
    const finished = await this.jobs.waitForTerminal(enqueued.id, {
      timeoutMs: opts?.timeoutMs,
      deleteAfterRead: !opts?.idempotencyKey,
    });
    if (finished.status === 'failed') {
      throw new SdgbJobFailedError(finished);
    }
    if (!finished.result) {
      throw new Error(`sdgb job ${enqueued.id} returned no result`);
    }
    return finished.result as T;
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
