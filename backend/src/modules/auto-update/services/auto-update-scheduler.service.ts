/* eslint-disable max-lines */
import { DXNET_ALL_DIFFICULTIES } from '@maimai-score-hub/shared';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { CronJob } from 'cron';
import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
} from 'drizzle-orm';
import { randomUUID } from 'node:crypto';

import { PgService, type PgExecutor } from '../../../common/pg/pg.service';
import {
  autoUpdateProbeStates,
  autoUpdateRuns,
  autoUpdateTasks,
  users,
  type AutoUpdateProbeStateRow,
  type AutoUpdateTaskRow,
  type AutoUpdateTier,
  type NewAutoUpdateProbeStateRow,
} from '../../../common/pg/schema';
import { RedisLeaseService } from '../../../common/redis/redis-lease.service';
import { BotStatusService } from '../../bots/services/bot-status.service';
import { DxnetAutoUpdateIneligibleException } from '../../job/dxnet-job.exceptions';
import type { JobResponse } from '../../job/job.types';
import { JobService } from '../../job/services/job.service';
import { DauService } from '../../observability/services/dau.service';
import { MetricsService } from '../../observability/services/metrics.service';
import { ProberExportService } from '../../prober-export/services/prober-export.service';
import { SdgbJobDispatcher } from '../../sdgb-worker/services/sdgb-job.dispatcher';
import { SyncService } from '../../sync/services/sync.service';
import { UsersService } from '../../users/services/users.service';
import { AutoUpdateActivityService } from './auto-update-activity.service';
import { AutoUpdateDailyFullUpdateService } from './auto-update-daily-full-update.service';
import { AutoUpdateFcfsWindowService } from './auto-update-fcfs-window.service';
import {
  AutoUpdateSchedulerTimingService,
  countRivalDetails,
} from './auto-update-scheduler-timing.service';
import { runTimeBudgetedBatch } from './time-budgeted-batch';

const SCHEDULER_VERSION = 'rival-first-v1';
const SETTLED_FULL_UPDATE_SOURCE = 'auto_update_settled_full_update';
const SETTLED_FULL_UPDATE_TASK_TYPE = 'settled_full_update' as const;
const SYNC_STATE_CHUNK_SIZE = 1000;

type AutoUpdateProbeResult = {
  friendCode: string;
  cabinetUserId: number;
  action: 'triggered' | 'skipped' | 'failed';
  message?: string;
};
type RivalMusic = Awaited<
  ReturnType<SdgbJobDispatcher['getRivalHash']>
>['music'];
type PendingFullUpdateSummary = {
  due: number;
  created: number;
  coveredByActive: number;
  deferred: number;
  failed: number;
};

function coversAllDifficulties(job: JobResponse): boolean {
  if (job.musicIds?.length) {
    return false;
  }
  if (!job.diffsToScrape?.length) {
    return true;
  }
  return DXNET_ALL_DIFFICULTIES.every((diff) =>
    job.diffsToScrape?.includes(diff),
  );
}

