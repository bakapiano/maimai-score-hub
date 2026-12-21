import { Injectable, Logger, Optional } from '@nestjs/common';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  sdgbProtoV1,
  type AddRivalPayload,
  type AddRivalResult,
  type GetRivalHashPayload,
  type GetRivalHashResult,
  type GetUserMapPayload,
  type GetUserMapResult,
  type ScanQrPayload,
  type ScanQrResult,
  type SdgbFailureClass,
  type SdgbJobStage,
  type SdgbSessionCleanupStatus,
  type SdgbWorkerUserMusicDetail,
} from '@maimai-score-hub/shared';
import type { Subscription } from 'nats';

import { MetricsService } from '../../observability/services/metrics.service';
import {
  SdgbNatsClientService,
  isNatsNoResponders,
  isNatsTimeout,
} from './sdgb-nats-client.service';
import {
  decodeMusicEntryListZstd,
  decodeUserMapEntryListZstd,
  decodeUserMusicDetailListZstd,
  toBigIntOrZero,
  toSdgbCleanupStatus,
  toSdgbFailureClass,
  toSdgbJobStage,
  toWorkerMetaView,
  type WorkerMetaView,
} from './sdgb-nats-codec';

export type SdgbNatsWorkerClass = 'stable' | 'recoverable';

export const SDGB_INTERACTIVE_FAILOVER_ORDER: readonly SdgbNatsWorkerClass[] = [
  'stable',
  'recoverable',
];

export const SDGB_PROBE_FAILOVER_ORDER: readonly SdgbNatsWorkerClass[] = [
  'recoverable',
  'stable',
];

const DEFAULT_INTERACTIVE_TIMEOUT_MS = 15_000;
const DEFAULT_SCAN_QR_TIMEOUT_MS = 30_000;
const DEFAULT_GET_MUSIC_SCORE_TIMEOUT_MS = 180_000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 20_000;
const DEFAULT_PING_TIMEOUT_MS = 5_000;

export interface SdgbNatsRpcCallOptions {
  timeoutMs?: number;
  traceId?: string;
  idempotencyKey?: string;
  preferredClass?: SdgbNatsWorkerClass;
}

export interface GetRivalHashRpcResult extends GetRivalHashResult {
  unchanged: boolean;
  musicCount: number;
  workerMeta?: WorkerMetaView;
}

export interface GetUserMapRpcResult extends GetUserMapResult {
  unchanged: boolean;
  fingerprint: string;
  distanceSum: number;
  mapCount: number;
  workerMeta?: WorkerMetaView;
}

export interface ScanQrRpcResult extends ScanQrResult {
  musicCount: number;
  workerMeta?: WorkerMetaView;
}

export interface AddRivalRpcResult extends AddRivalResult {
  workerMeta?: WorkerMetaView;
}

export interface GetMusicScoreProgressUpdate {
  jobId: string;
  stage: SdgbJobStage | null;
  cleanupStatus: SdgbSessionCleanupStatus | null;
  cleanupErrorCode: string | null;
  cleanupBlockedUntil: Date | null;
  detailsFetched: number;
  workerMeta?: WorkerMetaView;
  err?: {
    code: string;
    failureClass: SdgbFailureClass | null;
    message: string;
    outcomeUnknown: boolean;
  };
}

export interface GetMusicScoreExecRpcResult {
  jobId: string;
  cabinetUserId: number;
  musicDetails: SdgbWorkerUserMusicDetail[];
  detailsCount: number;
  cleanupStatus: SdgbSessionCleanupStatus;
  cleanupErrorCode: string | null;
  cleanupBlockedUntil: Date | null;
  workerMeta?: WorkerMetaView;
  err?: {
    code: string;
    failureClass: SdgbFailureClass | null;
    message: string;
    outcomeUnknown: boolean;
  };
}

