/* eslint-disable max-lines */
import type { GetMusicScoreResult } from '@maimai-score-hub/shared';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import {
  and,
  asc,
  eq,
  getTableColumns,
  inArray,
  isNull,
  lte,
  or,
  sql,
} from 'drizzle-orm';
import { randomUUID } from 'node:crypto';

import { markProcessDraining } from '../../../common/lifecycle/shutdown-state';
import {
  PgService,
  type PgExecutor,
  type PgTransaction,
} from '../../../common/pg/pg.service';
import {
  ACTIVE_QUEUE_STATUSES,
  sdgbJobs,
  type NewSdgbJobRow,
  type SdgbJobStage,
  type SdgbSessionCleanupStatus,
} from '../../../common/pg/schema';
import { runMaintenanceWithLease } from '../../../common/redis/redis-lease.defaults';
import { RedisLeaseService } from '../../../common/redis/redis-lease.service';
import { DauService } from '../../observability/services/dau.service';
import {
  MetricsService,
  type CleanupStatusLabel,
} from '../../observability/services/metrics.service';
import { ObservabilityIngestService } from '../../observability/services/observability-ingest.service';
import type { SdgbJobEntity } from '../sdgb-job.types';
import { sdgbTimelineEventName } from './sdgb-job.view';
import { SdgbNatsTimeoutError } from './sdgb-nats-client.service';
import {
  SdgbNatsRpcError,
  SdgbNatsRpcService,
  type CleanupSessionInput,
  type CleanupSessionRpcResult,
  type GetMusicScoreProgressUpdate,
} from './sdgb-nats-rpc.service';

export type SdgbMusicScorePersistContext = {
  executionToken: string;
  lockExecutionInTx: (tx: PgTransaction) => Promise<void>;
  markCompletedInTx: (
    tx: PgTransaction,
    result: Record<string, unknown>,
  ) => Promise<boolean>;
};

export type SdgbMusicScorePersister = (
  job: SdgbJobEntity,
  result: GetMusicScoreResult,
  ctx?: SdgbMusicScorePersistContext,
) => Promise<{
  syncId: string;
  scoreCount: number;
  hasUnresolvedCharts?: boolean;
}>;

export class SdgbMusicScorePersistError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'SdgbMusicScorePersistError';
    this.code = code;
  }
}

type SdgbJobPatch = Partial<NewSdgbJobRow>;

const SDGB_LEASE_RENEW_INTERVAL_MS = 15_000;
const SDGB_RECOVERY_INTERVAL_MS = 15_000;
const SDGB_RECOVERY_BUDGET_MS = 90_000;
const SDGB_MIN_CLEANUP_BUDGET_MS = 5_000;
const SDGB_CLEANUP_MAX_TIMEOUT_MS = 20_000;
const SDGB_QR_RECOVERY_MAX_AGE_MS = 2 * 60_000;
const SDGB_LEGACY_LEASE_FALLBACK_MS = 5 * 60_000;
const SDGB_RECOVERY_CLEANUP_BLOCK_MS = 15 * 60_000;
const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 90_000;
const EMERGENCY_SHUTDOWN_CLEANUP_BUDGET_MS = 15_000;

function getShutdownDrainTimeoutMs(): number {
  const raw = Number(process.env.SDGB_SHUTDOWN_DRAIN_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= 0) {
    return Math.floor(raw);
  }
  return DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS;
}

export interface RecoverExpiredSdgbJobsOptions {
  now?: Date;
  signal?: AbortSignal;
  deadlineMs?: number;
}

function isAbortCancellation(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || err.message === 'SDGB RPC aborted')
  );
}

