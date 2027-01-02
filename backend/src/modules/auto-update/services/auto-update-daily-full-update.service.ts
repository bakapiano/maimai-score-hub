import { DXNET_ALL_DIFFICULTIES } from '@maimai-score-hub/shared';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { and, asc, eq, gte, isNull, lt, lte, or, sql } from 'drizzle-orm';

import { PgService } from '../../../common/pg/pg.service';
import {
  autoUpdateProbeStates,
  autoUpdateRuns,
  autoUpdateTasks,
  scoreChanges,
  users,
  type AutoUpdateTaskRow,
  type NewAutoUpdateTaskRow,
} from '../../../common/pg/schema';
import { RedisLeaseService } from '../../../common/redis/redis-lease.service';
import { UpstreamCircuitService } from '../../../common/upstream-circuit';
import { DxnetAutoUpdateIneligibleException } from '../../job/dxnet-job.exceptions';
import type { JobResponse } from '../../job/job.types';
import {
  JobService,
  classifyDxnetJobErrorCode,
} from '../../job/services/job.service';
import { AutoUpdateSchedulerTimingService } from './auto-update-scheduler-timing.service';

const CHINA_OFFSET_MS = 8 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const DAILY_TASK_TYPE = 'daily_full_update' as const;
const DAILY_JOB_SOURCE = 'auto_update_daily_full_update';
const DAILY_RUN_PREFIX = 'daily-full-update';
const DAILY_DRAIN_LEASE_NAME = 'auto-update-daily-drain';
const TASK_STAGE_CHUNK_SIZE = 500;
const DEFAULT_DXNET_FRIEND_LIMIT_COOLDOWN_MS = 72 * 60 * 60_000;

export type DailyFullUpdateWindow = {
  businessDate: string;
  start: Date;
  end: Date;
};

export type DailyFullUpdateSummary = {
  businessDate: string | null;
  staged: number;
  reconciled: number;
  dispatched: number;
  activeDailyUpdateScores: number;
  dispatchLimit: number;
};

export function dailyFullUpdateWindow(
  now: Date,
  triggerHour: number,
): DailyFullUpdateWindow | null {
  const chinaNow = new Date(now.getTime() + CHINA_OFFSET_MS);
  if (chinaNow.getUTCHours() < triggerHour) {
    return null;
  }
  const chinaTodayStartUtc =
    Date.UTC(
      chinaNow.getUTCFullYear(),
      chinaNow.getUTCMonth(),
      chinaNow.getUTCDate(),
    ) - CHINA_OFFSET_MS;
  const start = new Date(chinaTodayStartUtc - DAY_MS);
  const end = new Date(chinaTodayStartUtc);
  return {
    businessDate: new Date(start.getTime() + CHINA_OFFSET_MS)
      .toISOString()
      .slice(0, 10),
    start,
    end,
  };
}