export interface CleanupSessionInput {
  jobId: string;
  workerId?: string | null;
  cabinetUserId: number;
  loginDateTime?: number;
  accessCode?: string;
  cookieHeader?: string;
  entryToken?: string;
  segaIdAuthKey?: string;
  timeoutMs?: number;
  totalBudgetMs?: number;
  signal?: AbortSignal;
  traceId?: string;
}

export interface CleanupSessionRpcResult {
  jobId: string;
  cleaned: boolean;
  verifiedLoggedOut: boolean;
  cleanupStatus: SdgbSessionCleanupStatus;
  cleanupErrorCode: string | null;
  cleanupBlockedUntil: Date | null;
  workerMeta?: WorkerMetaView;
  err?: {
    code: string;
    failureClass: SdgbFailureClass | null;
    message: string;
    outcomeUnknown: boolean;
  };
}

export interface PingRpcResult {
  ok: boolean;
  nonce: string;
  workerMeta?: WorkerMetaView;
  uptimeSec: number;
  activeJobs: number;
  circuitState: string;
  fakeUpstream: boolean;
  capabilities: string[];
  err?: {
    code: string;
    failureClass: SdgbFailureClass | null;
    message: string;
    outcomeUnknown: boolean;
  };
}

export class SdgbNatsRpcError extends Error {
  readonly code: string;
  readonly failureClass: SdgbFailureClass | null;
  readonly outcomeUnknown: boolean;
  readonly workerMeta?: WorkerMetaView;

  constructor(input: {
    code: string;
    message: string;
    failureClass?: SdgbFailureClass | null;
    outcomeUnknown?: boolean;
    workerMeta?: WorkerMetaView;
  }) {
    super(input.message || input.code || 'sdgb NATS RPC failed');
    this.name = 'SdgbNatsRpcError';
    this.code = input.code || 'SDGB_RPC_ERROR';
    this.failureClass = input.failureClass ?? null;
    this.outcomeUnknown = Boolean(input.outcomeUnknown);
    this.workerMeta = input.workerMeta;
  }
}

export function interactiveSubject(
  workerClass: SdgbNatsWorkerClass,
  method: string,
): string {
  return `sdgb.interactive.${workerClass}.${method}`;
}

export function workerSubject(workerId: string, method: string): string {
  return `sdgb.worker.${workerId}.${method}`;
}

export function progressSubject(jobId: string): string {
  return `sdgb.progress.${jobId}`;
}

@Injectable()
export class SdgbNatsRpcService {
  private readonly logger = new Logger(SdgbNatsRpcService.name);

  constructor(
    private readonly nats: SdgbNatsClientService,
    @Optional() private readonly metrics?: MetricsService,
  ) {}

  isEnabled(): boolean {
    return this.nats.isNatsEnabled();
  }

  async scanQr(
    payload: ScanQrPayload,
    opts?: SdgbNatsRpcCallOptions,
  ): Promise<ScanQrRpcResult> {
    return this.observeRpc(
      'scan_qr',
      'interactive',
      opts?.preferredClass ?? 'stable',
      async () => {
        const req = create(sdgbProtoV1.ScanQrReqSchema, {
          qrCode: payload.qrCode,
          callerUid: toBigIntOrZero(payload.callerUid),
          ...(payload.skipMusic !== undefined
            ? { skipMusic: payload.skipMusic }
            : {}),
        });
        const reply = await this.requestInteractiveWithFailover(
          'scan_qr',
          toBinary(sdgbProtoV1.ScanQrReqSchema, req),
          {
            ...opts,
            timeoutMs: opts?.timeoutMs ?? DEFAULT_SCAN_QR_TIMEOUT_MS,
            allowTimeoutFailover: true,
          },
        );
        const resp = fromBinary(sdgbProtoV1.ScanQrRespSchema, reply.data);
        const workerMeta = toWorkerMetaView(resp.workerMeta);
        this.throwIfRpcError(resp.err, workerMeta);

        const music = decodeMusicEntryListZstd(resp.musicZstd);
        return {
          cabinetUserId: Number(resp.cabinetUserId),
          ...(resp.rivalName ? { rivalName: resp.rivalName } : {}),
          hash: resp.hash,
          music,
          musicCount: resp.musicCount || music.length,
          ...(resp.playerRating !== undefined
            ? { playerRating: resp.playerRating }
            : {}),
          ...(resp.totalAwake !== undefined
            ? { totalAwake: resp.totalAwake }
            : {}),
          ...(resp.lastRomVersion !== undefined
            ? { lastRomVersion: resp.lastRomVersion }
            : {}),
          ...(resp.lastDataVersion !== undefined
            ? { lastDataVersion: resp.lastDataVersion }
            : {}),
          workerMeta,
        };
      },
    );
  }

