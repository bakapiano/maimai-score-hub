import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { and, asc, eq, isNull, lte, or, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';

import { PgService } from '../../../common/pg/pg.service';
import {
  autoUpdateProbeStates,
  autoUpdateTasks,
  type AutoUpdateProbeStateRow,
  type AutoUpdateTaskRow,
  type NewAutoUpdateProbeStateRow,
} from '../../../common/pg/schema';
import { RedisLeaseService } from '../../../common/redis/redis-lease.service';
import { RedisService } from '../../../common/redis/redis.service';
import { UpstreamCircuitService } from '../../../common/upstream-circuit';
import { BotStatusService } from '../../bots/services/bot-status.service';
import { DxnetAutoUpdateIneligibleException } from '../../job/dxnet-job.exceptions';
import type { JobResponse } from '../../job/job.types';
import {
  JobService,
  classifyDxnetJobErrorCode,
} from '../../job/services/job.service';
import { ObservabilityIngestService } from '../../observability/services/observability-ingest.service';
import { AutoUpdateSchedulerTimingService } from './auto-update-scheduler-timing.service';

const DRAIN_LEASE_NAME = 'auto-update-fcfs-drain';
const FAST_DRAIN_BUCKET_KEY = 'dxnet:auto-fast-fcfs:leaky-bucket';
const FCFS_TASK_TYPE = 'fcfs_enrichment' as const;
const FAST_FCFS_JOB_SOURCE = 'auto_update_fast_fcfs';
const FAST_FCFS_MAX_RETRIES = 1;
const DEFAULT_DXNET_FRIEND_LIMIT_COOLDOWN_MS = 72 * 60 * 60_000;

export type FastFcfsBackpressureLevel = 'L0' | 'L1' | 'L2';
export type FcfsDrainSummary = {
  healthyBots: number;
  ratePerMinute: number;
  reconciled: number;
  due: number;
  dispatched: number;
  deferred: number;
  rateLimited: number;
  failed: number;
  backpressureLevel: FastFcfsBackpressureLevel;
  activeBgJobs: number;
};

type FcfsDispatchResult = 'dispatched' | 'deferred' | 'rate_limited' | 'failed';
type ObservabilityAttrs = Record<
  string,
  string | number | boolean | Array<string | number | boolean | null> | null
>;

function uniqueSortedInts(values: readonly number[]): number[] {
  return [...new Set(values)]
    .filter((v) => Number.isInteger(v))
    .sort((a, b) => a - b);
}

function sqlSmallintArray(values: readonly number[]) {
  const unique = uniqueSortedInts(values);
  if (unique.length === 0) {
    return sql`'{}'::smallint[]`;
  }
  return sql`ARRAY[${sql.join(
    unique.map((v) => sql`${v}`),
    sql`, `,
  )}]::smallint[]`;
}

function sqlSmallintArrayUnion(column: unknown, values: readonly number[]) {
  const added = sqlSmallintArray(values);
  return sql`ARRAY(SELECT DISTINCT x FROM unnest(${column} || ${added}) AS x ORDER BY x)::smallint[]` as unknown as number[];
}

@Injectable()
export class AutoUpdateFcfsWindowService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(AutoUpdateFcfsWindowService.name);
  private drainTimer: NodeJS.Timeout | null = null;
  private drainRunning = false;

  constructor(
    private readonly pg: PgService,
    private readonly jobs: JobService,
    private readonly botStatus: BotStatusService,
    private readonly observability: ObservabilityIngestService,
    private readonly timing: AutoUpdateSchedulerTimingService,
    private readonly leases: RedisLeaseService,
    private readonly redis: RedisService,
    @Optional() private readonly upstreamCircuit?: UpstreamCircuitService,
  ) {}

  onModuleInit(): void {
    this.drainTimer = setInterval(() => {
      void this.runScheduledDrain();
    }, this.timing.fcfsDrainIntervalMs);
    this.drainTimer.unref?.();
    this.logger.log(
      `Fast FC/FS drain started (enabled=${this.timing.fastFcfsEnabled}, interval=${this.timing.fcfsDrainIntervalMs}ms, ratePerBot=${this.timing.fastFcfsRatePerMinute}/min, maxRate=${this.timing.fastFcfsMaxRatePerMinute}/min, burst=${this.timing.fcfsBurst})`,
    );
  }

  onModuleDestroy(): void {
    if (this.drainTimer) {
      clearInterval(this.drainTimer);
      this.drainTimer = null;
    }
  }

  async runDrainOnce(
    now = new Date(),
    outerSignal?: AbortSignal,
  ): Promise<FcfsDrainSummary | null> {
    if (!this.timing.fastFcfsEnabled) {
      return null;
    }
    const result = await this.leases.run(
      {
        name: DRAIN_LEASE_NAME,
        ttlMs: this.timing.leaseTtlMs,
        renewEveryMs: this.timing.leaseRenewEveryMs,
        hardTimeoutMs: this.timing.sweepHardTimeoutMs,
        abortGraceMs: this.timing.sweepAbortGraceMs,
      },
      ({ signal }) => this.runFastDrain(now, outerSignal, signal),
    );
    return result.acquired ? result.value : null;
  }

  private async runScheduledDrain(): Promise<void> {
    if (this.drainRunning || !this.timing.fastFcfsEnabled) {
      return;
    }
    this.drainRunning = true;
    try {
      const summary = await this.runDrainOnce();
      if (summary && (summary.dispatched > 0 || summary.failed > 0)) {
        this.logger.log(
          `fast FC/FS drain: bots=${summary.healthyBots}, rate=${summary.ratePerMinute}/min, bp=${summary.backpressureLevel}, bgJobs=${summary.activeBgJobs}, due=${summary.due}, dispatched=${summary.dispatched}, deferred=${summary.deferred}, rateLimited=${summary.rateLimited}, failed=${summary.failed}, reconciled=${summary.reconciled}`,
        );
      }
    } catch (error) {
      this.logger.warn(`fast FC/FS drain failed: ${this.errorMessage(error)}`);
    } finally {
      this.drainRunning = false;
    }
  }

  private async runFastDrain(
    now: Date,
    outerSignal?: AbortSignal,
    leaseSignal?: AbortSignal,
  ): Promise<FcfsDrainSummary> {
    this.assertActive(outerSignal, leaseSignal);
    const reconciled = await this.reconcileProcessingTasks(now, leaseSignal);
    this.assertActive(outerSignal, leaseSignal);
    const healthyBots = (await this.botStatus.getHealthyBots(null)).length;
    const activeBgJobs = await this.countActiveBackgroundJobs();
    const dxnetPolicy = await this.upstreamCircuit?.getTrafficPolicy(
      'dxnet',
      now,
    );
    if (
      dxnetPolicy &&
      (!dxnetPolicy.allowBackgroundDispatch || dxnetPolicy.backgroundScale <= 0)
    ) {
      return this.finishFastDrain(now, {
        healthyBots,
        ratePerMinute: 0,
        reconciled,
        due: 0,
        dispatched: 0,
        deferred: 0,
        rateLimited: 0,
        failed: 0,
        backpressureLevel: 'L0',
        activeBgJobs,
      });
    }
    const backpressureLevel = this.resolveBackpressureLevel(
      healthyBots,
      activeBgJobs,
    );
    const rawRatePerMinute =
      backpressureLevel === 'L2'
        ? 0
        : this.timing.fastFcfsRateForHealthyBots(healthyBots);
    const ratePerMinute =
      dxnetPolicy && this.upstreamCircuit
        ? this.upstreamCircuit.scaleLimit(
            rawRatePerMinute,
            dxnetPolicy.backgroundScale,
          )
        : rawRatePerMinute;

    if (backpressureLevel === 'L2' || ratePerMinute <= 0) {
      await this.demotePendingNonApDiffs(now);
      return this.finishFastDrain(now, {
        healthyBots,
        ratePerMinute: 0,
        reconciled,
        due: 0,
        dispatched: 0,
        deferred: 0,
        rateLimited: 0,
        failed: 0,
        backpressureLevel,
        activeBgJobs,
      });
    }

    if (backpressureLevel === 'L1') {
      await this.demotePendingNonApDiffs(now);
    }

    const states = await this.findDueFastStates(now, backpressureLevel);
    const results = await this.dispatchFastStates(
      states,
      now,
      ratePerMinute,
      healthyBots,
      backpressureLevel,
      leaseSignal,
    );
    const count = (kind: FcfsDispatchResult) =>
      results.filter((r) => r === kind).length;
    return this.finishFastDrain(now, {
      healthyBots,
      ratePerMinute,
      reconciled,
      due: states.length,
      dispatched: count('dispatched'),
      deferred: count('deferred'),
      rateLimited: count('rate_limited'),
      failed: count('failed'),
      backpressureLevel,
      activeBgJobs,
    });
  }

  private resolveBackpressureLevel(
    healthyBots: number,
    activeBgJobs: number,
  ): FastFcfsBackpressureLevel {
    if (
      healthyBots <= 0 ||
      activeBgJobs >= this.timing.fastFcfsL2BgJobsPerBot * healthyBots
    ) {
      return 'L2';
    }
    return activeBgJobs >= this.timing.fastFcfsL1BgJobsPerBot * healthyBots
      ? 'L1'
      : 'L0';
  }

  private async countActiveBackgroundJobs(): Promise<number> {
    const [row] = await this.pg.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM jobs
       WHERE status IN ('queued', 'processing') AND routing->>'lane' = 'background'`,
    );
    return Number(row?.count ?? 0);
  }

  private async demotePendingNonApDiffs(now: Date): Promise<void> {
    const settledAt = new Date(
      now.getTime() + this.timing.settledFullUpdateDelayMs,
    );
    await this.pg.db.execute(sql`
      UPDATE ${autoUpdateProbeStates}
      SET
        pending_settled_diffs = ARRAY(
          SELECT DISTINCT x FROM unnest(
            pending_settled_diffs || ARRAY(
              SELECT y FROM unnest(pending_fast_fcfs_diffs) AS y
              WHERE NOT (y = ANY(pending_fast_ap_diffs))
            )
          ) AS x ORDER BY x
        )::smallint[],
        pending_full_update_at = COALESCE(pending_full_update_at, ${settledAt}),
        pending_fast_fcfs_diffs = pending_fast_ap_diffs,
        next_fast_fcfs_at = CASE WHEN cardinality(pending_fast_ap_diffs) > 0 THEN next_fast_fcfs_at ELSE NULL END,
        updated_at = ${now}
      WHERE enabled = true
        AND cardinality(pending_fast_fcfs_diffs) > 0
        AND (next_fast_fcfs_at IS NULL OR next_fast_fcfs_at <= ${now})
        AND (backoff_until IS NULL OR backoff_until <= ${now})
        AND (dxnet_friend_blocked_until IS NULL OR dxnet_friend_blocked_until <= ${now})
        AND EXISTS (SELECT 1 FROM unnest(pending_fast_fcfs_diffs) AS y WHERE NOT (y = ANY(pending_fast_ap_diffs)))
    `);
  }

  private dueFastStatePredicates(now: Date) {
    return [
      eq(autoUpdateProbeStates.enabled, true),
      or(
        isNull(autoUpdateProbeStates.nextFastFcfsAt),
        lte(autoUpdateProbeStates.nextFastFcfsAt, now),
      ),
      or(
        isNull(autoUpdateProbeStates.backoffUntil),
        lte(autoUpdateProbeStates.backoffUntil, now),
      ),
      or(
        isNull(autoUpdateProbeStates.dxnetFriendBlockedUntil),
        lte(autoUpdateProbeStates.dxnetFriendBlockedUntil, now),
      ),
    ];
  }

  private async findDueFastStates(
    now: Date,
    backpressureLevel: FastFcfsBackpressureLevel,
  ): Promise<AutoUpdateProbeStateRow[]> {
    const pendingCond =
      backpressureLevel === 'L1'
        ? sql`cardinality(${autoUpdateProbeStates.pendingFastApDiffs}) > 0`
        : sql`cardinality(${autoUpdateProbeStates.pendingFastFcfsDiffs}) > 0`;
    const orderBy =
      backpressureLevel === 'L1'
        ? [sql`${autoUpdateProbeStates.nextFastFcfsAt} ASC NULLS FIRST`]
        : [
            sql`(cardinality(${autoUpdateProbeStates.pendingFastApDiffs}) > 0) DESC`,
            sql`${autoUpdateProbeStates.nextFastFcfsAt} ASC NULLS FIRST`,
          ];
    return this.pg.db
      .select()
      .from(autoUpdateProbeStates)
      .where(and(...this.dueFastStatePredicates(now), pendingCond))
      .orderBy(...orderBy)
      .limit(this.timing.fcfsDrainScanLimit);
  }

  private async dispatchFastStates(
    states: AutoUpdateProbeStateRow[],
    now: Date,
    ratePerMinute: number,
    healthyBots: number,
    backpressureLevel: FastFcfsBackpressureLevel,
    signal?: AbortSignal,
  ): Promise<FcfsDispatchResult[]> {
    const results: FcfsDispatchResult[] = [];
    for (const state of states) {
      signal?.throwIfAborted();
      const result = await this.dispatchFastState(
        state,
        now,
        ratePerMinute,
        healthyBots,
        backpressureLevel,
      );
      results.push(result);
      if (result === 'rate_limited') {
        break;
      }
    }
    return results;
  }

  private async dispatchFastState(
    state: AutoUpdateProbeStateRow,
    now: Date,
    ratePerMinute: number,
    healthyBots: number,
    backpressureLevel: FastFcfsBackpressureLevel,
  ): Promise<FcfsDispatchResult> {
    const allFastDiffs = uniqueSortedInts(state.pendingFastFcfsDiffs ?? []);
    const allApDiffs = uniqueSortedInts(state.pendingFastApDiffs ?? []);
    const diffs = backpressureLevel === 'L1' ? allApDiffs : allFastDiffs;
    if (!diffs.length) {
      return 'deferred';
    }
    const apDiffs = allApDiffs.filter((diff) => diffs.includes(diff));
    const hasPotentialAp = apDiffs.length > 0;
    const nonApDiffs =
      backpressureLevel === 'L1'
        ? allFastDiffs.filter((diff) => !diffs.includes(diff))
        : [];
    if (await this.jobs.getActiveUpdateScoreByFriendCode(state.friendCode)) {
      return 'deferred';
    }
    const permit = await this.acquireFastProducerSlot(ratePerMinute);
    if (!permit.allowed) {
      this.recordStructuredEvent('auto_update_fcfs_rate_limited', now, {
        effectiveRatePerMinute: ratePerMinute,
        healthyBots,
        retryAfterMs: permit.retryAfterMs,
        backpressureLevel,
      });
      return 'rate_limited';
    }
    const taskId = randomUUID();
    const taskSnapshot: AutoUpdateTaskRow = {
      id: taskId,
      type: FCFS_TASK_TYPE,
      friendCode: state.friendCode,
      cabinetUserId: state.cabinetUserId,
      status: 'processing',
      priority: hasPotentialAp ? 10 : 0,
      runAt: now,
      attempts: 1,
      lastError: null,
      metrics: {
        source: 'fast_fcfs',
        diffs,
        apDiffs,
        hasPotentialAp,
        failureCount: state.fastFcfsErrorCount ?? 0,
        outcome: 'claiming',
      },
      createdAt: now,
      updatedAt: now,
    };
    const claimed = await this.claimFastStateAndInsertTask(
      state,
      taskSnapshot,
      diffs,
      nonApDiffs,
      backpressureLevel,
      now,
    );
    if (!claimed) {
      return 'deferred';
    }
    try {
      const created = await this.jobs.create({
        friendCode: state.friendCode,
        jobType: 'update_score',
        source: 'auto_update',
        expectedCabinetUserId: state.cabinetUserId,
        diffsToScrape: diffs,
        fcfsOnly: true,
        cancelActiveJobs: false,
        context: {
          source: FAST_FCFS_JOB_SOURCE,
          autoUpdateFcfs: true,
          fcfsTaskId: taskId,
          diffs,
          hasPotentialAp,
        },
      });
      await this.trackJob(taskSnapshot, created.jobId, 'dispatched').catch(
        (error) =>
          this.logger.warn(
            `failed to track fast FC/FS job ${created.jobId}: ${this.errorMessage(error)}`,
          ),
      );
      this.observability.recordJobTimelineEvent({
        ts: now,
        jobId: created.jobId,
        jobKind: 'dxnet',
        jobType: 'update_score',
        eventName: 'auto_update_fcfs_dispatched',
        toStatus: 'queued',
        attrs: {
          taskId,
          diffCount: diffs.length,
          hasPotentialAp,
          backpressureLevel,
          effectiveRatePerMinute: ratePerMinute,
          healthyBots,
          dueAgeMs: this.ageMs(now, state.nextFastFcfsAt),
        },
      });
      return 'dispatched';
    } catch (error) {
      if (error instanceof DxnetAutoUpdateIneligibleException) {
        await this.cancelOptedOutTask(taskSnapshot, state.friendCode);
        return 'deferred';
      }
      const message = this.errorMessage(error);
      await this.failFastTask(taskSnapshot, now, message);
      this.logger.warn(
        `failed to dispatch fast FC/FS update fc=${state.friendCode}: ${message}`,
      );
      return 'failed';
    }
  }

  private async claimFastStateAndInsertTask(
    state: AutoUpdateProbeStateRow,
    taskSnapshot: AutoUpdateTaskRow,
    diffs: number[],
    nonApDiffs: number[],
    backpressureLevel: FastFcfsBackpressureLevel,
    now: Date,
  ): Promise<boolean> {
    const pulledArr = sqlSmallintArray(diffs);
    const clearedFastArr = sqlSmallintArray([...diffs, ...nonApDiffs]);
    const remainingFastExpr = sql`ARRAY(SELECT x FROM unnest(${autoUpdateProbeStates.pendingFastFcfsDiffs}) AS x WHERE NOT (x = ANY(${clearedFastArr})) ORDER BY x)::smallint[]`;
    const remainingApExpr = sql`ARRAY(SELECT x FROM unnest(${autoUpdateProbeStates.pendingFastApDiffs}) AS x WHERE NOT (x = ANY(${pulledArr})) ORDER BY x)::smallint[]`;
    const settledAt = new Date(
      now.getTime() + this.timing.settledFullUpdateDelayMs,
    );
    const requiredCol =
      backpressureLevel === 'L1'
        ? autoUpdateProbeStates.pendingFastApDiffs
        : autoUpdateProbeStates.pendingFastFcfsDiffs;
    const statePatch: Partial<NewAutoUpdateProbeStateRow> = {
      pendingFastFcfsDiffs: remainingFastExpr as unknown as number[],
      pendingFastApDiffs: remainingApExpr as unknown as number[],
      nextFastFcfsAt:
        sql`CASE WHEN cardinality(${remainingFastExpr}) > 0 THEN ${now}::timestamptz ELSE NULL END` as unknown as Date | null,
      ...(nonApDiffs.length > 0
        ? {
            pendingSettledDiffs: sqlSmallintArrayUnion(
              autoUpdateProbeStates.pendingSettledDiffs,
              nonApDiffs,
            ),
            pendingFullUpdateAt:
              sql`COALESCE(${autoUpdateProbeStates.pendingFullUpdateAt}, ${settledAt})` as unknown as Date,
          }
        : {}),
    };
    return this.pg.withTransaction(async (tx) => {
      const [claimedState] = await tx
        .update(autoUpdateProbeStates)
        .set(statePatch)
        .where(
          and(
            eq(autoUpdateProbeStates.friendCode, state.friendCode),
            eq(autoUpdateProbeStates.cabinetUserId, state.cabinetUserId),
            ...this.dueFastStatePredicates(now),
            sql`${requiredCol} @> ${pulledArr}`,
          ),
        )
        .returning({ friendCode: autoUpdateProbeStates.friendCode });
      if (!claimedState) {
        return false;
      }
      await tx.insert(autoUpdateTasks).values(taskSnapshot);
      return true;
    });
  }

  private acquireFastProducerSlot(ratePerMinute: number) {
    return this.redis.tryAcquireLeakyBucket(
      this.redis.key(FAST_DRAIN_BUCKET_KEY),
      60_000 / ratePerMinute,
      this.timing.fcfsBurst,
    );
  }

  private finishFastDrain(
    now: Date,
    summary: FcfsDrainSummary,
  ): FcfsDrainSummary {
    this.recordStructuredEvent('auto_update_fcfs_drain_tick', now, {
      ...summary,
    });
    return summary;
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
          eq(autoUpdateTasks.type, FCFS_TASK_TYPE),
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
    const trackedJobId = this.metricString(task, 'dxnetJobId');
    const tracked = trackedJobId
      ? await this.jobs.findById(trackedJobId)
      : null;
    const job = tracked ?? (await this.jobs.findLatestFcfsUpdate(task.id));
    if (job) {
      return this.reconcileTrackedJob(task, job, now);
    }
    const updatedAt = new Date(task.updatedAt ?? task.createdAt ?? now);
    if (now.getTime() - updatedAt.getTime() < this.timing.fcfsClaimTimeoutMs) {
      return false;
    }
    await this.failFastTask(task, now, 'stale fast FC/FS dispatch claim');
    return true;
  }

  private async reconcileTrackedJob(
    task: AutoUpdateTaskRow,
    job: JobResponse,
    now: Date,
  ): Promise<boolean> {
    if (job.status === 'completed') {
      await this.markTaskCompleted(task, job.id, now);
      return true;
    }
    if (job.status === 'failed' || job.status === 'canceled') {
      const error = job.error ?? `tracked job ${job.status}`;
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
        await this.deferMaintenanceTask(task, now, error, job.id);
        return true;
      }
      if (
        job.status === 'failed' &&
        job.errorCode === 'cabinet_friend_limit_reached'
      ) {
        await this.skipFriendLimitBlockedTask(task, now, error, job.id);
        return true;
      }
      await this.failFastTask(task, now, error, job.id);
      return true;
    }
    if (this.metricString(task, 'dxnetJobId') !== job.id) {
      await this.trackJob(task, job.id, 'recovered');
      return true;
    }
    return false;
  }

  private async transitionTaskAndState(
    task: AutoUpdateTaskRow,
    taskPatch: {
      status: 'completed' | 'failed' | 'canceled';
      lastError: string | null;
      metrics: Record<string, unknown>;
    },
    statePatch: Partial<NewAutoUpdateProbeStateRow>,
  ): Promise<boolean> {
    return this.pg.withTransaction(async (tx) => {
      const [updatedTask] = await tx
        .update(autoUpdateTasks)
        .set({ ...taskPatch, runAt: null })
        .where(
          and(
            eq(autoUpdateTasks.id, task.id),
            eq(autoUpdateTasks.status, 'processing'),
          ),
        )
        .returning({ id: autoUpdateTasks.id });
      if (!updatedTask) {
        return false;
      }
      await tx
        .update(autoUpdateProbeStates)
        .set(statePatch)
        .where(eq(autoUpdateProbeStates.friendCode, task.friendCode));
      return true;
    });
  }

  private async markTaskCompleted(
    task: AutoUpdateTaskRow,
    jobId: string,
    now: Date,
  ): Promise<void> {
    const transitioned = await this.transitionTaskAndState(
      task,
      {
        status: 'completed',
        lastError: null,
        metrics: {
          ...(task.metrics ?? {}),
          dxnetJobId: jobId,
          outcome: 'completed',
        },
      },
      {
        lastFcfsUpdateAt: now,
        fastFcfsErrorCount: 0,
        dxnetFriendBlockedUntil: null,
      },
    );
    if (!transitioned) {
      return;
    }
    this.observability.recordJobTimelineEvent({
      ts: now,
      jobId,
      jobKind: 'dxnet',
      jobType: 'update_score',
      eventName: 'auto_update_fcfs_completed',
      toStatus: 'completed',
      durationMs: Math.max(
        0,
        now.getTime() - new Date(task.createdAt ?? now).getTime(),
      ),
      attrs: {
        taskId: task.id,
        diffCount: this.metricNumberArray(task, 'diffs').length,
      },
    });
  }

  private async deferMaintenanceTask(
    task: AutoUpdateTaskRow,
    now: Date,
    error: string,
    previousJobId?: string,
  ): Promise<void> {
    const diffs = this.metricNumberArray(task, 'diffs');
    const apDiffs = this.metricNumberArray(task, 'apDiffs');
    const retryAt = this.upstreamCircuit
      ? this.upstreamCircuit.computeDeferredRunAt('dxnet', now, task.friendCode)
      : new Date(now.getTime() + this.timing.fastFcfsRetryDelayMs);
    await this.transitionTaskAndState(
      task,
      {
        status: 'canceled',
        lastError: error,
        metrics: {
          ...(task.metrics ?? {}),
          dxnetJobId: null,
          ...(previousJobId ? { previousJobId } : {}),
          outcome: 'deferred_upstream_maintenance',
          deferredUntil: retryAt.toISOString(),
        },
      },
      {
        ...(diffs.length > 0
          ? {
              pendingFastFcfsDiffs: sqlSmallintArrayUnion(
                autoUpdateProbeStates.pendingFastFcfsDiffs,
                diffs,
              ),
            }
          : {}),
        ...(apDiffs.length > 0
          ? {
              pendingFastApDiffs: sqlSmallintArrayUnion(
                autoUpdateProbeStates.pendingFastApDiffs,
                apDiffs,
              ),
            }
          : {}),
        nextFastFcfsAt: retryAt,
      },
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
    const transitioned = await this.transitionTaskAndState(
      task,
      {
        status: 'canceled',
        lastError: error,
        metrics: {
          ...(task.metrics ?? {}),
          dxnetJobId: null,
          ...(previousJobId ? { previousJobId } : {}),
          outcome: 'skipped_friend_limit',
          blockedUntil: blockedUntil.toISOString(),
        },
      },
      {
        dxnetFriendBlockedUntil: blockedUntil,
        pendingFastFcfsDiffs: [],
        pendingFastApDiffs: [],
        nextFastFcfsAt: null,
        fastFcfsErrorCount: 0,
        pendingSettledDiffs: [],
        pendingFullUpdateAt: null,
        settledErrorCount: 0,
      },
    );
    if (transitioned) {
      this.logger.warn(
        `fast FC/FS skipped due to target friend limit fc=${task.friendCode} blockedUntil=${blockedUntil.toISOString()}`,
      );
    }
  }

  private async failFastTask(
    task: AutoUpdateTaskRow,
    now: Date,
    error: string,
    previousJobId?: string,
  ): Promise<void> {
    const diffs = this.metricNumberArray(task, 'diffs');
    const apDiffs = this.metricNumberArray(task, 'apDiffs');
    const failureCount = (this.metricNumber(task, 'failureCount') ?? 0) + 1;
    const demote = failureCount > FAST_FCFS_MAX_RETRIES;
    const retryAt = demote
      ? null
      : new Date(now.getTime() + this.timing.fastFcfsRetryDelayMs);
    const settledAt = new Date(
      now.getTime() + this.timing.settledFullUpdateDelayMs,
    );

    const statePatch: Partial<NewAutoUpdateProbeStateRow> = demote
      ? {
          ...(diffs.length > 0
            ? {
                pendingSettledDiffs: sqlSmallintArrayUnion(
                  autoUpdateProbeStates.pendingSettledDiffs,
                  diffs,
                ),
                pendingFullUpdateAt:
                  sql`COALESCE(${autoUpdateProbeStates.pendingFullUpdateAt}, ${settledAt})` as unknown as Date,
              }
            : {}),
          fastFcfsErrorCount: 0,
        }
      : {
          ...(diffs.length > 0
            ? {
                pendingFastFcfsDiffs: sqlSmallintArrayUnion(
                  autoUpdateProbeStates.pendingFastFcfsDiffs,
                  diffs,
                ),
              }
            : {}),
          ...(apDiffs.length > 0
            ? {
                pendingFastApDiffs: sqlSmallintArrayUnion(
                  autoUpdateProbeStates.pendingFastApDiffs,
                  apDiffs,
                ),
              }
            : {}),
          nextFastFcfsAt: retryAt,
          fastFcfsErrorCount: failureCount,
        };

    const transitioned = await this.transitionTaskAndState(
      task,
      {
        status: 'failed',
        lastError: error,
        metrics: {
          ...(task.metrics ?? {}),
          dxnetJobId: null,
          ...(previousJobId ? { previousJobId } : {}),
          failureCount,
          outcome: demote ? 'demoted_to_settled' : 'retry_scheduled',
        },
      },
      statePatch,
    );
    if (transitioned && previousJobId) {
      this.observability.recordJobTimelineEvent({
        ts: now,
        jobId: previousJobId,
        jobKind: 'dxnet',
        jobType: 'update_score',
        eventName: demote
          ? 'auto_update_fcfs_demoted'
          : 'auto_update_fcfs_requeued',
        toStatus: 'failed',
        errorClass: 'fcfs_job_failed',
        message: error,
        attrs: {
          taskId: task.id,
          diffCount: diffs.length,
          failureCount,
          demoted: demote,
          retryAt: retryAt ? retryAt.toISOString() : null,
        },
      });
    }
  }

  private async trackJob(
    task: AutoUpdateTaskRow,
    jobId: string,
    outcome: string,
  ): Promise<void> {
    await this.pg.db
      .update(autoUpdateTasks)
      .set({
        metrics: {
          ...(task.metrics ?? {}),
          dxnetJobId: jobId,
          outcome,
        },
        lastError: null,
      })
      .where(
        and(
          eq(autoUpdateTasks.id, task.id),
          eq(autoUpdateTasks.status, 'processing'),
        ),
      );
  }

  private async cancelOptedOutTask(
    task: AutoUpdateTaskRow,
    friendCode: string,
  ): Promise<void> {
    await this.transitionTaskAndState(
      { ...task, friendCode },
      {
        status: 'canceled',
        lastError: 'auto_update disabled by user',
        metrics: {
          ...(task.metrics ?? {}),
          dxnetJobId: null,
          outcome: 'canceled_opted_out',
        },
      },
      {
        enabled: false,
        pendingFastFcfsDiffs: [],
        pendingFastApDiffs: [],
        nextFastFcfsAt: null,
      },
    );
  }

  private recordStructuredEvent(
    eventName: string,
    at: Date,
    attrs: ObservabilityAttrs,
  ): void {
    this.observability.recordStructuredLogs({
      service: 'backend',
      workerKind: 'backend',
      entries: [
        {
          ts: at.toISOString(),
          level: 'log',
          eventName,
          message: eventName,
          attrs,
        },
      ],
    });
  }

  private ageMs(now: Date, value?: Date | null): number {
    return value ? Math.max(0, now.getTime() - new Date(value).getTime()) : 0;
  }

  private assertActive(...signals: Array<AbortSignal | undefined>): void {
    signals.forEach((signal) => signal?.throwIfAborted());
  }

  private metricString(task: AutoUpdateTaskRow, key: string): string | null {
    const value = task.metrics?.[key];
    return typeof value === 'string' ? value : null;
  }

  private metricNumber(task: AutoUpdateTaskRow, key: string): number | null {
    const value = task.metrics?.[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }

  private metricNumberArray(task: AutoUpdateTaskRow, key: string): number[] {
    const value = task.metrics?.[key];
    return Array.isArray(value)
      ? value.filter(
          (v): v is number => typeof v === 'number' && Number.isInteger(v),
        )
      : [];
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