@Injectable()
export class SdgbNatsMusicScoreRunnerService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(SdgbNatsMusicScoreRunnerService.name);
  private persister: SdgbMusicScorePersister | null = null;
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly stageTracker = new Map<
    string,
    { stage: string; startedAtMs: number }
  >();
  private recoveryTimer: NodeJS.Timeout | null = null;
  private recoveryRunning = false;
  private shuttingDown = false;

  constructor(
    private readonly pg: PgService,
    private readonly natsRpc: SdgbNatsRpcService,
    private readonly observability: ObservabilityIngestService,
    @Optional() private readonly metrics?: MetricsService,
    @Optional() private readonly dau?: DauService,
    @Optional() private readonly leases?: RedisLeaseService,
  ) {}

  onModuleInit(): void {
    if (process.env.PROCESS_ROLE === 'scheduler') {
      return;
    }
    // Run recovery immediately on startup so any interrupted sessions that had
    // already logged in before a crash/restart are safely logged out right away.
    void this.runScheduledRecovery();
    this.recoveryTimer = setInterval(() => {
      void this.runScheduledRecovery();
    }, SDGB_RECOVERY_INTERVAL_MS);
    this.recoveryTimer.unref?.();
  }

  async onModuleDestroy(): Promise<void> {
    this.shuttingDown = true;
    markProcessDraining();
    if (this.recoveryTimer) {
      clearInterval(this.recoveryTimer);
      this.recoveryTimer = null;
    }

    if (this.inFlight.size === 0) {
      return;
    }

    const drainTimeoutMs = getShutdownDrainTimeoutMs();
    this.logger.log(
      `Draining ${this.inFlight.size} in-flight SDGB get_music_score job(s) before shutdown (timeout=${drainTimeoutMs}ms)...`,
    );
    await this.waitForInFlightDrain(drainTimeoutMs);

    if (this.inFlight.size === 0) {
      this.logger.log(
        'All in-flight SDGB get_music_score jobs drained cleanly before shutdown',
      );
      return;
    }

    const remainingJobIds = [...this.inFlight.keys()];
    this.logger.warn(
      `SDGB shutdown drain timed out after ${drainTimeoutMs}ms with ${remainingJobIds.length} job(s) still active (${remainingJobIds.join(', ')}); running emergency logout/handoff`,
    );
    await this.emergencyHandoffInFlightJobs(remainingJobIds);
  }

  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  getInFlightCount(): number {
    return this.inFlight.size;
  }

  private async waitForInFlightDrain(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.inFlight.size > 0) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return;
      }
      const pending = [...this.inFlight.values()];
      let timer: NodeJS.Timeout | null = null;
      try {
        await Promise.race([
          Promise.allSettled(pending),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, remainingMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) {
          clearTimeout(timer);
        }
      }
    }
  }

  private async emergencyHandoffInFlightJobs(jobIds: string[]): Promise<void> {
    if (jobIds.length === 0) {
      return;
    }
    const deadlineMs = Date.now() + EMERGENCY_SHUTDOWN_CLEANUP_BUDGET_MS;
    try {
      const activeRows = await this.pg.db
        .select()
        .from(sdgbJobs)
        .where(
          and(inArray(sdgbJobs.id, jobIds), eq(sdgbJobs.status, 'processing')),
        )
        .limit(jobIds.length);
      for (const job of activeRows) {
        if (!this.hasCleanupBudget(deadlineMs)) {
          break;
        }
        const needsLogout = this.needsExecutionErrorCleanup(job, true);
        if (needsLogout) {
          try {
            const cleanup = await this.runRecoveryCleanup(job, { deadlineMs });
            await this.pg.db
              .update(sdgbJobs)
              .set({
                cleanupStatus: cleanup.cleanupStatus,
                cleanupErrorCode: cleanup.cleanupErrorCode,
                cleanupUpdatedAt: new Date(),
                cleanupBlockedUntil: cleanup.cleanupBlockedUntil,
                ...(cleanup.lastWorkerId
                  ? { lastWorkerId: cleanup.lastWorkerId }
                  : {}),
                // Expire lease immediately so a healthy replica finalizes right away.
                leaseExpiresAt: sql`clock_timestamp()` as unknown as Date,
                updatedAt: sql`clock_timestamp()` as unknown as Date,
              })
              .where(
                and(eq(sdgbJobs.id, job.id), eq(sdgbJobs.status, 'processing')),
              );
            continue;
          } catch (err) {
            this.logger.warn(
              `Emergency shutdown cleanup failed for SDGB job=${job.id}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        // Expire lease immediately so another replica recovers without waiting 45s.
        await this.pg.db
          .update(sdgbJobs)
          .set({
            leaseExpiresAt: sql`clock_timestamp()` as unknown as Date,
            updatedAt: sql`clock_timestamp()` as unknown as Date,
          })
          .where(
            and(eq(sdgbJobs.id, job.id), eq(sdgbJobs.status, 'processing')),
          );
      }
    } catch (err) {
      this.logger.warn(
        `Emergency SDGB shutdown handoff failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  isEnabled(): boolean {
    return this.natsRpc.isEnabled();
  }

  registerPersister(persister: SdgbMusicScorePersister): void {
    this.persister = persister;
  }

  startExecution(doc: SdgbJobEntity): Promise<void> {
    const existing = this.inFlight.get(doc.id);
    if (existing) {
      return existing;
    }
    const run = this.execute(doc).finally(() => {
      this.inFlight.delete(doc.id);
    });
    this.inFlight.set(doc.id, run);
    return run;
  }

  async cleanupSession(
    input: CleanupSessionInput,
  ): Promise<CleanupSessionRpcResult> {
    const res = await this.natsRpc.cleanupSession(input);
    const now = new Date();
    const set: SdgbJobPatch = {
      cleanupStatus: res.cleanupStatus as SdgbSessionCleanupStatus,
      cleanupErrorCode: res.cleanupErrorCode,
      cleanupUpdatedAt: now,
      cleanupBlockedUntil: res.cleanupBlockedUntil,
      updatedAt: now,
    };
    if (res.workerMeta?.workerId) {
      set.lastWorkerId = res.workerMeta.workerId;
    }
    await this.pg.db
      .update(sdgbJobs)
      .set(set)
      .where(eq(sdgbJobs.id, input.jobId));
    return res;
  }

  private async runScheduledRecovery(): Promise<void> {
    if (this.recoveryRunning) {
      return;
    }
    this.recoveryRunning = true;
    try {
      if (this.leases) {
        await runMaintenanceWithLease(
          this.leases,
          'sdgb-music-score-recovery',
          async ({ signal }) => {
            await this.recoverExpiredJobs({
              signal,
              deadlineMs: Date.now() + SDGB_RECOVERY_BUDGET_MS,
            });
          },
        );
      } else {
        await this.recoverExpiredJobs({
          deadlineMs: Date.now() + SDGB_RECOVERY_BUDGET_MS,
        });
      }
    } catch (err) {
      this.logger.warn(
        `SDGB music-score recovery sweep failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.recoveryRunning = false;
    }
  }

  async recoverExpiredJobs(
    nowOrOpts?: Date | RecoverExpiredSdgbJobsOptions,
  ): Promise<{
    recoveredQueued: number;
    recoveredProcessing: number;
    recoveredFailedCleanup: number;
  }> {
    const opts: RecoverExpiredSdgbJobsOptions =
      nowOrOpts instanceof Date ? { now: nowOrOpts } : (nowOrOpts ?? {});
    const ctx = {
      fixedNow: opts.now ?? null,
      signal: opts.signal,
      deadlineMs: opts.deadlineMs,
    };
    if (ctx.signal?.aborted) {
      return {
        recoveredQueued: 0,
        recoveredProcessing: 0,
        recoveredFailedCleanup: 0,
      };
    }

    const { recoveredQueued, recoveredProcessing } =
      await this.recoverExpiredActiveJobs(ctx);
    const recoveredFailedCleanup = await this.recoverFailedPendingCleanups(ctx);
    return { recoveredQueued, recoveredProcessing, recoveredFailedCleanup };
  }

  private async recoverExpiredActiveJobs(ctx: {
    fixedNow: Date | null;
    signal?: AbortSignal;
    deadlineMs?: number;
  }): Promise<{ recoveredQueued: number; recoveredProcessing: number }> {
    const leaseExpiredPred = ctx.fixedNow
      ? lte(sdgbJobs.leaseExpiresAt, ctx.fixedNow)
      : sql`${sdgbJobs.leaseExpiresAt} <= clock_timestamp()`;
    const legacyUpdatedPred = ctx.fixedNow
      ? lte(
          sdgbJobs.updatedAt,
          new Date(ctx.fixedNow.getTime() - SDGB_LEGACY_LEASE_FALLBACK_MS),
        )
      : sql`${sdgbJobs.updatedAt} <= clock_timestamp() - interval '300 seconds'`;
    const expired = (
      ctx.fixedNow === null
        ? await this.pg.db
            .select({
              ...getTableColumns(sdgbJobs),
              qrWithinValidity: sql<boolean>`${sdgbJobs.createdAt} >= clock_timestamp() - interval '120 seconds'`,
            })
            .from(sdgbJobs)
            .where(
              and(
                inArray(sdgbJobs.status, [...ACTIVE_QUEUE_STATUSES]),
                or(
                  leaseExpiredPred,
                  and(isNull(sdgbJobs.leaseExpiresAt), legacyUpdatedPred),
                ),
              ),
            )
            .limit(20)
        : await this.pg.db
            .select()
            .from(sdgbJobs)
            .where(
              and(
                inArray(sdgbJobs.status, [...ACTIVE_QUEUE_STATUSES]),
                or(
                  leaseExpiredPred,
                  and(isNull(sdgbJobs.leaseExpiresAt), legacyUpdatedPred),
                ),
              ),
            )
            .limit(20)
    ) as Array<SdgbJobEntity & { qrWithinValidity?: boolean }>;

    let recoveredQueued = 0;
    let recoveredProcessing = 0;
    for (const row of expired) {
      if (ctx.signal?.aborted) {
        break;
      }
      const qrWithinValidity =
        typeof row.qrWithinValidity === 'boolean' ? row.qrWithinValidity : null;
      let job: SdgbJobEntity = row;
      if ('qrWithinValidity' in row) {
        const { qrWithinValidity: _unused, ...cleanJob } = row;
        void _unused;
        job = cleanJob;
      }
      if (job.status === 'queued') {
        if (
          await this.recoverExpiredQueuedJob(
            job,
            ctx.fixedNow,
            qrWithinValidity,
          )
        ) {
          recoveredQueued += 1;
        }
      } else if (job.status === 'processing') {
        if (!this.hasCleanupBudget(ctx.deadlineMs)) {
          break;
        }
        if (await this.recoverExpiredProcessingJob(job, ctx)) {
          recoveredProcessing += 1;
        }
      }
    }
    return { recoveredQueued, recoveredProcessing };
  }

  private async recoverFailedPendingCleanups(ctx: {
    fixedNow: Date | null;
    signal?: AbortSignal;
    deadlineMs?: number;
  }): Promise<number> {
    if (ctx.signal?.aborted || !this.hasCleanupBudget(ctx.deadlineMs)) {
      return 0;
    }
    const pendingFailed = await this.pg.db
      .select()
      .from(sdgbJobs)
      .where(
        and(
          eq(sdgbJobs.status, 'failed'),
          eq(sdgbJobs.cleanupStatus, 'pending'),
        ),
      )
      .orderBy(asc(sdgbJobs.updatedAt))
      .limit(20);

    let recoveredFailedCleanup = 0;
    for (const job of pendingFailed) {
      if (ctx.signal?.aborted || !this.hasCleanupBudget(ctx.deadlineMs)) {
        break;
      }
      if (await this.recoverFailedPendingCleanupJob(job, ctx)) {
        recoveredFailedCleanup += 1;
      }
    }
    return recoveredFailedCleanup;
  }

  private hasCleanupBudget(deadlineMs?: number): boolean {
    const remaining = this.remainingRecoveryBudgetMs(deadlineMs);
    return remaining === undefined || remaining >= SDGB_MIN_CLEANUP_BUDGET_MS;
  }

  private remainingRecoveryBudgetMs(deadlineMs?: number): number | undefined {
    if (deadlineMs === undefined) {
      return undefined;
    }
    return deadlineMs - Date.now();
  }

  private async recoverExpiredQueuedJob(
    job: SdgbJobEntity,
    fixedNow: Date | null,
    qrWithinValidity: boolean | null = null,
  ): Promise<boolean> {
    const hasQr =
      typeof job.payload?.qrCode === 'string' && job.payload.qrCode.length > 0;
    const withinQrValidity =
      fixedNow !== null
        ? fixedNow.getTime() - new Date(job.createdAt).getTime() <=
          SDGB_QR_RECOVERY_MAX_AGE_MS
        : (qrWithinValidity ??
          Date.now() - new Date(job.createdAt).getTime() <=
            SDGB_QR_RECOVERY_MAX_AGE_MS);
    if (hasQr && withinQrValidity) {
      void this.startExecution(job).catch((err: unknown) => {
        this.logger.warn(
          `failed to recover queued SDGB job=${job.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
      return true;
    }
    const abandonPreds = [
      eq(sdgbJobs.id, job.id),
      eq(sdgbJobs.status, 'queued'),
    ];
    if (hasQr && fixedNow === null) {
      abandonPreds.push(
        sql`${sdgbJobs.createdAt} < clock_timestamp() - interval '120 seconds'`,
      );
    }
    const [abandoned] = await this.pg.db
      .update(sdgbJobs)
      .set({
        status: 'failed',
        executing: false,
        executionToken: null,
        leaseExpiresAt: null,
        cleanupStatus: 'not_required',
        errorCode: 'QR_EXECUTION_ABANDONED',
        error: 'Queued cabinet score job expired before execution started',
        payload: sql`${sdgbJobs.payload} - 'qrCode'` as unknown as Record<
          string,
          unknown
        >,
        updatedAt: fixedNow ?? (sql`clock_timestamp()` as unknown as Date),
      })
      .where(and(...abandonPreds))
      .returning({ id: sdgbJobs.id });
    return Boolean(abandoned);
  }

  private async recoverExpiredProcessingJob(
    job: SdgbJobEntity,
    ctx: { fixedNow: Date | null; signal?: AbortSignal; deadlineMs?: number },
  ): Promise<boolean> {
    const recoveryToken = randomUUID();
    const leaseExpiredPred = ctx.fixedNow
      ? lte(sdgbJobs.leaseExpiresAt, ctx.fixedNow)
      : sql`${sdgbJobs.leaseExpiresAt} <= clock_timestamp()`;
    const [claimedForRecovery] = await this.pg.db
      .update(sdgbJobs)
      .set({
        executionToken: recoveryToken,
        leaseExpiresAt:
          sql`clock_timestamp() + interval '90 seconds'` as unknown as Date,
        stage: 'cleanup',
        updatedAt: ctx.fixedNow ?? (sql`clock_timestamp()` as unknown as Date),
      })
      .where(
        and(
          eq(sdgbJobs.id, job.id),
          eq(sdgbJobs.status, 'processing'),
          or(leaseExpiredPred, isNull(sdgbJobs.leaseExpiresAt)),
        ),
      )
      .returning();
    if (!claimedForRecovery) {
      return false;
    }

    let cleanup: Awaited<ReturnType<typeof this.runRecoveryCleanup>>;
    try {
      cleanup = await this.runRecoveryCleanup(claimedForRecovery, ctx);
    } catch (err) {
      if (isAbortCancellation(err, ctx.signal)) {
        await this.releaseProcessingRecoveryClaim(job.id, recoveryToken);
        return false;
      }
      throw err;
    }
    if (ctx.signal?.aborted) {
      await this.releaseProcessingRecoveryClaim(job.id, recoveryToken);
      return false;
    }
    const finishNow = ctx.fixedNow ?? new Date();
    await this.markFailed(job.id, recoveryToken, claimedForRecovery, {
      ...cleanup,
      cleanupUpdatedAt: finishNow,
      errorCode: 'BACKEND_EXECUTION_LOST',
      error: 'Cabinet score execution lease expired after backend interruption',
      failureClass: 'outcome_unknown',
      outcomeUnknown: true,
    });
    return true;
  }

  private async releaseProcessingRecoveryClaim(
    jobId: string,
    recoveryToken: string,
  ): Promise<void> {
    await this.pg.db
      .update(sdgbJobs)
      .set({
        executionToken: null,
        leaseExpiresAt: sql`clock_timestamp()` as unknown as Date,
        updatedAt: sql`clock_timestamp()` as unknown as Date,
      })
      .where(
        and(
          eq(sdgbJobs.id, jobId),
          eq(sdgbJobs.status, 'processing'),
          eq(sdgbJobs.executionToken, recoveryToken),
        ),
      )
      .catch(() => undefined);
  }

  private async recoverFailedPendingCleanupJob(
    job: SdgbJobEntity,
    ctx: { fixedNow: Date | null; signal?: AbortSignal; deadlineMs?: number },
  ): Promise<boolean> {
    let cleanup: Awaited<ReturnType<typeof this.runRecoveryCleanup>>;
    try {
      cleanup = await this.runRecoveryCleanup(job, ctx);
    } catch (err) {
      if (isAbortCancellation(err, ctx.signal)) {
        return false;
      }
      throw err;
    }
    if (ctx.signal?.aborted) {
      return false;
    }
    const finishNow = ctx.fixedNow ?? new Date();
    const [repaired] = await this.pg.db
      .update(sdgbJobs)
      .set({
        cleanupStatus: cleanup.cleanupStatus,
        cleanupErrorCode: cleanup.cleanupErrorCode,
        cleanupUpdatedAt: finishNow,
        cleanupBlockedUntil: cleanup.cleanupBlockedUntil,
        ...(cleanup.lastWorkerId ? { lastWorkerId: cleanup.lastWorkerId } : {}),
        updatedAt: finishNow,
      })
      .where(
        and(
          eq(sdgbJobs.id, job.id),
          eq(sdgbJobs.status, 'failed'),
          eq(sdgbJobs.cleanupStatus, 'pending'),
        ),
      )
      .returning({ id: sdgbJobs.id });
    if (repaired) {
      this.recordCleanupStatusMetric(cleanup.cleanupStatus);
    }
    return Boolean(repaired);
  }

  private async runRecoveryCleanup(
    job: SdgbJobEntity,
    ctx?: { fixedNow?: Date | null; signal?: AbortSignal; deadlineMs?: number },
  ): Promise<{
    cleanupStatus: SdgbSessionCleanupStatus;
    cleanupErrorCode: string | null;
    cleanupBlockedUntil: Date | null;
    lastWorkerId?: string;
  }> {
    const baseWorker = job.lastWorkerId ?? undefined;
    if (job.cleanupStatus === 'succeeded') {
      return this.unchangedCleanupOutcome(job, baseWorker);
    }

    const cabinetUserId = Number(job.payload?.expectedCabinetUserId);
    if (!Number.isFinite(cabinetUserId) || cabinetUserId <= 0) {
      return job.cleanupStatus === 'pending'
        ? this.unconfirmedCleanupOutcome(
            'RECOVERY_CLEANUP_MISSING_UID',
            ctx?.fixedNow,
            baseWorker,
          )
        : this.unchangedCleanupOutcome(job, baseWorker);
    }

    ctx?.signal?.throwIfAborted();
    try {
      const res = await this.natsRpc.cleanupSession(
        this.buildRecoveryCleanupInput(job, cabinetUserId, ctx),
      );
      ctx?.signal?.throwIfAborted();
      return this.mapRecoveryCleanupResponse(res, baseWorker, ctx?.fixedNow);
    } catch (err) {
      if (isAbortCancellation(err, ctx?.signal)) {
        throw err;
      }
      this.logger.warn(
        `recovery cleanupSession failed job=${job.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return this.unconfirmedCleanupOutcome(
        'RECOVERY_CLEANUP_FAILED',
        ctx?.fixedNow,
        baseWorker,
      );
    }
  }

  private mapRecoveryCleanupResponse(
    res: {
      cleanupStatus: string;
      cleanupErrorCode: string | null;
      cleanupBlockedUntil: Date | null;
      workerMeta?: { workerId?: string };
    },
    baseWorker?: string,
    fixedNow?: Date | null,
  ): {
    cleanupStatus: SdgbSessionCleanupStatus;
    cleanupErrorCode: string | null;
    cleanupBlockedUntil: Date | null;
    lastWorkerId?: string;
  } {
    const workerId = res.workerMeta?.workerId ?? baseWorker;
    const status = res.cleanupStatus as SdgbSessionCleanupStatus;
    if (status === 'pending') {
      return this.unconfirmedCleanupOutcome(
        res.cleanupErrorCode ?? 'RECOVERY_CLEANUP_INCOMPLETE',
        fixedNow,
        workerId,
      );
    }
    return {
      cleanupStatus: status,
      cleanupErrorCode: res.cleanupErrorCode,
      cleanupBlockedUntil: res.cleanupBlockedUntil,
      ...(workerId ? { lastWorkerId: workerId } : {}),
    };
  }

  private buildRecoveryCleanupInput(
    job: SdgbJobEntity,
    cabinetUserId: number,
    ctx?: { signal?: AbortSignal; deadlineMs?: number },
  ): CleanupSessionInput {
    const remaining = this.remainingRecoveryBudgetMs(ctx?.deadlineMs);
    const totalBudgetMs =
      remaining !== undefined ? Math.max(1_000, remaining) : undefined;
    const timeoutMs =
      totalBudgetMs !== undefined
        ? Math.min(SDGB_CLEANUP_MAX_TIMEOUT_MS, totalBudgetMs)
        : undefined;
    return {
      jobId: job.id,
      workerId: job.executionWorkerId ?? undefined,
      cabinetUserId,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(totalBudgetMs !== undefined ? { totalBudgetMs } : {}),
      ...(ctx?.signal ? { signal: ctx.signal } : {}),
    };
  }

  private unchangedCleanupOutcome(
    job: SdgbJobEntity,
    lastWorkerId?: string,
  ): {
    cleanupStatus: SdgbSessionCleanupStatus;
    cleanupErrorCode: string | null;
    cleanupBlockedUntil: Date | null;
    lastWorkerId?: string;
  } {
    return {
      cleanupStatus: job.cleanupStatus,
      cleanupErrorCode: job.cleanupErrorCode,
      cleanupBlockedUntil: job.cleanupBlockedUntil,
      ...(lastWorkerId ? { lastWorkerId } : {}),
    };
  }

  private unconfirmedCleanupOutcome(
    errorCode: string,
    fixedNow?: Date | null,
    lastWorkerId?: string,
  ): {
    cleanupStatus: SdgbSessionCleanupStatus;
    cleanupErrorCode: string;
    cleanupBlockedUntil: Date;
    lastWorkerId?: string;
  } {
    const afterNow = fixedNow ?? new Date();
    return {
      cleanupStatus: 'unconfirmed',
      cleanupErrorCode: errorCode,
      cleanupBlockedUntil: new Date(
        afterNow.getTime() + SDGB_RECOVERY_CLEANUP_BLOCK_MS,
      ),
      ...(lastWorkerId ? { lastWorkerId } : {}),
    };
  }

  private async execute(doc: SdgbJobEntity): Promise<void> {
    const jobId = doc.id;
    const qrCode =
      typeof doc.payload?.qrCode === 'string' ? doc.payload.qrCode : '';
    const expectedCabinetUserId = Number(doc.payload?.expectedCabinetUserId);
    const executionToken = randomUUID();
    let claimed = false;
    let leaseLost = false;
    let leaseTimer: NodeJS.Timeout | null = null;

    try {
      claimed = await this.claimQueuedJob(jobId, executionToken);
      if (!claimed) {
        return;
      }
      this.stageTracker.set(jobId, {
        stage: 'qr_auth',
        startedAtMs: Date.now(),
      });
      leaseTimer = this.startLeaseHeartbeat(jobId, executionToken, () => {
        leaseLost = true;
      });

      const resp = await this.natsRpc.executeGetMusicScore({
        jobId,
        qrCode,
        expectedCabinetUserId,
        onProgress: (ev) => this.applyProgress(jobId, executionToken, ev),
      });
      if (leaseLost) {
        this.logger.warn(
          `aborting SDGB job=${jobId} completion after lease renewal lost ownership`,
        );
        return;
      }
      await this.finalizeExecutionResponse(doc, executionToken, resp);
    } catch (err) {
      await this.handleExecutionError(
        doc,
        executionToken,
        claimed && !leaseLost,
        err,
      );
    } finally {
      if (leaseTimer) {
        clearInterval(leaseTimer);
      }
      this.stageTracker.delete(jobId);
    }
  }

  private async claimQueuedJob(
    jobId: string,
    executionToken: string,
  ): Promise<boolean> {
    const [claimedRow] = await this.pg.db
      .update(sdgbJobs)
      .set({
        status: 'processing',
        stage: 'qr_auth',
        executing: true,
        claimedAt: sql`clock_timestamp()` as unknown as Date,
        executionToken,
        leaseExpiresAt:
          sql`clock_timestamp() + interval '45 seconds'` as unknown as Date,
        attempt: sql`${sdgbJobs.attempt} + 1`,
        updatedAt: sql`clock_timestamp()` as unknown as Date,
      })
      .where(
        and(
          eq(sdgbJobs.id, jobId),
          eq(sdgbJobs.status, 'queued'),
          sql`${sdgbJobs.createdAt} >= clock_timestamp() - interval '120 seconds'`,
        ),
      )
      .returning({ id: sdgbJobs.id });
    return Boolean(claimedRow);
  }

  private startLeaseHeartbeat(
    jobId: string,
    executionToken: string,
    onLeaseLost: () => void,
  ): NodeJS.Timeout {
    const timer = setInterval(() => {
      void this.pg.db
        .update(sdgbJobs)
        .set({
          leaseExpiresAt:
            sql`clock_timestamp() + interval '45 seconds'` as unknown as Date,
          updatedAt: sql`clock_timestamp()` as unknown as Date,
        })
        .where(
          and(
            eq(sdgbJobs.id, jobId),
            eq(sdgbJobs.status, 'processing'),
            eq(sdgbJobs.executionToken, executionToken),
          ),
        )
        .returning({ id: sdgbJobs.id })
        .then((renewed) => {
          if (renewed.length === 0) {
            this.logger.warn(
              `SDGB lease renewal lost ownership job=${jobId}; aborting local execution`,
            );
            onLeaseLost();
            clearInterval(timer);
          }
        })
        .catch((renewErr: unknown) => {
          this.logger.warn(
            `SDGB lease renewal failed job=${jobId}: ${renewErr instanceof Error ? renewErr.message : String(renewErr)}`,
          );
        });
    }, SDGB_LEASE_RENEW_INTERVAL_MS);
    timer.unref?.();
    return timer;
  }

  private async finalizeExecutionResponse(
    doc: SdgbJobEntity,
    executionToken: string,
    resp: Awaited<ReturnType<SdgbNatsRpcService['executeGetMusicScore']>>,
  ): Promise<void> {
    const jobId = doc.id;
    const finishedAt = new Date();
    const baseSet: SdgbJobPatch = {
      cleanupStatus: resp.cleanupStatus as SdgbSessionCleanupStatus,
      cleanupErrorCode: resp.cleanupErrorCode,
      cleanupUpdatedAt: finishedAt,
      cleanupBlockedUntil: resp.cleanupBlockedUntil,
      updatedAt: finishedAt,
    };
    if (resp.workerMeta?.workerId) {
      baseSet.lastWorkerId = resp.workerMeta.workerId;
    }

    if (resp.err) {
      await this.markFailed(jobId, executionToken, doc, {
        ...baseSet,
        errorCode: resp.err.code,
        error: resp.err.message,
        failureClass: resp.err.failureClass,
        outcomeUnknown: resp.err.outcomeUnknown,
      });
      return;
    }

    if (resp.cleanupStatus !== 'succeeded') {
      await this.markFailed(jobId, executionToken, doc, {
        ...baseSet,
        errorCode: resp.cleanupErrorCode ?? 'SESSION_CLEANUP_UNCONFIRMED',
        error: 'cannot persist cabinet scores before session cleanup succeeds',
        failureClass: null,
        outcomeUnknown: false,
      });
      return;
    }

    const persistStartMs = Date.now();
    this.flushCurrentStage(jobId, persistStartMs);
    let completedInTx = false;
    const persistContext: SdgbMusicScorePersistContext = {
      executionToken,
      lockExecutionInTx: async (tx) => {
        await this.lockExecutionInTx(tx, jobId, executionToken);
      },
      markCompletedInTx: async (tx, persistResult) => {
        const applied = await this.applyCompletedUpdate(
          tx,
          jobId,
          executionToken,
          {
            ...baseSet,
            result: persistResult,
            progress: { detailsFetched: resp.detailsCount },
          },
          new Date(),
        );
        completedInTx = applied;
        return applied;
      },
    };

    const result: Record<string, unknown> =
      this.persister && doc.ownerUserId && doc.ownerFriendCode
        ? await this.persister(
            doc,
            {
              cabinetUserId: resp.cabinetUserId,
              musicDetails: resp.musicDetails,
            },
            persistContext,
          )
        : {
            cabinetUserId: resp.cabinetUserId,
            detailsCount: resp.detailsCount,
          };
    this.metrics?.recordJobStageDuration(
      'cabinet_qr',
      'persist',
      Math.max(0, (Date.now() - persistStartMs) / 1000),
    );

    if (completedInTx) {
      this.emitCompletedTelemetry(
        jobId,
        doc,
        baseSet.cleanupStatus,
        new Date(),
      );
      return;
    }

    await this.markCompleted(jobId, executionToken, doc, {
      ...baseSet,
      result,
      progress: { detailsFetched: resp.detailsCount },
    });
  }

  private async lockExecutionInTx(
    tx: PgTransaction,
    jobId: string,
    executionToken: string,
  ): Promise<void> {
    const raw = await tx.execute(sql`
      SELECT id
      FROM ${sdgbJobs}
      WHERE id = ${jobId}
        AND status = 'processing'
        AND execution_token = ${executionToken}
        AND lease_expires_at > clock_timestamp()
      FOR UPDATE
    `);
    const rows = Array.isArray(raw)
      ? raw
      : ((raw as { rows?: unknown[] })?.rows ?? []);
    if (rows.length === 0) {
      throw new SdgbMusicScorePersistError(
        'EXECUTION_TOKEN_LOST',
        'SDGB execution token or lease lost before score commit',
      );
    }
  }

  private async handleExecutionError(
    doc: SdgbJobEntity,
    executionToken: string,
    claimed: boolean,
    err: unknown,
  ): Promise<void> {
    const jobId = doc.id;
    const isTimeoutErr = err instanceof SdgbNatsTimeoutError;
    const code =
      err instanceof SdgbMusicScorePersistError ||
      err instanceof SdgbNatsRpcError
        ? err.code
        : isTimeoutErr
          ? 'GET_MUSIC_SCORE_TIMEOUT'
          : 'GET_MUSIC_FAILED';
    const failureClass =
      err instanceof SdgbNatsRpcError
        ? err.failureClass
        : isTimeoutErr
          ? 'timeout'
          : null;
    const outcomeUnknown =
      err instanceof SdgbNatsRpcError ? err.outcomeUnknown : isTimeoutErr;
    const message = err instanceof Error ? err.message : String(err);
    if (!claimed || code === 'EXECUTION_TOKEN_LOST') {
      this.logger.warn(
        `SDGB job=${jobId} execution ended without active claim code=${code}: ${message}`,
      );
      return;
    }

    const cleanupPatch = await this.resolveExecutionErrorCleanupPatch(
      jobId,
      executionToken,
      outcomeUnknown,
    );

    await this.markFailed(jobId, executionToken, doc, {
      ...cleanupPatch,
      errorCode: code,
      error: message,
      failureClass,
      outcomeUnknown,
    }).catch((markErr: unknown) => {
      this.logger.error(
        `failed to mark SDGB job=${jobId} failed: ${markErr instanceof Error ? markErr.message : String(markErr)}`,
      );
    });
  }

  private async resolveExecutionErrorCleanupPatch(
    jobId: string,
    executionToken: string,
    outcomeUnknown: boolean,
  ): Promise<SdgbJobPatch> {
    try {
      const [current] = await this.pg.db
        .select()
        .from(sdgbJobs)
        .where(
          and(
            eq(sdgbJobs.id, jobId),
            eq(sdgbJobs.status, 'processing'),
            eq(sdgbJobs.executionToken, executionToken),
          ),
        )
        .limit(1);
      if (current && this.needsExecutionErrorCleanup(current, outcomeUnknown)) {
        const cleanup = await this.runRecoveryCleanup(current);
        return {
          ...cleanup,
          cleanupUpdatedAt: new Date(),
        };
      }
      return {};
    } catch (lookupErr) {
      this.logger.warn(
        `failed to inspect/cleanup SDGB job=${jobId} on execution error: ${lookupErr instanceof Error ? lookupErr.message : String(lookupErr)}`,
      );
      if (!outcomeUnknown) {
        return {};
      }
      return {
        cleanupStatus:
          sql`CASE WHEN ${sdgbJobs.cleanupStatus} = 'succeeded' THEN 'succeeded' ELSE 'pending' END` as unknown as SdgbSessionCleanupStatus,
        cleanupUpdatedAt: new Date(),
      };
    }
  }

  private needsExecutionErrorCleanup(
    current: SdgbJobEntity,
    outcomeUnknown: boolean,
  ): boolean {
    if (current.cleanupStatus === 'pending') {
      return true;
    }
    if (current.cleanupStatus === 'succeeded') {
      return false;
    }
    return (
      outcomeUnknown ||
      current.stage === 'login' ||
      current.stage === 'get_music' ||
      current.stage === 'logout' ||
      current.stage === 'cleanup'
    );
  }

  private async applyProgress(
    jobId: string,
    executionToken: string,
    ev: GetMusicScoreProgressUpdate,
  ): Promise<void> {
    const now = new Date();
    const set: SdgbJobPatch = {
      updatedAt: sql`clock_timestamp()` as unknown as Date,
      leaseExpiresAt:
        sql`clock_timestamp() + interval '45 seconds'` as unknown as Date,
    };
    if (ev.stage) {
      set.stage = ev.stage as SdgbJobStage;
      const tracked = this.stageTracker.get(jobId);
      if (tracked && tracked.stage !== ev.stage) {
        this.metrics?.recordJobStageDuration(
          'cabinet_qr',
          tracked.stage,
          Math.max(0, (now.getTime() - tracked.startedAtMs) / 1000),
        );
        this.stageTracker.set(jobId, {
          stage: ev.stage,
          startedAtMs: now.getTime(),
        });
      }
    }
    if (ev.cleanupStatus) {
      set.cleanupStatus = ev.cleanupStatus as SdgbSessionCleanupStatus;
      set.cleanupUpdatedAt = now;
    }
    if (ev.cleanupErrorCode !== null) {
      set.cleanupErrorCode = ev.cleanupErrorCode;
    }
    if (ev.cleanupBlockedUntil !== null) {
      set.cleanupBlockedUntil = ev.cleanupBlockedUntil;
    }
    if (ev.detailsFetched > 0) {
      set.progress = { detailsFetched: ev.detailsFetched };
    }
    if (ev.workerMeta?.workerId) {
      set.executionWorkerId = ev.workerMeta.workerId;
      set.lastWorkerId = ev.workerMeta.workerId;
    }
    await this.pg.db
      .update(sdgbJobs)
      .set(set)
      .where(
        and(
          eq(sdgbJobs.id, jobId),
          eq(sdgbJobs.status, 'processing'),
          eq(sdgbJobs.executionToken, executionToken),
        ),
      );
  }

  private async applyCompletedUpdate(
    executor: PgExecutor,
    jobId: string,
    executionToken: string,
    extra: SdgbJobPatch,
    now: Date,
  ): Promise<boolean> {
    const updated = await executor
      .update(sdgbJobs)
      .set({
        ...extra,
        status: 'completed',
        stage: 'persist',
        executing: false,
        error: null,
        errorCode: null,
        executionToken: null,
        leaseExpiresAt: null,
        executionWorkerId: null,
        executionMembershipEpoch: null,
        executionNetworkEpoch: null,
        payload: sql`${sdgbJobs.payload} - 'qrCode'` as unknown as Record<
          string,
          unknown
        >,
        updatedAt: now,
      })
      .where(
        and(
          eq(sdgbJobs.id, jobId),
          eq(sdgbJobs.status, 'processing'),
          eq(sdgbJobs.executionToken, executionToken),
        ),
      )
      .returning({ id: sdgbJobs.id });
    return updated.length > 0;
  }

  private emitCompletedTelemetry(
    jobId: string,
    doc: SdgbJobEntity,
    cleanupStatus: unknown,
    now: Date,
  ): void {
    const durationMs = Math.max(0, now.getTime() - doc.createdAt.getTime());
    this.metrics?.recordJobTerminal({
      kind: 'cabinet_qr',
      type: 'get_music_score',
      status: 'completed',
      durationSeconds: durationMs / 1000,
    });
    this.recordCleanupStatusMetric(cleanupStatus);
    if (doc.ownerFriendCode) {
      this.dau?.recordActiveUser('sync', doc.ownerFriendCode);
    }
    this.observability.recordJobTimelineEvent({
      ts: now,
      jobId,
      jobKind: 'sdgb',
      jobType: 'get_music_score',
      eventName: sdgbTimelineEventName('completed'),
      fromStatus: 'processing',
      toStatus: 'completed',
      durationMs,
      errorClass: null,
      message: null,
    });
  }

  private async markCompleted(
    jobId: string,
    executionToken: string,
    doc: SdgbJobEntity,
    extra: SdgbJobPatch,
  ): Promise<void> {
    const now = new Date();
    const applied = await this.applyCompletedUpdate(
      this.pg.db,
      jobId,
      executionToken,
      extra,
      now,
    );
    if (!applied) {
      this.logger.warn(
        `skipping stale markCompleted for SDGB job=${jobId}: execution token fence lost`,
      );
      return;
    }
    this.emitCompletedTelemetry(jobId, doc, extra.cleanupStatus, now);
  }

  private async markFailed(
    jobId: string,
    executionToken: string,
    doc: SdgbJobEntity,
    extra: SdgbJobPatch,
  ): Promise<void> {
    const now = new Date();
    const message = typeof extra.error === 'string' ? extra.error : null;
    const errorCode =
      typeof extra.errorCode === 'string' ? extra.errorCode : '';
    const updated = await this.pg.db
      .update(sdgbJobs)
      .set({
        ...extra,
        status: 'failed',
        executing: false,
        executionToken: null,
        leaseExpiresAt: null,
        executionWorkerId: null,
        executionMembershipEpoch: null,
        executionNetworkEpoch: null,
        payload: sql`${sdgbJobs.payload} - 'qrCode'` as unknown as Record<
          string,
          unknown
        >,
        updatedAt: now,
      })
      .where(
        and(
          eq(sdgbJobs.id, jobId),
          eq(sdgbJobs.status, 'processing'),
          eq(sdgbJobs.executionToken, executionToken),
        ),
      )
      .returning({ id: sdgbJobs.id });

    if (updated.length === 0) {
      this.logger.warn(
        `skipping stale markFailed for SDGB job=${jobId}: execution token fence lost`,
      );
      return;
    }

    const durationMs = Math.max(0, now.getTime() - doc.createdAt.getTime());
    this.metrics?.recordJobTerminal({
      kind: 'cabinet_qr',
      type: 'get_music_score',
      status: 'failed',
      errorClass: errorCode || 'sdgb_job_failed',
      durationSeconds: durationMs / 1000,
    });
    this.recordCleanupStatusMetric(extra.cleanupStatus);
    this.logger.warn(
      `NATS get_music_score failed job=${jobId} code=${errorCode}: ${message ?? ''}`,
    );
    this.observability.recordJobTimelineEvent({
      ts: now,
      jobId,
      jobKind: 'sdgb',
      jobType: 'get_music_score',
      eventName: sdgbTimelineEventName('failed'),
      fromStatus: 'processing',
      toStatus: 'failed',
      durationMs,
      errorClass: 'sdgb_job_failed',
      message,
    });
  }

  private flushCurrentStage(jobId: string, nowMs: number): void {
    const tracked = this.stageTracker.get(jobId);
    if (!tracked) {
      return;
    }
    this.metrics?.recordJobStageDuration(
      'cabinet_qr',
      tracked.stage,
      Math.max(0, (nowMs - tracked.startedAtMs) / 1000),
    );
    this.stageTracker.delete(jobId);
  }

  private recordCleanupStatusMetric(value: unknown): void {
    if (
      value === 'succeeded' ||
      value === 'pending' ||
      value === 'unconfirmed' ||
      value === 'not_required'
    ) {
      this.metrics?.recordCabinetScoreCleanup(value as CleanupStatusLabel);
    }
  }
}