  async addRival(
    payload: AddRivalPayload,
    opts?: SdgbNatsRpcCallOptions,
  ): Promise<AddRivalRpcResult> {
    return this.observeRpc(
      'add_rival',
      'interactive',
      opts?.preferredClass ?? 'stable',
      async () => {
        const req = create(sdgbProtoV1.AddRivalReqSchema, {
          botCabinetUserId: toBigIntOrZero(payload.botCabinetUserId),
          targetCabinetUserId: toBigIntOrZero(payload.targetCabinetUserId),
          idempotencyKey: opts?.idempotencyKey ?? '',
        });
        try {
          const reply = await this.requestInteractiveWithFailover(
            'add_rival',
            toBinary(sdgbProtoV1.AddRivalReqSchema, req),
            {
              ...opts,
              timeoutMs: opts?.timeoutMs ?? DEFAULT_INTERACTIVE_TIMEOUT_MS,
              // Never blindly fail over on timeout for side-effecting add_rival:
              // NO_RESPONDERS means no worker received it (safe failover), whereas
              // timeout means the upstream call may have already succeeded.
              allowTimeoutFailover: false,
            },
          );
          const resp = fromBinary(sdgbProtoV1.AddRivalRespSchema, reply.data);
          const workerMeta = toWorkerMetaView(resp.workerMeta);
          this.throwIfRpcError(resp.err, workerMeta);
          return {
            returnCode1: resp.returnCode1,
            returnCode2: resp.returnCode2,
            workerMeta,
          };
        } catch (err) {
          if (isNatsTimeout(err)) {
            throw new SdgbNatsRpcError({
              code: 'ADD_RIVAL_TIMEOUT',
              message: err instanceof Error ? err.message : String(err),
              failureClass: 'outcome_unknown',
              outcomeUnknown: true,
            });
          }
          throw err;
        }
      },
    );
  }

  async getRivalHash(
    payload: GetRivalHashPayload & { prevHash?: string },
    opts?: SdgbNatsRpcCallOptions,
  ): Promise<GetRivalHashRpcResult> {
    return this.observeRpc(
      'get_rival_hash',
      'probe',
      opts?.preferredClass ?? 'recoverable',
      async () => {
        const req = create(sdgbProtoV1.GetRivalHashReqSchema, {
          cabinetUserId: toBigIntOrZero(payload.cabinetUserId),
          callerUid: toBigIntOrZero(payload.callerUid),
          prevHash: payload.prevHash ?? '',
        });
        const reply = await this.requestInteractiveWithFailover(
          'get_rival_hash',
          toBinary(sdgbProtoV1.GetRivalHashReqSchema, req),
          {
            ...opts,
            // Probe lane (289k/day): route to recoverable (101) first and fall back
            // to stable (Azure) only when recoverable is unavailable/draining.
            preferredClass: opts?.preferredClass ?? 'recoverable',
            timeoutMs: opts?.timeoutMs ?? DEFAULT_INTERACTIVE_TIMEOUT_MS,
            allowTimeoutFailover: true,
          },
        );
        const resp = fromBinary(sdgbProtoV1.GetRivalHashRespSchema, reply.data);
        const workerMeta = toWorkerMetaView(resp.workerMeta);
        this.throwIfRpcError(resp.err, workerMeta);

        if (resp.unchanged) {
          return {
            unchanged: true,
            hash: resp.hash,
            music: [],
            musicCount: resp.musicCount,
            workerMeta,
          };
        }
        const music = decodeMusicEntryListZstd(resp.musicZstd);
        return {
          unchanged: false,
          hash: resp.hash,
          music,
          musicCount: resp.musicCount || music.length,
          workerMeta,
        };
      },
    );
  }