@Injectable()
export class AutoUpdateSchedulerService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(AutoUpdateSchedulerService.name);
  private cron: CronJob | null = null;
  private running = false;

  constructor(
    private readonly users: UsersService,
    private readonly jobs: JobService,
    private readonly botStatus: BotStatusService,
    private readonly sdgb: SdgbJobDispatcher,
    private readonly syncService: SyncService,
    private readonly proberExports: ProberExportService,
    private readonly pg: PgService,
    private readonly timing: AutoUpdateSchedulerTimingService,
    private readonly activity: AutoUpdateActivityService,
    private readonly fcfsWindow: AutoUpdateFcfsWindowService,
    private readonly dailyFullUpdate: AutoUpdateDailyFullUpdateService,
    private readonly leases: RedisLeaseService,
    @Optional() private readonly metrics?: MetricsService,
    @Optional() private readonly dau?: DauService,
  ) {}

  onModuleInit() {
    this.cron = new CronJob(
      this.timing.cronExpr,
      () => {
        this.runSweepLeased().catch((err) =>
          this.logger.error('Auto-update cron sweep failed', err),
        );
      },
      null,
      true,
    );
    this.logger.log(
      `Rival-first auto-update scheduler started (cron=${this.timing.cronExpr})`,
    );
  }

  onModuleDestroy() {
    this.cron?.stop();
    this.cron = null;
  }

  private currentBucketKey(): string {
    const last = this.cron?.lastDate();
    const ref = last instanceof Date ? last : new Date();
    return ref.toISOString().slice(0, 16);
  }

  private async runSweepLeased(): Promise<void> {
    const result = await this.leases.run(
      {
        name: 'auto-update-sweep',
        ttlMs: this.timing.leaseTtlMs,
        renewEveryMs: this.timing.leaseRenewEveryMs,
        hardTimeoutMs: this.timing.sweepHardTimeoutMs,
        abortGraceMs: this.timing.sweepAbortGraceMs,
      },
      ({ signal }) => this.runSweepClaimed(signal),
    );
    if (!result.acquired) {
      this.logger.debug(
        'Skipping auto-update sweep: another replica owns the lease',
      );
    }
  }

  private async runSweepClaimed(
    signal?: AbortSignal,
  ): Promise<Awaited<
    ReturnType<AutoUpdateSchedulerService['runSweep']>
  > | null> {
    signal?.throwIfAborted();
    const bucketKey = this.currentBucketKey();
    const inserted = await this.pg.db
      .insert(autoUpdateRuns)
      .values({
        bucketKey,
        triggeredAt: new Date(),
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
      return null;
    }

    let summary: Awaited<ReturnType<AutoUpdateSchedulerService['runSweep']>>;
    try {
      signal?.throwIfAborted();
      summary = await this.runSweep(signal);
      signal?.throwIfAborted();
    } catch (error) {
      try {
        await this.pg.db
          .update(autoUpdateRuns)
          .set({
            status: 'failed',
            finishedAt: new Date(),
            lastError: error instanceof Error ? error.message : String(error),
          })
          .where(eq(autoUpdateRuns.bucketKey, bucketKey));
      } catch (err) {
        this.logger.warn(
          `failed to finalize aborted auto-update run: ${String(err)}`,
        );
      }
      throw error;
    }
    try {
      await this.pg.db
        .update(autoUpdateRuns)
        .set({
          status: 'completed',
          finishedAt: new Date(),
          lastError: null,
          totalUsers: summary.totalUsers,
          triggered: summary.triggered,
          skippedNoChange: summary.skippedNoChange,
          failed: summary.failed,
        })
        .where(eq(autoUpdateRuns.bucketKey, bucketKey));
    } catch (err) {
      this.logger.warn(
        `failed to finalize auto-update run row: ${String(err)}`,
      );
    }
    return summary;
  }

  // eslint-disable-next-line complexity
  async runSweep(signal?: AbortSignal): Promise<{
    totalUsers: number;
    triggered: number;
    skippedNoChange: number;
    failed: number;
    entries: Array<{
      friendCode: string;
      cabinetUserId: number;
      action: 'triggered' | 'skipped' | 'failed';
      message?: string;
    }>;
  }> {
    if (this.running) {
      this.logger.warn('Auto-update sweep already running, skipping tick');
      return {
        totalUsers: 0,
        triggered: 0,
        skippedNoChange: 0,
        failed: 0,
        entries: [],
      };
    }

    this.running = true;
    try {
      signal?.throwIfAborted();
      const now = new Date();
      await this.syncEnabledStates(now, signal);
      signal?.throwIfAborted();

      const due = await this.findDueRivalStates(now);
      const results = await this.runDueStates(due, signal);
      signal?.throwIfAborted();

      const mapDue = await this.findDueMapStates(now);
      const mapResults = await this.runDueMapStates(mapDue, signal);
      signal?.throwIfAborted();
      const fcfsWindow = await this.fcfsWindow.run(now, signal).catch((err) => {
        this.logger.warn(
          `targeted FC/FS sweep failed: ${
            err instanceof Error ? err.message : err
          }`,
        );
        return null;
      });
      signal?.throwIfAborted();
      const pendingFullReconciled = await this.reconcileSettledFullUpdateTasks(
        now,
        signal,
      );
      signal?.throwIfAborted();
      const pendingFullActive = await this.jobs.countActiveUpdateScoreBySource(
        SETTLED_FULL_UPDATE_SOURCE,
      );
      const pendingFullDispatchLimit =
        this.timing.settledFullUpdateDispatchLimit(pendingFullActive);
      const pendingFullUpdateDue = pendingFullDispatchLimit
        ? await this.findDuePendingFullUpdateStates(
            now,
            pendingFullDispatchLimit,
          )
        : [];
      const pendingFullUpdate = await this.runDuePendingFullUpdateStates(
        pendingFullUpdateDue,
        now,
        signal,
      );
      const dailyFullUpdate = await this.dailyFullUpdate
        .run(now, signal)
        .catch((err) => {
          this.logger.warn(
            `daily full update sweep failed: ${
              err instanceof Error ? err.message : err
            }`,
          );
          return null;
        });

      const triggered = results.filter((r) => r.action === 'triggered').length;
      const skippedNoChange =
        results.filter((r) => r.action === 'skipped').length +
        mapResults.filter((r) => r.action === 'skipped').length;
      const failed =
        results.filter((r) => r.action === 'failed').length +
        mapResults.filter((r) => r.action === 'failed').length;

      this.logger.log(
        `rival-first auto-update sweep done: ${triggered} changed, ${skippedNoChange} unchanged, ${failed} failed (rivalDue=${due.length}, rivalProcessed=${results.length}, rivalDeferred=${due.length - results.length}, mapDue=${mapDue.length}, mapProcessed=${mapResults.length}, mapDeferred=${mapDue.length - mapResults.length}, fcfsWindow=${fcfsWindow?.windowKey ?? '-'}, fcfsChangedUsers=${fcfsWindow?.changedUsers ?? 0}, pendingFullReconciled=${pendingFullReconciled}, pendingFullActive=${pendingFullActive}, pendingFullLimit=${pendingFullDispatchLimit}, pendingFullDue=${pendingFullUpdate.due}, pendingFullCreated=${pendingFullUpdate.created}, pendingFullCovered=${pendingFullUpdate.coveredByActive}, pendingFullDeferred=${pendingFullUpdate.deferred}, pendingFullFailed=${pendingFullUpdate.failed}, dailyDate=${dailyFullUpdate?.businessDate ?? '-'}, dailyStaged=${dailyFullUpdate?.staged ?? 0}, dailyReconciled=${dailyFullUpdate?.reconciled ?? 0}, dailyDispatched=${dailyFullUpdate?.dispatched ?? 0}, dailyActive=${dailyFullUpdate?.activeDailyUpdateScores ?? 0}, dailyLimit=${dailyFullUpdate?.dispatchLimit ?? 0})`,
      );

      return {
        totalUsers: results.length + mapResults.length,
        triggered,
        skippedNoChange,
        failed,
        entries: [...results, ...mapResults],
      };
    } finally {
      this.running = false;
    }
  }

  private async findDueRivalStates(
    now: Date,
  ): Promise<AutoUpdateProbeStateRow[]> {
    return this.pg.db
      .select()
      .from(autoUpdateProbeStates)
      .where(
        and(
          eq(autoUpdateProbeStates.enabled, true),
          lte(autoUpdateProbeStates.nextRivalProbeAt, now),
          or(
            isNull(autoUpdateProbeStates.backoffUntil),
            lte(autoUpdateProbeStates.backoffUntil, now),
          ),
        ),
      )
      .orderBy(asc(autoUpdateProbeStates.nextRivalProbeAt))
      .limit(this.timing.rivalBatchLimit);
  }

  private async findDueMapStates(
    now: Date,
  ): Promise<AutoUpdateProbeStateRow[]> {
    return this.pg.db
      .select()
      .from(autoUpdateProbeStates)
      .where(
        and(
          eq(autoUpdateProbeStates.enabled, true),
          lte(autoUpdateProbeStates.nextMapProbeAt, now),
          or(
            isNull(autoUpdateProbeStates.backoffUntil),
            lte(autoUpdateProbeStates.backoffUntil, now),
          ),
        ),
      )
      .orderBy(asc(autoUpdateProbeStates.nextMapProbeAt))
      .limit(this.timing.mapBatchLimit);
  }

  private async findDuePendingFullUpdateStates(
    now: Date,
    limit: number,
  ): Promise<AutoUpdateProbeStateRow[]> {
    return this.pg.db
      .select()
      .from(autoUpdateProbeStates)
      .where(
        and(
          eq(autoUpdateProbeStates.enabled, true),
          isNotNull(autoUpdateProbeStates.pendingFullUpdateAt),
          lte(autoUpdateProbeStates.pendingFullUpdateAt, now),
          or(
            isNull(autoUpdateProbeStates.backoffUntil),
            lte(autoUpdateProbeStates.backoffUntil, now),
          ),
        ),
      )
      .orderBy(asc(autoUpdateProbeStates.pendingFullUpdateAt))
      .limit(limit);
  }

  private async syncEnabledStates(
    now: Date,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    const users = await this.users.getAutoUpdateUsers();
    signal?.throwIfAborted();
    const existingStates = await this.pg.db
      .select({
        friendCode: autoUpdateProbeStates.friendCode,
        cabinetUserId: autoUpdateProbeStates.cabinetUserId,
        enabled: autoUpdateProbeStates.enabled,
        schedulerVersion: autoUpdateProbeStates.schedulerVersion,
      })
      .from(autoUpdateProbeStates);

    const existingByFriendCode = new Map(
      existingStates.map((state) => [state.friendCode, state] as const),
    );
    const activeFriendCodes = new Set<string>();
    const toUpsert: typeof users = [];
    for (const user of users) {
      activeFriendCodes.add(user.friendCode);
      const existing = existingByFriendCode.get(user.friendCode);
      if (
        !existing ||
        existing.enabled !== true ||
        existing.cabinetUserId !== user.cabinetUserId ||
        existing.schedulerVersion !== SCHEDULER_VERSION
      ) {
        toUpsert.push(user);
      }
    }

    for (
      let offset = 0;
      offset < toUpsert.length;
      offset += SYNC_STATE_CHUNK_SIZE
    ) {
      signal?.throwIfAborted();
      const chunk = toUpsert.slice(offset, offset + SYNC_STATE_CHUNK_SIZE);
      const rows: NewAutoUpdateProbeStateRow[] = chunk.map((u) => ({
        friendCode: u.friendCode,
        cabinetUserId: u.cabinetUserId,
        enabled: true,
        schedulerVersion: SCHEDULER_VERSION,
        tier: 'cold',
        lastRivalHash: null,
        lastObservedRivalHash: null,
        nextRivalProbeAt: this.timing.initialRivalProbeAt(u.friendCode, now),
        nextMapProbeAt: this.timing.initialMapProbeAt(u.friendCode, now),
        habitMultiplier: 1,
        loadMultiplier: 1,
        rivalErrorCount: 0,
        mapErrorCount: 0,
        lastAutoUpdateActivityAt: null,
        pendingFullUpdateAt: null,
        lastFcfsUpdateAt: null,
        nextFcfsUpdateAt: null,
        pendingFcfsMusicIds: [],
        pendingFcfsWindowStart: null,
        pendingFcfsWindowEnd: null,
        pendingFcfsRequestedAt: null,
        pendingFcfsCount: 0,
        fcfsErrorCount: 0,
        backoffUntil: null,
      }));
      await this.pg.db
        .insert(autoUpdateProbeStates)
        .values(rows)
        .onConflictDoUpdate({
          target: autoUpdateProbeStates.friendCode,
          set: {
            cabinetUserId: sql`excluded.cabinet_user_id`,
            enabled: true,
            schedulerVersion: SCHEDULER_VERSION,
            updatedAt: now,
          },
        });
    }

    const toDisable: string[] = [];
    for (const state of existingStates) {
      if (state.enabled === true && !activeFriendCodes.has(state.friendCode)) {
        toDisable.push(state.friendCode);
      }
    }

    for (
      let offset = 0;
      offset < toDisable.length;
      offset += SYNC_STATE_CHUNK_SIZE
    ) {
      signal?.throwIfAborted();
      const chunk = toDisable.slice(offset, offset + SYNC_STATE_CHUNK_SIZE);
      await this.pg.db
        .update(autoUpdateProbeStates)
        .set({ enabled: false })
        .where(
          and(
            inArray(autoUpdateProbeStates.friendCode, chunk),
            eq(autoUpdateProbeStates.enabled, true),
          ),
        );
    }
  }

  private async runDueStates(
    states: AutoUpdateProbeStateRow[],
    signal?: AbortSignal,
  ): Promise<AutoUpdateProbeResult[]> {
    return runTimeBudgetedBatch({
      items: states,
      concurrency: this.timing.concurrency,
      budgetMs: Math.min(60_000, this.timing.sweepHardTimeoutMs / 10),
      process: (state) => this.processRivalProbe(state),
      signal,
    });
  }

  private async runDueMapStates(
    states: AutoUpdateProbeStateRow[],
    signal?: AbortSignal,
  ): Promise<AutoUpdateProbeResult[]> {
    return runTimeBudgetedBatch({
      items: states,
      concurrency: this.timing.mapConcurrency,
      budgetMs: Math.min(60_000, this.timing.sweepHardTimeoutMs / 10),
      process: (state) => this.processMapProbe(state),
      signal,
    });
  }

  private async runDuePendingFullUpdateStates(
    states: AutoUpdateProbeStateRow[],
    now: Date,
    signal?: AbortSignal,
  ): Promise<PendingFullUpdateSummary> {
    const results: Array<
      'created' | 'coveredByActive' | 'deferred' | 'failed'
    > = [];
    let next = 0;
    const workers = Array.from(
      { length: Math.min(this.timing.mapConcurrency, states.length) },
      async () => {
        while (next < states.length) {
          signal?.throwIfAborted();
          const index = next++;
          results[index] = await this.processPendingFullUpdate(
            states[index],
            now,
          );
        }
      },
    );
    await Promise.all(workers);
    return {
      due: states.length,
      created: results.filter((r) => r === 'created').length,
      coveredByActive: results.filter((r) => r === 'coveredByActive').length,
      deferred: results.filter((r) => r === 'deferred').length,
      failed: results.filter((r) => r === 'failed').length,
    };
  }

  private async processPendingFullUpdate(
    state: AutoUpdateProbeStateRow,
    now: Date,
  ): Promise<'created' | 'coveredByActive' | 'deferred' | 'failed'> {
    const active = await this.jobs.getActiveUpdateScoreByFriendCode(
      state.friendCode,
    );
    if (active && !coversAllDifficulties(active)) {
      return 'deferred';
    }
    const taskId = randomUUID();
    const metrics = {
      source: 'settled_activity',
      pendingFullUpdateAt: state.pendingFullUpdateAt?.toISOString() ?? null,
      lastActivityAt: state.lastAutoUpdateActivityAt?.toISOString() ?? null,
      outcome: 'claiming',
    };
    const taskSnapshot: AutoUpdateTaskRow = {
      id: taskId,
      type: SETTLED_FULL_UPDATE_TASK_TYPE,
      friendCode: state.friendCode,
      cabinetUserId: state.cabinetUserId,
      status: 'processing',
      priority: 0,
      runAt: now,
      attempts: 1,
      lastError: null,
      metrics,
      createdAt: now,
      updatedAt: now,
    };
    await this.pg.db.insert(autoUpdateTasks).values(taskSnapshot);
    try {
      if (active) {
        await Promise.all([
          this.trackSettledFullUpdateJob(
            taskSnapshot,
            active.id,
            'covered_by_active',
          ),
          this.clearPendingFullUpdate(
            state.friendCode,
            state.pendingFullUpdateAt,
          ),
        ]);
        return 'coveredByActive';
      }

      const created = await this.jobs.create({
        friendCode: state.friendCode,
        jobType: 'update_score',
        source: 'auto_update',
        expectedCabinetUserId: state.cabinetUserId,
        diffsToScrape: [...DXNET_ALL_DIFFICULTIES],
        fcfsOnly: true,
        cancelActiveJobs: false,
        context: {
          source: SETTLED_FULL_UPDATE_SOURCE,
          settledTaskId: taskId,
          lastActivityAt: state.lastAutoUpdateActivityAt?.toISOString() ?? null,
        },
      });
      await Promise.all([
        this.trackSettledFullUpdateJob(taskSnapshot, created.jobId, 'created'),
        this.clearPendingFullUpdate(
          state.friendCode,
          state.pendingFullUpdateAt,
        ),
      ]);
      return 'created';
    } catch (err) {
      if (err instanceof DxnetAutoUpdateIneligibleException) {
        await this.cancelOptedOutSettledTask(
          taskSnapshot,
          state.friendCode,
          state.pendingFullUpdateAt,
        );
        return 'deferred';
      }
      await this.failSettledFullUpdateTask(
        taskSnapshot,
        now,
        err instanceof Error ? err.message : String(err),
        undefined,
        state.pendingFullUpdateAt,
      );
      this.logger.warn(
        `failed to create settled full update fc=${state.friendCode}: ${
          err instanceof Error ? err.message : err
        }`,
      );
      return 'failed';
    }
  }

  private async cancelOptedOutSettledTask(
    task: AutoUpdateTaskRow,
    friendCode: string,
    claimedPendingAt?: Date | null,
  ): Promise<void> {
    await this.pg.withTransaction(async (tx) => {
      await tx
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
            eq(autoUpdateTasks.status, 'processing'),
          ),
        );
      await tx
        .update(autoUpdateProbeStates)
        .set({
          enabled: false,
          pendingFullUpdateAt: null,
          schedulerVersion: SCHEDULER_VERSION,
        })
        .where(
          claimedPendingAt
            ? and(
                eq(autoUpdateProbeStates.friendCode, friendCode),
                or(
                  isNull(autoUpdateProbeStates.pendingFullUpdateAt),
                  eq(
                    autoUpdateProbeStates.pendingFullUpdateAt,
                    claimedPendingAt,
                  ),
                ),
              )
            : eq(autoUpdateProbeStates.friendCode, friendCode),
        );
    });
  }

  private async clearPendingFullUpdate(
    friendCode: string,
    pendingAt?: Date | null,
  ): Promise<void> {
    const where = pendingAt
      ? and(
          eq(autoUpdateProbeStates.friendCode, friendCode),
          eq(autoUpdateProbeStates.pendingFullUpdateAt, pendingAt),
        )
      : eq(autoUpdateProbeStates.friendCode, friendCode);
    await this.pg.db
      .update(autoUpdateProbeStates)
      .set({
        pendingFullUpdateAt: null,
        schedulerVersion: SCHEDULER_VERSION,
      })
      .where(where);
  }

  private async reconcileSettledFullUpdateTasks(
    now: Date,
    signal?: AbortSignal,
  ): Promise<number> {
    const tasks = await this.pg.db
      .select()
      .from(autoUpdateTasks)
      .where(
        and(
          eq(autoUpdateTasks.type, SETTLED_FULL_UPDATE_TASK_TYPE),
          eq(autoUpdateTasks.status, 'processing'),
        ),
      )
      .orderBy(asc(autoUpdateTasks.updatedAt))
      .limit(100);
    let reconciled = 0;
    for (const task of tasks) {
      signal?.throwIfAborted();
      if (await this.reconcileSettledFullUpdateTask(task, now)) {
        reconciled++;
      }
    }
    return reconciled;
  }

  private async reconcileSettledFullUpdateTask(
    task: AutoUpdateTaskRow,
    now: Date,
  ): Promise<boolean> {
    const trackedJobId = this.taskMetricString(task, 'jobId');
    const tracked = trackedJobId
      ? await this.jobs.findById(trackedJobId)
      : null;
    const job =
      tracked ?? (await this.jobs.findLatestSettledFullUpdate(task.id));
    if (job) {
      return this.reconcileSettledTrackedJob(task, job, now);
    }
    const updatedAt = new Date(task.updatedAt ?? task.createdAt ?? now);
    if (
      now.getTime() - updatedAt.getTime() <
      this.timing.settledFullUpdateClaimTimeoutMs
    ) {
      return false;
    }
    await this.failSettledFullUpdateTask(
      task,
      now,
      'stale settled full-update dispatch claim',
      undefined,
      this.taskMetricDate(task, 'pendingFullUpdateAt'),
    );
    return true;
  }

  private async reconcileSettledTrackedJob(
    task: AutoUpdateTaskRow,
    job: JobResponse,
    now: Date,
  ): Promise<boolean> {
    if (job.status === 'completed') {
      await this.pg.db
        .update(autoUpdateTasks)
        .set({
          status: 'completed',
          runAt: null,
          lastError: null,
          metrics: {
            ...(task.metrics ?? {}),
            jobId: job.id,
            outcome: 'completed',
          },
        })
        .where(
          and(
            eq(autoUpdateTasks.id, task.id),
            eq(autoUpdateTasks.status, 'processing'),
          ),
        );
      return true;
    }
    if (job.status === 'failed' || job.status === 'canceled') {
      await this.failSettledFullUpdateTask(
        task,
        now,
        job.error ?? `tracked job ${job.status}`,
        job.id,
        this.taskMetricDate(task, 'pendingFullUpdateAt'),
      );
      return true;
    }
    if (this.taskMetricString(task, 'jobId') !== job.id) {
      await this.trackSettledFullUpdateJob(task, job.id, 'recovered');
      return true;
    }
    return false;
  }

  private async trackSettledFullUpdateJob(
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

  private async failSettledFullUpdateTask(
    task: AutoUpdateTaskRow,
    now: Date,
    error: string,
    previousJobId?: string,
    claimedPendingFullUpdateAt?: Date | null,
  ): Promise<void> {
    const retryAt = new Date(
      now.getTime() + this.timing.settledFullUpdateRetryMs,
    );
    const effectiveClaimedAt =
      claimedPendingFullUpdateAt ??
      this.taskMetricDate(task, 'pendingFullUpdateAt');
    const pendingCond = effectiveClaimedAt
      ? or(
          isNull(autoUpdateProbeStates.pendingFullUpdateAt),
          eq(autoUpdateProbeStates.pendingFullUpdateAt, effectiveClaimedAt),
        )
      : isNull(autoUpdateProbeStates.pendingFullUpdateAt);
    await this.pg.withTransaction(async (tx) => {
      const [updatedTask] = await tx
        .update(autoUpdateTasks)
        .set({
          status: 'failed',
          runAt: null,
          lastError: error,
          metrics: {
            ...(task.metrics ?? {}),
            jobId: null,
            ...(previousJobId ? { previousJobId } : {}),
            outcome: 'retry_scheduled',
          },
        })
        .where(
          and(
            eq(autoUpdateTasks.id, task.id),
            eq(autoUpdateTasks.status, 'processing'),
          ),
        )
        .returning({ id: autoUpdateTasks.id });
      if (!updatedTask) {
        return;
      }
      await tx
        .update(autoUpdateProbeStates)
        .set({
          pendingFullUpdateAt: retryAt,
          schedulerVersion: SCHEDULER_VERSION,
        })
        .where(
          and(
            eq(autoUpdateProbeStates.friendCode, task.friendCode),
            pendingCond,
          ),
        );
    });
  }

  private taskMetricDate(task: AutoUpdateTaskRow, key: string): Date | null {
    const raw = this.taskMetricString(task, key);
    if (!raw) {
      return null;
    }
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  private taskMetricString(
    task: AutoUpdateTaskRow,
    key: string,
  ): string | null {
    const value = task.metrics?.[key];
    return typeof value === 'string' ? value : null;
  }

  private async processRivalProbe(
    state: AutoUpdateProbeStateRow,
  ): Promise<AutoUpdateProbeResult> {
    const taskId = randomUUID();
    const startedAt = Date.now();
    await this.createRivalTask(taskId, state);

    try {
      const [owner] = await this.pg.db
        .select({
          id: users.id,
          cabinetUserId: users.cabinetUserId,
          autoUpdate: users.autoUpdate,
        })
        .from(users)
        .where(eq(users.friendCode, state.friendCode))
        .limit(1);
      if (
        !owner?.id ||
        owner.autoUpdate !== true ||
        owner.cabinetUserId !== state.cabinetUserId
      ) {
        await this.cancelIneligibleRivalProbe(state, taskId);
        return {
          friendCode: state.friendCode,
          cabinetUserId: state.cabinetUserId,
          action: 'skipped',
          message: 'user missing or no longer eligible for auto-update',
        };
      }
      const ownerUserId = owner.id;

      const {
        hash,
        music,
        unchanged,
        musicCount: remoteMusicCount,
      } = await this.sdgb.getRivalHash(
        { cabinetUserId: state.cabinetUserId },
        {
          tag: `auto-rival:${state.friendCode}`,
          timeoutMs: this.timing.rivalTimeoutMs,
          prevHash: state.lastRivalHash ?? undefined,
        },
      );
      const now = new Date();
      const durationMs = Date.now() - startedAt;
      const hashChanged = !unchanged && hash !== state.lastRivalHash;
      const musicCount = remoteMusicCount ?? music.length;
      const detailCount = countRivalDetails(music);

      if (hashChanged) {
        return await this.completeChangedRivalProbe({
          state,
          taskId,
          ownerUserId,
          now,
          durationMs,
          musicCount,
          detailCount,
          hash,
          music,
        });
      }

      return await this.completeUnchangedRivalProbe({
        state,
        taskId,
        now,
        durationMs,
        musicCount,
        detailCount,
      });
    } catch (err) {
      return await this.failRivalProbe(state, taskId, startedAt, err);
    }
  }

  private async createRivalTask(
    taskId: string,
    state: AutoUpdateProbeStateRow,
  ): Promise<void> {
    await this.pg.db.insert(autoUpdateTasks).values({
      id: taskId,
      type: 'rival_score_probe',
      friendCode: state.friendCode,
      cabinetUserId: state.cabinetUserId,
      status: 'processing',
      priority: this.timing.priorityForTier(state.tier),
      runAt: new Date(),
      attempts: 1,
      lastError: null,
      metrics: null,
    });
  }

  private async cancelIneligibleRivalProbe(
    state: AutoUpdateProbeStateRow,
    taskId: string,
  ): Promise<void> {
    await this.pg.db
      .update(autoUpdateTasks)
      .set({
        status: 'canceled',
        runAt: null,
        lastError: 'auto_update ineligible before rival probe',
      })
      .where(eq(autoUpdateTasks.id, taskId));
    await this.pg.db
      .update(autoUpdateProbeStates)
      .set({ enabled: false, schedulerVersion: SCHEDULER_VERSION })
      .where(eq(autoUpdateProbeStates.friendCode, state.friendCode));
  }

  private async completeChangedRivalProbe(input: {
    state: AutoUpdateProbeStateRow;
    taskId: string;
    ownerUserId: string;
    now: Date;
    durationMs: number;
    musicCount: number;
    detailCount: number;
    hash: string;
    music: RivalMusic;
  }): Promise<AutoUpdateProbeResult> {
    const {
      state,
      taskId,
      ownerUserId,
      now,
      durationMs,
      musicCount,
      detailCount,
      hash,
      music,
    } = input;
    const sync = await this.syncService.createFromRivalMusic(
      {
        friendCode: state.friendCode,
        sourceId: taskId,
        music,
        ownerUserId,
      },
      { ownerUserId },
    );
    if (!sync) {
      throw new Error('rival music returned no mappable scores');
    }
    const hasUnresolvedCharts = Boolean(
      (sync as { hasUnresolvedCharts?: boolean }).hasUnresolvedCharts,
    );
    const isNewObservedActivity =
      sync.changedChartCount > 0 || hash !== state.lastObservedRivalHash;
    if (sync.changedChartCount > 0) {
      this.enqueueRivalAutoExport(state.friendCode);
    }
    const probePatch: Partial<NewAutoUpdateProbeStateRow> = {
      tier: 'hot',
      ...(hasUnresolvedCharts ? {} : { lastRivalHash: hash }),
      lastObservedRivalHash: hash,
      lastRivalProbeAt: now,
      ...(isNewObservedActivity
        ? {
            lastScoreChangedAt: now,
            lastAutoUpdateActivityAt: now,
            pendingFullUpdateAt: new Date(
              now.getTime() + this.timing.settledFullUpdateDelayMs,
            ),
          }
        : {}),
      nextRivalProbeAt: this.timing.nextProbeAt('hot', now, state),
      rivalErrorCount: 0,
      backoffUntil: null,
      schedulerVersion: SCHEDULER_VERSION,
    };
    await this.pg.withTransaction(async (tx) => {
      await tx
        .update(autoUpdateProbeStates)
        .set(probePatch)
        .where(
          and(
            eq(autoUpdateProbeStates.friendCode, state.friendCode),
            eq(autoUpdateProbeStates.enabled, true),
          ),
        );
      await this.completeTask(
        taskId,
        {
          durationMs,
          hashChanged: true,
          musicCount,
          detailCount,
          scoreCount: Array.isArray(sync.scores) ? sync.scores.length : null,
        },
        tx,
      );
    });
    this.metrics?.recordJobTerminal({
      kind: 'auto_update',
      type: 'rival_probe',
      status: 'completed',
      durationSeconds: durationMs / 1000,
    });
    this.dau?.recordActiveUser('auto_update', state.friendCode, now);
    return {
      friendCode: state.friendCode,
      cabinetUserId: state.cabinetUserId,
      action: 'triggered',
      message: `hash changed, merged ${Array.isArray(sync.scores) ? sync.scores.length : '?'} scores`,
    };
  }

  private enqueueRivalAutoExport(friendCode: string): void {
    this.proberExports
      .ensureAutoExportWake(friendCode)
      .catch((err) =>
        this.logger.warn(
          `failed to enqueue rival auto-export fc=${friendCode}: ${
            err instanceof Error ? err.message : err
          }`,
        ),
      );
  }

  private async completeUnchangedRivalProbe(input: {
    state: AutoUpdateProbeStateRow;
    taskId: string;
    now: Date;
    durationMs: number;
    musicCount: number;
    detailCount: number;
  }): Promise<AutoUpdateProbeResult> {
    const { state, taskId, now, durationMs, musicCount, detailCount } = input;
    const nextTier = this.timing.decayTier(state, now);
    await this.pg.db
      .update(autoUpdateProbeStates)
      .set({
        tier: nextTier,
        lastRivalProbeAt: now,
        nextRivalProbeAt: this.timing.nextProbeAt(nextTier, now, state),
        rivalErrorCount: 0,
        backoffUntil: null,
        schedulerVersion: SCHEDULER_VERSION,
      })
      .where(eq(autoUpdateProbeStates.friendCode, state.friendCode));

    await this.completeTask(taskId, {
      durationMs,
      hashChanged: false,
      musicCount,
      detailCount,
    });
    this.metrics?.recordJobTerminal({
      kind: 'auto_update',
      type: 'rival_probe',
      status: 'completed',
      durationSeconds: durationMs / 1000,
    });
    return {
      friendCode: state.friendCode,
      cabinetUserId: state.cabinetUserId,
      action: 'skipped',
      message: 'hash unchanged',
    };
  }

  private async failRivalProbe(
    state: AutoUpdateProbeStateRow,
    taskId: string,
    startedAt: number,
    err: unknown,
  ): Promise<AutoUpdateProbeResult> {
    const now = new Date();
    const msg = err instanceof Error ? err.message : String(err);
    const failureCount = (state.rivalErrorCount ?? 0) + 1;
    const backoffUntil = new Date(
      now.getTime() + this.timing.rivalBackoffDelayMs(failureCount),
    );
    await Promise.all([
      this.pg.db
        .update(autoUpdateProbeStates)
        .set({
          rivalErrorCount: failureCount,
          backoffUntil,
          nextRivalProbeAt: backoffUntil,
          lastRivalProbeAt: now,
          schedulerVersion: SCHEDULER_VERSION,
        })
        .where(eq(autoUpdateProbeStates.friendCode, state.friendCode)),
      this.pg.db
        .update(autoUpdateTasks)
        .set({
          status: 'failed',
          lastError: msg,
          updatedAt: now,
          metrics: { durationMs: Date.now() - startedAt },
        })
        .where(eq(autoUpdateTasks.id, taskId)),
    ]);
    this.metrics?.recordJobTerminal({
      kind: 'auto_update',
      type: 'rival_probe',
      status: 'failed',
      errorClass: 'rival_probe_failed',
      durationSeconds: Math.max(0, (Date.now() - startedAt) / 1000),
    });
    this.logger.warn(
      `rival-first auto-update failed fc=${state.friendCode}: ${msg}`,
    );
    return {
      friendCode: state.friendCode,
      cabinetUserId: state.cabinetUserId,
      action: 'failed',
      message: msg,
    };
  }

  private async completeTask(
    taskId: string,
    metrics: Record<string, unknown>,
    executor: PgExecutor = this.pg.db,
  ): Promise<void> {
    await executor
      .update(autoUpdateTasks)
      .set({
        status: 'completed',
        metrics,
        lastError: null,
        updatedAt: new Date(),
      })
      .where(eq(autoUpdateTasks.id, taskId));
  }

  private async processMapProbe(state: AutoUpdateProbeStateRow): Promise<{
    friendCode: string;
    cabinetUserId: number;
    action: 'triggered' | 'skipped' | 'failed';
    message?: string;
  }> {
    const taskId = randomUUID();
    const startedAt = Date.now();
    await this.pg.db.insert(autoUpdateTasks).values({
      id: taskId,
      type: 'map_auxiliary_probe',
      friendCode: state.friendCode,
      cabinetUserId: state.cabinetUserId,
      status: 'processing',
      priority: this.timing.priorityForTier(state.tier),
      runAt: new Date(),
      attempts: 1,
      lastError: null,
      metrics: null,
    });

    try {
      const {
        maps,
        unchanged,
        fingerprint: remoteFingerprint,
        distanceSum,
        mapCount,
      } = await this.sdgb.getUserMap(
        { cabinetUserId: state.cabinetUserId },
        {
          tag: `auto-map:${state.friendCode}`,
          timeoutMs: this.timing.mapTimeoutMs,
          prevFingerprint: state.mapFingerprint ?? undefined,
        },
      );
      const now = new Date();
      const resolvedFingerprint = remoteFingerprint || state.mapFingerprint;
      const fingerprint =
        unchanged && resolvedFingerprint
          ? {
              mapFingerprint: resolvedFingerprint,
              mapDistanceSum: distanceSum ?? state.mapDistanceSum ?? 0,
              rowCount: mapCount ?? maps.length,
            }
          : this.timing.mapFingerprint(maps);
      const changed =
        !unchanged &&
        state.mapFingerprint !== null &&
        state.mapFingerprint !== undefined &&
        state.mapFingerprint !== fingerprint.mapFingerprint;
      const nextTier: AutoUpdateTier = changed
        ? 'hot'
        : this.timing.decayTier(state, now);
      const set: Partial<NewAutoUpdateProbeStateRow> = {
        tier: nextTier,
        mapFingerprint: fingerprint.mapFingerprint,
        mapDistanceSum: fingerprint.mapDistanceSum,
        lastMapProbeAt: now,
        nextMapProbeAt: this.timing.nextMapProbeAt(nextTier, now, state),
        mapErrorCount: 0,
        backoffUntil: null,
        schedulerVersion: SCHEDULER_VERSION,
      };

      if (changed) {
        set.lastMapDeltaAt = now;
        if (this.timing.shouldProbeRivalNow(state, now)) {
          set.nextRivalProbeAt = now;
        }
      }

      await this.pg.db
        .update(autoUpdateProbeStates)
        .set(set)
        .where(eq(autoUpdateProbeStates.friendCode, state.friendCode));

      const durationMs = Date.now() - startedAt;
      await this.completeTask(taskId, {
        durationMs,
        changed,
        rowCount: fingerprint.rowCount,
        mapDistanceSum: fingerprint.mapDistanceSum,
      });

      this.metrics?.recordJobTerminal({
        kind: 'auto_update',
        type: 'map_probe',
        status: 'completed',
        durationSeconds: Math.max(0, durationMs / 1000),
      });
      if (changed) {
        await this.activity.recordActivitySignal({
          friendCode: state.friendCode,
          at: now,
        });
        this.dau?.recordActiveUser('auto_update', state.friendCode, now);
      }

      return {
        friendCode: state.friendCode,
        cabinetUserId: state.cabinetUserId,
        action: 'skipped',
        message: changed ? 'map changed' : 'map unchanged',
      };
    } catch (err) {
      return await this.failMapProbe(state, taskId, startedAt, err);
    }
  }

  private async failMapProbe(
    state: AutoUpdateProbeStateRow,
    taskId: string,
    startedAt: number,
    err: unknown,
  ): Promise<AutoUpdateProbeResult> {
    const now = new Date();
    const msg = err instanceof Error ? err.message : String(err);
    const failureCount = (state.mapErrorCount ?? 0) + 1;
    const backoffUntil = new Date(
      now.getTime() + this.timing.mapBackoffDelayMs(failureCount),
    );
    await Promise.all([
      this.pg.db
        .update(autoUpdateProbeStates)
        .set({
          mapErrorCount: failureCount,
          nextMapProbeAt: backoffUntil,
          schedulerVersion: SCHEDULER_VERSION,
        })
        .where(eq(autoUpdateProbeStates.friendCode, state.friendCode)),
      this.pg.db
        .update(autoUpdateTasks)
        .set({
          status: 'failed',
          lastError: msg,
          updatedAt: now,
          metrics: { durationMs: Date.now() - startedAt },
        })
        .where(eq(autoUpdateTasks.id, taskId)),
    ]);
    this.metrics?.recordJobTerminal({
      kind: 'auto_update',
      type: 'map_probe',
      status: 'failed',
      errorClass: 'map_probe_failed',
      durationSeconds: Math.max(0, (Date.now() - startedAt) / 1000),
    });
    return {
      friendCode: state.friendCode,
      cabinetUserId: state.cabinetUserId,
      action: 'failed',
      message: msg,
    };
  }
}