@Injectable()
export class AutoUpdateDailyFullUpdateService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(AutoUpdateDailyFullUpdateService.name);
  private drainTimer: NodeJS.Timeout | null = null;
  private drainRunning = false;

  constructor(
    private readonly pg: PgService,
    private readonly jobs: JobService,
    private readonly timing: AutoUpdateSchedulerTimingService,
    private readonly leases: RedisLeaseService,
    @Optional() private readonly upstreamCircuit?: UpstreamCircuitService,
  ) {}

  onModuleInit(): void {
    this.drainTimer = setInterval(() => {
      void this.runScheduledDrain();
    }, this.timing.dailyFullUpdateDrainIntervalMs);
    this.drainTimer.unref?.();
    this.logger.log(
      `Daily full-update drain started (interval=${this.timing.dailyFullUpdateDrainIntervalMs}ms, maxActive=${this.timing.dailyFullUpdateMaxActive})`,
    );
  }

  onModuleDestroy(): void {
    if (this.drainTimer) {
      clearInterval(this.drainTimer);
      this.drainTimer = null;
    }
  }

  async run(now: Date, signal?: AbortSignal): Promise<DailyFullUpdateSummary> {
    const window = dailyFullUpdateWindow(now, this.timing.dailyFullUpdateHour);
    const staged = window
      ? await this.stageDailyTasksLeased(window, now, signal)
      : 0;
    const drain = await this.runDrainOnce(now, signal);
    return {
      businessDate: window?.businessDate ?? null,
      staged,
      reconciled: drain?.reconciled ?? 0,
      dispatched: drain?.dispatched ?? 0,
      activeDailyUpdateScores: drain?.activeDailyUpdateScores ?? 0,
      dispatchLimit: drain?.dispatchLimit ?? 0,
    };
  }

  async runDrainOnce(
    now = new Date(),
    outerSignal?: AbortSignal,
  ): Promise<Omit<DailyFullUpdateSummary, 'businessDate' | 'staged'> | null> {
    const result = await this.leases.run(
      {
        name: DAILY_DRAIN_LEASE_NAME,
        ttlMs: this.timing.leaseTtlMs,
        renewEveryMs: this.timing.leaseRenewEveryMs,
        hardTimeoutMs: this.timing.sweepHardTimeoutMs,
        abortGraceMs: this.timing.sweepAbortGraceMs,
      },
      ({ signal }) => this.runDrain(now, outerSignal, signal),
    );
    return result.acquired ? result.value : null;
  }

  private async runScheduledDrain(): Promise<void> {
    if (this.drainRunning) {
      return;
    }
    this.drainRunning = true;
    try {
      const summary = await this.runDrainOnce();
      if (summary && (summary.dispatched > 0 || summary.reconciled > 0)) {
        this.logger.log(
          `daily full-update drain: active=${summary.activeDailyUpdateScores}, limit=${summary.dispatchLimit}, dispatched=${summary.dispatched}, reconciled=${summary.reconciled}`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `daily full-update drain failed: ${this.errorMessage(error)}`,
      );
    } finally {
      this.drainRunning = false;
    }
  }

  private async runDrain(
    now: Date,
    outerSignal?: AbortSignal,
    leaseSignal?: AbortSignal,
  ): Promise<Omit<DailyFullUpdateSummary, 'businessDate' | 'staged'>> {
    this.assertActive(outerSignal, leaseSignal);
    const reconciled = await this.reconcileProcessingTasks(now, leaseSignal);
    this.assertActive(outerSignal, leaseSignal);
    const activeDailyUpdateScores =
      await this.jobs.countActiveUpdateScoreBySource(DAILY_JOB_SOURCE);
    const dxnetPolicy = await this.upstreamCircuit?.getTrafficPolicy(
      'dxnet',
      now,
    );
    const rawDispatchLimit = this.timing.dailyFullUpdateDispatchLimit(
      activeDailyUpdateScores,
    );
    const dispatchLimit =
      dxnetPolicy &&
      (!dxnetPolicy.allowBackgroundDispatch || dxnetPolicy.heavyScale <= 0)
        ? 0
        : dxnetPolicy && this.upstreamCircuit
          ? this.upstreamCircuit.scaleLimit(
              rawDispatchLimit,
              dxnetPolicy.heavyScale,
            )
          : rawDispatchLimit;
    const dispatched = dispatchLimit
      ? await this.dispatchQueuedTasks(now, dispatchLimit, leaseSignal)
      : 0;
    return {
      reconciled,
      dispatched,
      activeDailyUpdateScores,
      dispatchLimit,
    };
  }

  private async stageDailyTasksLeased(
    window: DailyFullUpdateWindow,
    now: Date,
    outerSignal?: AbortSignal,
  ): Promise<number> {
    const name = `${DAILY_RUN_PREFIX}-trigger:${window.businessDate}`;
    const result = await this.leases.run(
      {
        name,
        ttlMs: this.timing.leaseTtlMs,
        renewEveryMs: this.timing.leaseRenewEveryMs,
        hardTimeoutMs: this.timing.sweepHardTimeoutMs,
        abortGraceMs: this.timing.sweepAbortGraceMs,
      },
      ({ signal }) => this.stageDailyTasks(window, now, outerSignal, signal),
    );
    return result.acquired ? result.value : 0;
  }

  private async stageDailyTasks(
    window: DailyFullUpdateWindow,
    now: Date,
    outerSignal?: AbortSignal,
    leaseSignal?: AbortSignal,
  ): Promise<number> {
    this.assertActive(outerSignal, leaseSignal);
    const bucketKey = `${DAILY_RUN_PREFIX}:${window.businessDate}`;
    const [existing] = await this.pg.db
      .select()
      .from(autoUpdateRuns)
      .where(eq(autoUpdateRuns.bucketKey, bucketKey))
      .limit(1);
    if (existing?.status === 'completed') {
      return 0;
    }
    if (!existing) {
      const inserted = await this.pg.db
        .insert(autoUpdateRuns)
        .values({
          bucketKey,
          triggeredAt: now,
          ranOn: process.env.HOSTNAME || 'unknown',
          status: 'running',
          totalUsers: 0,
          triggered: 0,
          skippedNoChange: 0,
          failed: 0,
        })
        .onConflictDoNothing()
        .returning({ bucketKey: autoUpdateRuns.bucketKey });
      if (inserted.length === 0) {
        return 0;
      }
    }

    const changed = this.pg.db
      .selectDistinct({ friendCode: scoreChanges.friendCode })
      .from(scoreChanges)
      .where(
        and(
          gte(scoreChanges.observedAt, window.start),
          lt(scoreChanges.observedAt, window.end),
        ),
      )
      .as('changed');
    const [changedSummary] = await this.pg.db
      .select({
        count: sql<number>`COUNT(DISTINCT ${scoreChanges.friendCode})::int`,
      })
      .from(scoreChanges)
      .where(
        and(
          gte(scoreChanges.observedAt, window.start),
          lt(scoreChanges.observedAt, window.end),
        ),
      );
    this.assertActive(outerSignal, leaseSignal);
    const states = await this.pg.db
      .select({
        friendCode: autoUpdateProbeStates.friendCode,
        cabinetUserId: autoUpdateProbeStates.cabinetUserId,
      })
      .from(autoUpdateProbeStates)
      .innerJoin(
        changed,
        eq(autoUpdateProbeStates.friendCode, changed.friendCode),
      )
      .where(
        and(
          eq(autoUpdateProbeStates.enabled, true),
          or(
            isNull(autoUpdateProbeStates.dxnetFriendBlockedUntil),
            lte(autoUpdateProbeStates.dxnetFriendBlockedUntil, now),
          ),
        ),
      );
    const changedCount = Math.max(
      states.length,
      Number(changedSummary?.count ?? states.length),
    );

    for (
      let offset = 0;
      offset < states.length;
      offset += TASK_STAGE_CHUNK_SIZE
    ) {
      this.assertActive(outerSignal, leaseSignal);
      const chunk = states.slice(offset, offset + TASK_STAGE_CHUNK_SIZE);
      const rows: NewAutoUpdateTaskRow[] = chunk.map((state) => ({
        id: this.taskId(window.businessDate, state.friendCode),
        type: DAILY_TASK_TYPE,
        friendCode: state.friendCode,
        cabinetUserId: state.cabinetUserId,
        status: 'queued',
        priority: 0,
        runAt: now,
        attempts: 0,
        lastError: null,
        metrics: {
          businessDate: window.businessDate,
          windowStart: window.start.toISOString(),
          windowEnd: window.end.toISOString(),
          jobId: null,
          outcome: 'staged',
        },
        createdAt: now,
        updatedAt: now,
      }));
      await this.pg.db
        .insert(autoUpdateTasks)
        .values(rows)
        .onConflictDoNothing();
    }

    await this.pg.db
      .update(autoUpdateRuns)
      .set({
        status: 'completed',
        totalUsers: states.length,
        triggered: states.length,
        skippedNoChange: Math.max(0, changedCount - states.length),
        failed: 0,
      })
      .where(eq(autoUpdateRuns.bucketKey, bucketKey));

    this.logger.log(
      `daily full update staged date=${window.businessDate} changed=${changedCount} eligible=${states.length}`,
    );
    return states.length;
  }

  private async reconcileProcessingTasks(
    now: Date,
    signal?: AbortSignal,
  ): Promise<number> {
    const tasks = await this.pg.db
      .select()
      .from(autoUpdateTasks)
      .where(
        and(
          eq(autoUpdateTasks.type, DAILY_TASK_TYPE),
          eq(autoUpdateTasks.status, 'processing'),
        ),
      )
      .orderBy(asc(autoUpdateTasks.updatedAt))
      .limit(100);
    let reconciled = 0;
    for (const task of tasks) {
      signal?.throwIfAborted();
      if (await this.reconcileTask(task, now)) {
        reconciled++;
      }
    }
    return reconciled;
  }

  private async reconcileTask(
    task: AutoUpdateTaskRow,
    now: Date,
  ): Promise<boolean> {
    const trackedJobId = this.metricString(task, 'jobId');
    const tracked = trackedJobId
      ? await this.jobs.findById(trackedJobId)
      : null;
    const job = tracked ?? (await this.jobs.findLatestDailyFullUpdate(task.id));
    if (job) {
      return this.reconcileTrackedJob(task, job, now);
    }
    const claimAge = now.getTime() - new Date(task.updatedAt).getTime();
    if (claimAge < this.timing.dailyFullUpdateClaimTimeoutMs) {
      return false;
    }
    await this.requeueOrFail(task, now, 'stale daily dispatch claim');
    return true;
  }

  private async reconcileTrackedJob(
    task: AutoUpdateTaskRow,
    job: JobResponse,
    now: Date,
  ): Promise<boolean> {
    if (job.status === 'completed') {
      await this.markTaskCompleted(task, job.id);
      return true;
    }
    if (job.status === 'failed' || job.status === 'canceled') {
      if (
        job.status === 'failed' &&
        (job.errorCode === 'upstream_maintenance' ||
          classifyDxnetJobErrorCode(
            {
              jobType: job.jobType,
              stage: job.stage,
              errorCode: job.errorCode ?? null,
              error: job.error ?? null,
            },
            '',
          ) === 'upstream_maintenance')
      ) {
        await this.deferMaintenanceTask(
          task,
          now,
          job.error ?? 'upstream_maintenance',
          job.id,
        );
        return true;
      }
      if (
        job.status === 'failed' &&
        job.errorCode === 'cabinet_friend_limit_reached'
      ) {
        await this.skipFriendLimitBlockedTask(
          task,
          now,
          job.error ?? 'cabinet_friend_limit_reached',
          job.id,
        );
        return true;
      }
      await this.requeueOrFail(
        task,
        now,
        job.error ?? `tracked job ${job.status}`,
        job.id,
      );
      return true;
    }
    if (this.metricString(task, 'jobId') !== job.id) {
      await this.trackJob(task, job.id, 'recovered');
      return true;
    }
    return false;
  }

  private async dispatchQueuedTasks(
    now: Date,
    limit: number,
    signal?: AbortSignal,
  ): Promise<number> {
    const tasks = await this.pg.db
      .select()
      .from(autoUpdateTasks)
      .where(
        and(
          eq(autoUpdateTasks.type, DAILY_TASK_TYPE),
          eq(autoUpdateTasks.status, 'queued'),
          or(isNull(autoUpdateTasks.runAt), lte(autoUpdateTasks.runAt, now)),
        ),
      )
      .orderBy(asc(autoUpdateTasks.runAt), asc(autoUpdateTasks.createdAt))
      .limit(limit);
    let dispatched = 0;
    for (const task of tasks) {
      signal?.throwIfAborted();
      if (!(await this.isTaskStillEligible(task, now))) {
        await this.cancelOptedOutTask(task, 'queued');
        continue;
      }
      const claimed = await this.claimTask(task.id, now);
      if (!claimed) {
        continue;
      }
      if (await this.dispatchTask(claimed, now)) {
        dispatched++;
      }
    }
    return dispatched;
  }

  private async isTaskStillEligible(
    task: AutoUpdateTaskRow,
    now = new Date(),
  ): Promise<boolean> {
    const [eligible] = await this.pg.db
      .select({ friendCode: autoUpdateProbeStates.friendCode })
      .from(autoUpdateProbeStates)
      .innerJoin(users, eq(users.friendCode, autoUpdateProbeStates.friendCode))
      .where(
        and(
          eq(autoUpdateProbeStates.friendCode, task.friendCode),
          eq(autoUpdateProbeStates.cabinetUserId, task.cabinetUserId),
          eq(autoUpdateProbeStates.enabled, true),
          eq(users.autoUpdate, true),
          or(
            isNull(autoUpdateProbeStates.dxnetFriendBlockedUntil),
            lte(autoUpdateProbeStates.dxnetFriendBlockedUntil, now),
          ),
        ),
      )
      .limit(1);
    return Boolean(eligible);
  }

  private async cancelOptedOutTask(
    task: AutoUpdateTaskRow,
    expectedStatus: 'queued' | 'processing',
  ): Promise<void> {
    await this.pg.db
      .update(autoUpdateTasks)
      .set({
        status: 'canceled',
        runAt: null,
        lastError: 'auto_update disabled by user',
        metrics: {
          ...(task.metrics ?? {}),
          jobId: null,
          outcome: 'canceled_opted_out',
        },
      })
      .where(
        and(
          eq(autoUpdateTasks.id, task.id),
          eq(autoUpdateTasks.status, expectedStatus),
        ),
      );
  }

  private async claimTask(
    taskId: string,
    now: Date,
  ): Promise<AutoUpdateTaskRow | null> {
    const [claimed] = await this.pg.db
      .update(autoUpdateTasks)
      .set({
        status: 'processing',
        runAt: null,
        lastError: null,
        attempts: sql`${autoUpdateTasks.attempts} + 1`,
      })
      .where(
        and(
          eq(autoUpdateTasks.id, taskId),
          eq(autoUpdateTasks.type, DAILY_TASK_TYPE),
          eq(autoUpdateTasks.status, 'queued'),
          or(isNull(autoUpdateTasks.runAt), lte(autoUpdateTasks.runAt, now)),
        ),
      )
      .returning();
    return claimed ?? null;
  }

  private async dispatchTask(
    task: AutoUpdateTaskRow,
    now: Date,
  ): Promise<boolean> {
    try {
      if (!(await this.isTaskStillEligible(task, now))) {
        await this.cancelOptedOutTask(task, 'processing');
        return false;
      }
      const recovered = await this.jobs.findLatestDailyFullUpdate(task.id);
      if (recovered && !['failed', 'canceled'].includes(recovered.status)) {
        await this.trackOrComplete(task, recovered, 'recovered');
        return true;
      }
      const active = await this.jobs.getActiveFullUpdateScoreByFriendCode(
        task.friendCode,
      );
      if (active) {
        await this.trackOrComplete(task, active, 'covered_by_active');
        return true;
      }
      const { jobId } = await this.jobs.create({
        friendCode: task.friendCode,
        jobType: 'update_score',
        source: 'auto_update',
        expectedCabinetUserId: task.cabinetUserId,
        diffsToScrape: [...DXNET_ALL_DIFFICULTIES],
        fcfsOnly: true,
        cancelActiveJobs: false,
        context: {
          source: DAILY_JOB_SOURCE,
          dailyTaskId: task.id,
          businessDate: this.metricString(task, 'businessDate'),
          windowStart: this.metricString(task, 'windowStart'),
          windowEnd: this.metricString(task, 'windowEnd'),
        },
      });
      await this.trackJob(task, jobId, 'created');
      return true;
    } catch (error) {
      if (error instanceof DxnetAutoUpdateIneligibleException) {
        await this.cancelOptedOutTask(task, 'processing');
        return false;
      }
      await this.requeueOrFail(task, now, this.errorMessage(error));
      return false;
    }
  }

  private async trackOrComplete(
    task: AutoUpdateTaskRow,
    job: JobResponse,
    outcome: string,
  ): Promise<void> {
    if (job.status === 'completed') {
      await this.markTaskCompleted(task, job.id, outcome);
      return;
    }
    await this.trackJob(task, job.id, outcome);
  }

  private async trackJob(
    task: AutoUpdateTaskRow,
    jobId: string,
    outcome: string,
  ): Promise<void> {
    await this.pg.db
      .update(autoUpdateTasks)
      .set({
        metrics: { ...(task.metrics ?? {}), jobId, outcome },
        lastError: null,
      })
      .where(
        and(
          eq(autoUpdateTasks.id, task.id),
          eq(autoUpdateTasks.status, 'processing'),
        ),
      );
  }

  private async markTaskCompleted(
    task: AutoUpdateTaskRow,
    jobId: string,
    outcome = 'completed',
  ): Promise<void> {
    await this.pg.db
      .update(autoUpdateTasks)
      .set({
        status: 'completed',
        runAt: null,
        lastError: null,
        metrics: { ...(task.metrics ?? {}), jobId, outcome },
      })
      .where(
        and(
          eq(autoUpdateTasks.id, task.id),
          eq(autoUpdateTasks.status, 'processing'),
        ),
      );
    await this.pg.db
      .update(autoUpdateProbeStates)
      .set({ dxnetFriendBlockedUntil: null })
      .where(eq(autoUpdateProbeStates.friendCode, task.friendCode));
  }

  private async deferMaintenanceTask(
    task: AutoUpdateTaskRow,
    now: Date,
    error: string,
    previousJobId?: string,
  ): Promise<void> {
    const runAt = this.upstreamCircuit
      ? this.upstreamCircuit.computeDeferredRunAt('dxnet', now, task.friendCode)
      : new Date(now.getTime() + this.timing.dailyFullUpdateRetryMs);
    await this.pg.db
      .update(autoUpdateTasks)
      .set({
        status: 'queued',
        attempts: sql`GREATEST(0, ${autoUpdateTasks.attempts} - 1)`,
        runAt,
        lastError: error,
        metrics: {
          ...(task.metrics ?? {}),
          jobId: null,
          ...(previousJobId ? { previousJobId } : {}),
          outcome: 'deferred_upstream_maintenance',
          deferredUntil: runAt.toISOString(),
        },
      })
      .where(
        and(
          eq(autoUpdateTasks.id, task.id),
          eq(autoUpdateTasks.status, 'processing'),
        ),
      );
  }

  private async skipFriendLimitBlockedTask(
    task: AutoUpdateTaskRow,
    now: Date,
    error: string,
    previousJobId?: string,
  ): Promise<void> {
    const cooldownMs =
      this.timing.dxnetFriendLimitCooldownMs ??
      DEFAULT_DXNET_FRIEND_LIMIT_COOLDOWN_MS;
    const blockedUntil = new Date(now.getTime() + cooldownMs);
    await this.pg.db
      .update(autoUpdateTasks)
      .set({
        status: 'canceled',
        runAt: null,
        lastError: error,
        metrics: {
          ...(task.metrics ?? {}),
          jobId: null,
          ...(previousJobId ? { previousJobId } : {}),
          outcome: 'skipped_friend_limit',
          blockedUntil: blockedUntil.toISOString(),
        },
      })
      .where(
        and(
          eq(autoUpdateTasks.id, task.id),
          eq(autoUpdateTasks.status, 'processing'),
        ),
      );
    await this.pg.db
      .update(autoUpdateProbeStates)
      .set({
        dxnetFriendBlockedUntil: blockedUntil,
        pendingFullUpdateAt: null,
        pendingSettledDiffs: [],
        settledErrorCount: 0,
        pendingFastFcfsDiffs: [],
        pendingFastApDiffs: [],
        nextFastFcfsAt: null,
        fastFcfsErrorCount: 0,
      })
      .where(eq(autoUpdateProbeStates.friendCode, task.friendCode));
    this.logger.warn(
      `daily full update skipped due to target friend limit fc=${task.friendCode} blockedUntil=${blockedUntil.toISOString()}`,
    );
  }

  private async requeueOrFail(
    task: AutoUpdateTaskRow,
    now: Date,
    error: string,
    previousJobId?: string,
  ): Promise<void> {
    const terminal = task.attempts >= this.timing.dailyFullUpdateMaxAttempts;
    const retryDelayMs =
      this.timing.dailyFullUpdateRetryMs * Math.max(1, task.attempts);
    await this.pg.db
      .update(autoUpdateTasks)
      .set({
        status: terminal ? 'failed' : 'queued',
        runAt: terminal ? null : new Date(now.getTime() + retryDelayMs),
        lastError: error,
        metrics: {
          ...(task.metrics ?? {}),
          jobId: null,
          ...(previousJobId ? { previousJobId } : {}),
          outcome: terminal ? 'failed' : 'retry_scheduled',
        },
      })
      .where(
        and(
          eq(autoUpdateTasks.id, task.id),
          eq(autoUpdateTasks.status, 'processing'),
        ),
      );
  }

  private metricString(task: AutoUpdateTaskRow, key: string): string | null {
    const value = task.metrics?.[key];
    return typeof value === 'string' ? value : null;
  }

  private taskId(businessDate: string, friendCode: string): string {
    return `${DAILY_RUN_PREFIX}:${businessDate}:${friendCode}`;
  }

  private assertActive(...signals: Array<AbortSignal | undefined>): void {
    for (const signal of signals) {
      signal?.throwIfAborted();
    }
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