  async getUserMap(
    payload: GetUserMapPayload & { prevFingerprint?: string },
    opts?: SdgbNatsRpcCallOptions,
  ): Promise<GetUserMapRpcResult> {
    return this.observeRpc(
      'get_user_map',
      'probe',
      opts?.preferredClass ?? 'recoverable',
      async () => {
        const req = create(sdgbProtoV1.GetUserMapReqSchema, {
          cabinetUserId: toBigIntOrZero(payload.cabinetUserId),
          prevFingerprint: payload.prevFingerprint ?? '',
        });
        const reply = await this.requestInteractiveWithFailover(
          'get_user_map',
          toBinary(sdgbProtoV1.GetUserMapReqSchema, req),
          {
            ...opts,
            // Probe lane: route to recoverable (101) first and fall back to stable
            // (Azure) only when recoverable is unavailable/draining.
            preferredClass: opts?.preferredClass ?? 'recoverable',
            timeoutMs: opts?.timeoutMs ?? DEFAULT_INTERACTIVE_TIMEOUT_MS,
            allowTimeoutFailover: true,
          },
        );
        const resp = fromBinary(sdgbProtoV1.GetUserMapRespSchema, reply.data);
        const workerMeta = toWorkerMetaView(resp.workerMeta);
        this.throwIfRpcError(resp.err, workerMeta);

        if (resp.unchanged) {
          return {
            unchanged: true,
            fingerprint: resp.fingerprint,
            distanceSum: Number(resp.distanceSum),
            maps: [],
            mapCount: resp.mapCount,
            workerMeta,
          };
        }
        const maps = decodeUserMapEntryListZstd(resp.mapsZstd);
        return {
          unchanged: false,
          fingerprint: resp.fingerprint,
          distanceSum: Number(resp.distanceSum),
          maps,
          mapCount: resp.mapCount || maps.length,
          workerMeta,
        };
      },
    );
  }

  async executeGetMusicScore(input: {
    jobId: string;
    qrCode: string;
    expectedCabinetUserId: number;
    timeoutMs?: number;
    traceId?: string;
    onProgress?: (event: GetMusicScoreProgressUpdate) => Promise<void> | void;
  }): Promise<GetMusicScoreExecRpcResult> {
    return this.observeRpc(
      'get_music_score',
      'interactive',
      'stable',
      async () => {
        const progSubj = progressSubject(input.jobId);
        let sub: Subscription | null = null;
        if (input.onProgress) {
          const onProgress = input.onProgress;
          sub = await this.nats.subscribe(progSubj, async (msg) => {
            try {
              const ev = fromBinary(
                sdgbProtoV1.GetMusicScoreProgressEventSchema,
                msg.data,
              );
              await onProgress(this.parseProgressEvent(ev));
            } catch (err) {
              this.logger.warn(
                `Failed to handle progress event for job=${input.jobId}: ${errorMessage(err)}`,
              );
            }
          });
        }

        try {
          const req = create(sdgbProtoV1.GetMusicScoreExecReqSchema, {
            jobId: input.jobId,
            qrCode: input.qrCode,
            expectedCabinetUserId: toBigIntOrZero(input.expectedCabinetUserId),
            progressSubject: progSubj,
          });
          let reply: Awaited<
            ReturnType<SdgbNatsRpcService['requestInteractiveWithFailover']>
          >;
          try {
            reply = await this.requestInteractiveWithFailover(
              'get_music_score',
              toBinary(sdgbProtoV1.GetMusicScoreExecReqSchema, req),
              {
                timeoutMs:
                  input.timeoutMs ?? DEFAULT_GET_MUSIC_SCORE_TIMEOUT_MS,
                traceId: input.traceId,
                // Never retry get_music_score on timeout because login may have happened.
                allowTimeoutFailover: false,
              },
            );
          } catch (err) {
            if (isNatsTimeout(err)) {
              throw new SdgbNatsRpcError({
                code: 'GET_MUSIC_SCORE_TIMEOUT',
                message: err instanceof Error ? err.message : String(err),
                failureClass: 'timeout',
                outcomeUnknown: true,
              });
            }
            throw err;
          }
          const resp = fromBinary(
            sdgbProtoV1.GetMusicScoreExecRespSchema,
            reply.data,
          );
          const workerMeta = toWorkerMetaView(resp.workerMeta);
          const err = this.parseRpcError(resp.err);
          const musicDetails =
            !err && resp.musicDetailsZstd.byteLength > 0
              ? decodeUserMusicDetailListZstd(resp.musicDetailsZstd)
              : [];
          return {
            jobId: resp.jobId || input.jobId,
            cabinetUserId: Number(resp.cabinetUserId),
            musicDetails,
            detailsCount: resp.detailsCount || musicDetails.length,
            cleanupStatus:
              toSdgbCleanupStatus(resp.cleanupStatus) ?? 'unconfirmed',
            cleanupErrorCode: resp.cleanupErrorCode || null,
            cleanupBlockedUntil: toDateOrNull(resp.cleanupBlockedUntilUnixMs),
            workerMeta,
            ...(err ? { err } : {}),
          };
        } finally {
          sub?.unsubscribe();
        }
      },
    );
  }

  async cleanupSession(
    input: CleanupSessionInput,
  ): Promise<CleanupSessionRpcResult> {
    return this.observeRpc(
      'cleanup_session',
      'interactive',
      'stable',
      async () => {
        const req = create(sdgbProtoV1.CleanupSessionReqSchema, {
          jobId: input.jobId,
          cabinetUserId: toBigIntOrZero(input.cabinetUserId),
          loginDateTime: toBigIntOrZero(input.loginDateTime),
          accessCode: input.accessCode ?? '',
          cookieHeader: input.cookieHeader ?? '',
          entryToken: input.entryToken ?? '',
          segaIdAuthKey: input.segaIdAuthKey ?? '',
        });
        const reqBytes = toBinary(sdgbProtoV1.CleanupSessionReqSchema, req);
        const timeoutMs = input.timeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
        const subjects: string[] = [];
        if (input.workerId) {
          subjects.push(workerSubject(input.workerId, 'cleanup_session'));
        }
        subjects.push(
          interactiveSubject('stable', 'cleanup_session'),
          interactiveSubject('recoverable', 'cleanup_session'),
        );

        const reply = await this.requestSubjectsInOrder(subjects, reqBytes, {
          timeoutMs,
          totalBudgetMs: input.totalBudgetMs,
          signal: input.signal,
          traceId: input.traceId,
          allowTimeoutFailover: true,
        });
        const resp = fromBinary(
          sdgbProtoV1.CleanupSessionRespSchema,
          reply.data,
        );
        const err = this.parseRpcError(resp.err);
        return {
          jobId: resp.jobId || input.jobId,
          cleaned: resp.cleaned,
          verifiedLoggedOut: resp.verifiedLoggedOut,
          cleanupStatus:
            toSdgbCleanupStatus(resp.cleanupStatus) ?? 'unconfirmed',
          cleanupErrorCode: resp.cleanupErrorCode || null,
          cleanupBlockedUntil: toDateOrNull(resp.cleanupBlockedUntilUnixMs),
          workerMeta: toWorkerMetaView(resp.workerMeta),
          ...(err ? { err } : {}),
        };
      },
    );
  }

  async ping(
    opts: {
      workerId?: string;
      workerClass?: SdgbNatsWorkerClass;
      runUpstreamHealthCheck?: boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<PingRpcResult> {
    const nonce = randomUUID();
    const req = create(sdgbProtoV1.PingReqSchema, {
      nonce,
      runUpstreamHealthCheck: Boolean(opts.runUpstreamHealthCheck),
    });
    const reqBytes = toBinary(sdgbProtoV1.PingReqSchema, req);
    const timeoutMs = opts.timeoutMs ?? DEFAULT_PING_TIMEOUT_MS;
    const subjects = opts.workerId
      ? [workerSubject(opts.workerId, 'ping')]
      : opts.workerClass
        ? [interactiveSubject(opts.workerClass, 'ping')]
        : [
            interactiveSubject('stable', 'ping'),
            interactiveSubject('recoverable', 'ping'),
          ];

    const reply = await this.requestSubjectsInOrder(subjects, reqBytes, {
      timeoutMs,
      allowTimeoutFailover: true,
    });
    const resp = fromBinary(sdgbProtoV1.PingRespSchema, reply.data);
    const err = this.parseRpcError(resp.err);
    return {
      ok: resp.ok,
      nonce: resp.nonce,
      workerMeta: toWorkerMetaView(resp.workerMeta),
      uptimeSec: Number(resp.uptimeSec),
      activeJobs: resp.activeJobs,
      circuitState: resp.circuitState,
      fakeUpstream: resp.fakeUpstream,
      capabilities: [...resp.capabilities],
      ...(err ? { err } : {}),
    };
  }

  private async observeRpc<
    T extends {
      workerMeta?: WorkerMetaView;
      unchanged?: boolean;
      err?: { code: string };
    },
  >(
    method: string,
    lane: 'interactive' | 'probe',
    fallbackWorkerClass: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const startedAt = performance.now();
    try {
      const result = await fn();
      const durationSeconds = (performance.now() - startedAt) / 1000;
      const workerClass = result.workerMeta?.workerClass || fallbackWorkerClass;
      const hasErr = Boolean(result.err);
      this.metrics?.recordSdgbRpc({
        method,
        lane,
        workerClass,
        status: hasErr ? 'error' : 'ok',
        unchanged: Boolean(result.unchanged),
        errorCode: result.err?.code ?? null,
        durationSeconds,
      });
      return result;
    } catch (err) {
      const durationSeconds = (performance.now() - startedAt) / 1000;
      const workerClass =
        err instanceof SdgbNatsRpcError && err.workerMeta?.workerClass
          ? err.workerMeta.workerClass
          : fallbackWorkerClass;
      const errorCode =
        err instanceof SdgbNatsRpcError
          ? err.code
          : isNatsTimeout(err)
            ? 'NATS_TIMEOUT'
            : isNatsNoResponders(err)
              ? 'NO_RESPONDERS'
              : 'RPC_ERROR';
      this.metrics?.recordSdgbRpc({
        method,
        lane,
        workerClass,
        status: 'error',
        unchanged: false,
        errorCode,
        durationSeconds,
      });
      throw err;
    }
  }

  private async requestInteractiveWithFailover(
    method: string,
    reqBytes: Uint8Array,
    opts: SdgbNatsRpcCallOptions & { allowTimeoutFailover: boolean },
  ) {
    const order: SdgbNatsWorkerClass[] =
      opts.preferredClass === 'recoverable'
        ? ['recoverable', 'stable']
        : [...SDGB_INTERACTIVE_FAILOVER_ORDER];
    const subjects = order.map((cls) => interactiveSubject(cls, method));
    return this.requestSubjectsInOrder(subjects, reqBytes, opts);
  }

  private async requestSubjectsInOrder(
    subjects: readonly string[],
    reqBytes: Uint8Array,
    opts: {
      timeoutMs?: number;
      totalBudgetMs?: number;
      signal?: AbortSignal;
      traceId?: string;
      idempotencyKey?: string;
      allowTimeoutFailover: boolean;
    },
  ) {
    const traceId = opts.traceId ?? randomUUID();
    const budgetDeadlineMs =
      opts.totalBudgetMs !== undefined && opts.totalBudgetMs > 0
        ? Date.now() + opts.totalBudgetMs
        : null;
    let lastErr: unknown;

    for (let i = 0; i < subjects.length; i += 1) {
      opts.signal?.throwIfAborted();
      let attemptTimeoutMs = opts.timeoutMs;
      if (budgetDeadlineMs !== null) {
        const remaining = budgetDeadlineMs - Date.now();
        if (remaining <= 0) {
          throw new SdgbNatsRpcError({
            code: 'NATS_BUDGET_EXCEEDED',
            message: `SDGB RPC budget exceeded before attempting ${subjects[i]}`,
            failureClass: 'timeout',
            outcomeUnknown: true,
          });
        }
        attemptTimeoutMs =
          attemptTimeoutMs !== undefined
            ? Math.min(attemptTimeoutMs, remaining)
            : remaining;
      }
      const subject = subjects[i];
      const hasNext = i + 1 < subjects.length;
      try {
        return await this.nats.request(subject, reqBytes, {
          timeoutMs: attemptTimeoutMs,
          traceId,
          idempotencyKey: opts.idempotencyKey,
        });
      } catch (err) {
        lastErr = err;
        if (opts.signal?.aborted) {
          throw opts.signal.reason instanceof Error
            ? opts.signal.reason
            : new Error('SDGB RPC aborted');
        }
        const noResponders = isNatsNoResponders(err);
        const timeout = isNatsTimeout(err);
        if (
          hasNext &&
          (noResponders || (timeout && opts.allowTimeoutFailover))
        ) {
          this.logger.warn(
            `NATS failover from ${subject} to ${subjects[i + 1]} reason=${noResponders ? 'NO_RESPONDERS' : 'TIMEOUT'} traceId=${traceId}`,
          );
          continue;
        }
        if (noResponders) {
          throw new SdgbNatsRpcError({
            code: 'NO_RESPONDERS',
            message: `No SDGB workers available for ${subjects.join(' -> ')}`,
            failureClass: 'network_error',
            outcomeUnknown: false,
          });
        }
        throw err;
      }
    }

    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  private parseProgressEvent(
    ev: sdgbProtoV1.GetMusicScoreProgressEvent,
  ): GetMusicScoreProgressUpdate {
    const err = this.parseRpcError(ev.err);
    return {
      jobId: ev.jobId,
      stage: toSdgbJobStage(ev.stage),
      cleanupStatus: toSdgbCleanupStatus(ev.cleanupStatus),
      cleanupErrorCode: ev.cleanupErrorCode || null,
      cleanupBlockedUntil: toDateOrNull(ev.cleanupBlockedUntilUnixMs),
      detailsFetched: ev.detailsFetched,
      workerMeta: toWorkerMetaView(ev.workerMeta),
      ...(err ? { err } : {}),
    };
  }

  private parseRpcError(err: sdgbProtoV1.RpcError | undefined) {
    if (!err || (!err.code && !err.message)) {
      return undefined;
    }
    return {
      code: err.code || 'SDGB_RPC_ERROR',
      failureClass: toSdgbFailureClass(err.failureClass),
      message: err.message || err.code || 'sdgb worker error',
      outcomeUnknown: Boolean(err.outcomeUnknown),
    };
  }

  private throwIfRpcError(
    err: sdgbProtoV1.RpcError | undefined,
    workerMeta?: WorkerMetaView,
  ): void {
    const parsed = this.parseRpcError(err);
    if (!parsed) {
      return;
    }
    throw new SdgbNatsRpcError({
      ...parsed,
      workerMeta,
    });
  }
}

function toDateOrNull(unixMs: bigint): Date | null {
  if (!unixMs || unixMs <= 0n) {
    return null;
  }
  return new Date(Number(unixMs));
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
