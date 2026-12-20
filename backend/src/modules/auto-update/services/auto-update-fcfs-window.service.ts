/* eslint-disable max-lines */
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { and, asc, eq, isNull, lte, or, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';

import { PgService } from '../../../common/pg/pg.service';
import {
  autoUpdateFcfsStaged,
  autoUpdateProbeStates,
  autoUpdateRuns,
  autoUpdateTasks,
  users,
  type AutoUpdateProbeStateRow,
  type AutoUpdateTaskRow,
  type NewAutoUpdateProbeStateRow,
} from '../../../common/pg/schema';
import { RedisLeaseService } from '../../../common/redis/redis-lease.service';
import { RedisService } from '../../../common/redis/redis.service';
import { BotStatusService } from '../../bots/services/bot-status.service';
import { DxnetAutoUpdateIneligibleException } from '../../job/dxnet-job.exceptions';
import type { JobResponse } from '../../job/job.types';
import { JobService } from '../../job/services/job.service';
import { ObservabilityIngestService } from '../../observability/services/observability-ingest.service';
import { ScoreChangeHistoryService } from '../../sync/services/score-change-history.service';
import { AutoUpdateSchedulerTimingService } from './auto-update-scheduler-timing.service';

const HALF_HOUR_MS = 30 * 60_000;
const WINDOW_RUN_PREFIX = 'fcfs-score-window';
const DRAIN_LEASE_NAME = 'auto-update-fcfs-drain';
const DRAIN_BUCKET_KEY = 'dxnet:auto-fcfs:leaky-bucket';
const FAST_DRAIN_BUCKET_KEY = 'dxnet:auto-fast-fcfs:leaky-bucket';
const STAGE_CHUNK_SIZE = 500;
const FCFS_TASK_TYPE = 'fcfs_enrichment' as const;
const FCFS_JOB_SOURCE = 'auto_update_fcfs_score_window';
const FAST_FCFS_JOB_SOURCE = 'auto_update_fast_fcfs';
const FAST_FCFS_MAX_RETRIES = 1;

export type FastFcfsBackpressureLevel = 'L0' | 'L1' | 'L2';
export type FcfsScoreWindow = { start: Date; end: Date; key: string };
export type FcfsWindowSummary = {
  windowKey: string;
  changedUsers: number;
};
export type FcfsDrainSummary = {
  healthyBots: number;
  ratePerMinute: number;
  reconciled: number;
  due: number;
  dispatched: number;
  deferred: number;
  rateLimited: number;
  failed: number;
  backpressureLevel?: FastFcfsBackpressureLevel;
  activeBgJobs?: number;
};

type FcfsDispatchResult = 'dispatched' | 'deferred' | 'rate_limited' | 'failed';
type ObservabilityAttrs = Record<
  string,
  string | number | boolean | Array<string | number | boolean | null> | null
>;

export function latestClosedFcfsWindow(now: Date): FcfsScoreWindow {
  const endMs = Math.floor(now.getTime() / HALF_HOUR_MS) * HALF_HOUR_MS;
  const end = new Date(endMs);
  return {
    start: new Date(endMs - HALF_HOUR_MS),
    end,
    key: end.toISOString().slice(0, 16),
  };
}

function sqlTextArray(values: string[]) {
  if (values.length === 0) {
    return sql`'{}'::text[]`;
  }
  return sql`ARRAY[${sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  )}]::text[]`;
}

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
    private readonly scoreChanges: ScoreChangeHistoryService,
    private readonly botStatus: BotStatusService,
    private readonly observability: ObservabilityIngestService,
    private readonly timing: AutoUpdateSchedulerTimingService,
    private readonly leases: RedisLeaseService,
    private readonly redis: RedisService,
  ) {}

  onModuleInit(): void {
    this.drainTimer = setInterval(() => {
      void this.runScheduledDrain();
    }, this.timing.fcfsDrainIntervalMs);
    this.drainTimer.unref?.();
    this.logger.log(
      `Targeted FC/FS drain started (interval=${this.timing.fcfsDrainIntervalMs}ms, baseRate=${this.timing.fcfsRatePerMinute}/min, burst=${this.timing.fcfsBurst})`,
    );
  }

  onModuleDestroy(): void {
    if (this.drainTimer) {
      clearInterval(this.drainTimer);
      this.drainTimer = null;
    }
  }

  async run(now: Date, signal?: AbortSignal): Promise<FcfsWindowSummary> {
    const window = latestClosedFcfsWindow(now);
    if (!this.timing.fcfsEnabled || this.timing.fastFcfsEnabled) {
      return {
        windowKey: window.key,
        changedUsers: 0,
      };
    }
    const changedUsers = await this.stageWindowLeased(window, now, signal);
    if (changedUsers > 0) {
      this.recordStructuredEvent('auto_update_fcfs_window_staged', now, {
        windowKey: window.key,
        changedUsers,
      });
    }
    return { windowKey: window.key, changedUsers };
  }

  async runDrainOnce(
    now = new Date(),
    outerSignal?: AbortSignal,
  ): Promise<FcfsDrainSummary | null> {
    if (!this.timing.fastFcfsEnabled && !this.timing.fcfsEnabled) {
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
      ({ signal }) => this.runDrain(now, outerSignal, signal),
    );
    return result.acquired ? result.value : null;
  }

  private async runScheduledDrain(): Promise<void> {
    if (
      this.drainRunning ||
      (!this.timing.fastFcfsEnabled && !this.timing.fcfsEnabled)
    ) {
      return;
    }
    this.drainRunning = true;
    try {
      const summary = await this.runDrainOnce();
      if (summary && (summary.dispatched > 0 || summary.failed > 0)) {
        this.logger.log(
          `targeted FC/FS drain: bots=${summary.healthyBots}, rate=${summary.ratePerMinute}/min, bp=${summary.backpressureLevel ?? '-'}, bgJobs=${summary.activeBgJobs ?? '-'}, due=${summary.due}, dispatched=${summary.dispatched}, deferred=${summary.deferred}, rateLimited=${summary.rateLimited}, failed=${summary.failed}, reconciled=${summary.reconciled}`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `targeted FC/FS drain failed: ${this.errorMessage(error)}`,
      );
    } finally {
      this.drainRunning = false;
    }
  }

  private async runDrain(
    now: Date,
    outerSignal?: AbortSignal,
    leaseSignal?: AbortSignal,
  ): Promise<FcfsDrainSummary> {
    if (this.timing.fastFcfsEnabled) {
      return this.runFastDrain(now, outerSignal, leaseSignal);
    }
    this.assertActive(outerSignal, leaseSignal);
    const reconciled = await this.reconcileProcessingTasks(now, leaseSignal);
    this.assertActive(outerSignal, leaseSignal);
    const healthyBots = (await this.botStatus.getHealthyBots(null)).length;
    const ratePerMinute = this.timing.fcfsRateForHealthyBots(healthyBots);
    if (ratePerMinute <= 0) {
      return this.finishDrain(now, {
        healthyBots,
        ratePerMinute,
        reconciled,
        due: 0,
        dispatched: 0,
        deferred: 0,
        rateLimited: 0,
        failed: 0,
      });
    }
    const states = await this.pg.db
      .select()
      .from(autoUpdateProbeStates)
      .where(
        and(
          eq(autoUpdateProbeStates.enabled, true),
          sql`cardinality(${autoUpdateProbeStates.pendingFcfsMusicIds}) > 0`,
          or(
            isNull(autoUpdateProbeStates.nextFcfsUpdateAt),
            lte(autoUpdateProbeStates.nextFcfsUpdateAt, now),
          ),
          or(
            isNull(autoUpdateProbeStates.backoffUntil),
            lte(autoUpdateProbeStates.backoffUntil, now),
          ),
        ),
      )
      .orderBy(
        sql`${autoUpdateProbeStates.nextFcfsUpdateAt} ASC NULLS FIRST`,
        sql`${autoUpdateProbeStates.pendingFcfsRequestedAt} ASC NULLS FIRST`,
      )
      .limit(this.timing.fcfsDrainScanLimit);

    const results = await this.dispatchStates(
      states,
      now,
      ratePerMinute,
      healthyBots,
      leaseSignal,
    );
    return this.finishDrain(now, {
      healthyBots,
      ratePerMinute,
      reconciled,
      due: states.length,
      dispatched: results.filter((result) => result === 'dispatched').length,
      deferred: results.filter((result) => result === 'deferred').length,
      rateLimited: results.filter((result) => result === 'rate_limited').length,
      failed: results.filter((result) => result === 'failed').length,
    });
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
    const backpressureLevel = this.resolveBackpressureLevel(
      healthyBots,
      activeBgJobs,
    );
    const ratePerMinute =
      backpressureLevel === 'L2'
        ? 0
        : this.timing.fastFcfsRateForHealthyBots(healthyBots);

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
    return this.finishFastDrain(now, {
      healthyBots,
      ratePerMinute,
      reconciled,
      due: states.length,
      dispatched: results.filter((result) => result === 'dispatched').length,
      deferred: results.filter((result) => result === 'deferred').length,
      rateLimited: results.filter((result) => result === 'rate_limited').length,
      failed: results.filter((result) => result === 'failed').length,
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
    if (activeBgJobs >= this.timing.fastFcfsL1BgJobsPerBot * healthyBots) {
      return 'L1';
    }
    return 'L0';
  }

  private async countActiveBackgroundJobs(): Promise<number> {
    const [row] = await this.pg.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count
       FROM jobs
       WHERE status IN ('queued', 'processing')
         AND routing->>'lane' = 'background'`,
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
          SELECT DISTINCT x
          FROM unnest(
            pending_settled_diffs || ARRAY(
              SELECT y
              FROM unnest(pending_fast_fcfs_diffs) AS y
              WHERE NOT (y = ANY(pending_fast_ap_diffs))
            )
          ) AS x
          ORDER BY x
        )::smallint[],
        pending_full_update_at = COALESCE(pending_full_update_at, ${settledAt}),
        pending_fast_fcfs_diffs = pending_fast_ap_diffs,
        next_fast_fcfs_at = CASE
          WHEN cardinality(pending_fast_ap_diffs) > 0 THEN next_fast_fcfs_at
          ELSE NULL
        END,
        updated_at = ${now}
      WHERE enabled = true
        AND cardinality(pending_fast_fcfs_diffs) > 0
        AND (next_fast_fcfs_at IS NULL OR next_fast_fcfs_at <= ${now})
        AND (backoff_until IS NULL OR backoff_until <= ${now})
        AND EXISTS (
          SELECT 1
          FROM unnest(pending_fast_fcfs_diffs) AS y
          WHERE NOT (y = ANY(pending_fast_ap_diffs))
        )
    `);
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
      .where(
        and(
          eq(autoUpdateProbeStates.enabled, true),
          pendingCond,
          or(
            isNull(autoUpdateProbeStates.nextFastFcfsAt),
            lte(autoUpdateProbeStates.nextFastFcfsAt, now),
          ),
          or(
            isNull(autoUpdateProbeStates.backoffUntil),
            lte(autoUpdateProbeStates.backoffUntil, now),
          ),
        ),
      )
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
            eq(autoUpdateProbeStates.enabled, true),
            or(
              isNull(autoUpdateProbeStates.nextFastFcfsAt),
              lte(autoUpdateProbeStates.nextFastFcfsAt, now),
            ),
            or(
              isNull(autoUpdateProbeStates.backoffUntil),
              lte(autoUpdateProbeStates.backoffUntil, now),
            ),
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
      backpressureLevel: summary.backpressureLevel ?? null,
      activeBgJobs: summary.activeBgJobs ?? null,
    });
    return summary;
  }

  private async stageWindowLeased(
    window: FcfsScoreWindow,
    now: Date,
    outerSignal?: AbortSignal,
  ): Promise<number> {
    const result = await this.leases.run(
      {
        name: `${WINDOW_RUN_PREFIX}-trigger:${window.key}`,
        ttlMs: this.timing.leaseTtlMs,
        renewEveryMs: this.timing.leaseRenewEveryMs,
        hardTimeoutMs: this.timing.sweepHardTimeoutMs,
        abortGraceMs: this.timing.sweepAbortGraceMs,
      },
      ({ signal }) => this.stageWindow(window, now, outerSignal, signal),
    );
    return result.acquired ? result.value : 0;
  }

  private async stageWindow(
    window: FcfsScoreWindow,
    now: Date,
    outerSignal?: AbortSignal,
    leaseSignal?: AbortSignal,
  ): Promise<number> {
    this.assertActive(outerSignal, leaseSignal);
    const bucketKey = `${WINDOW_RUN_PREFIX}:${window.key}`;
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

    const changed = await this.scoreChanges.changedScoreChartsByFriendBetween(
      window.start,
      window.end,
    );
    let newlyStagedCount = 0;
    for (let offset = 0; offset < changed.length; offset += STAGE_CHUNK_SIZE) {
      this.assertActive(outerSignal, leaseSignal);
      const chunk = changed.slice(offset, offset + STAGE_CHUNK_SIZE);
      if (chunk.length === 0) {
        continue;
      }
      const chunkByFriend = new Map<string, string[]>();
      for (const entry of chunk) {
        const existingIds = chunkByFriend.get(entry.friendCode);
        if (existingIds) {
          existingIds.push(...entry.musicIds);
        } else {
          chunkByFriend.set(entry.friendCode, [...entry.musicIds]);
        }
      }
      const uniqueFriendCodes = [...chunkByFriend.keys()].sort();
      newlyStagedCount += await this.stageChunkTransaction(
        bucketKey,
        window,
        now,
        uniqueFriendCodes,
        chunkByFriend,
      );
    }

    await this.pg.db
      .update(autoUpdateRuns)
      .set({
        status: 'completed',
        totalUsers: changed.length,
        triggered: newlyStagedCount,
        skippedNoChange: 0,
        failed: 0,
      })
      .where(eq(autoUpdateRuns.bucketKey, bucketKey));

    return newlyStagedCount;
  }

  private async stageChunkTransaction(
    bucketKey: string,
    window: FcfsScoreWindow,
    now: Date,
    uniqueFriendCodes: string[],
    chunkByFriend: Map<string, string[]>,
  ): Promise<number> {
    return this.pg.withTransaction(async (tx) => {
      const lockedUsersRaw = await tx.execute(sql`
        SELECT friend_code
        FROM ${users}
        WHERE friend_code = ANY(${sqlTextArray(uniqueFriendCodes)})
        ORDER BY friend_code ASC
        FOR KEY SHARE
      `);
      const lockedUserRows = Array.isArray(lockedUsersRaw)
        ? lockedUsersRaw
        : ((lockedUsersRaw as { rows?: unknown[] })?.rows ?? []);
      const existingFriendCodes = lockedUserRows
        .map((row) =>
          typeof (row as { friend_code?: unknown })?.friend_code === 'string'
            ? (row as { friend_code: string }).friend_code
            : null,
        )
        .filter((fc): fc is string => fc !== null);
      if (existingFriendCodes.length === 0) {
        return 0;
      }

      const claimedRows = await tx
        .insert(autoUpdateFcfsStaged)
        .values(
          existingFriendCodes.map((friendCode) => ({
            bucketKey,
            friendCode,
            createdAt: now,
          })),
        )
        .onConflictDoNothing()
        .returning({ friendCode: autoUpdateFcfsStaged.friendCode });

      if (claimedRows.length === 0) {
        return 0;
      }

      const payload = claimedRows.map(({ friendCode }) => ({
        friendCode,
        musicIds: [...new Set(chunkByFriend.get(friendCode) ?? [])],
      }));

      await tx.execute(sql`
        WITH batch AS (
          SELECT
            item->>'friendCode' AS friend_code,
            ARRAY(
              SELECT jsonb_array_elements_text(item->'musicIds')
            ) AS added_music_ids
          FROM jsonb_array_elements(${JSON.stringify(payload)}::jsonb) AS item
        )
        UPDATE ${autoUpdateProbeStates} AS s
        SET
          pending_fcfs_music_ids = ARRAY(
            SELECT DISTINCT x
            FROM unnest(s.pending_fcfs_music_ids || batch.added_music_ids) AS x
          ),
          pending_fcfs_window_start = ${window.start},
          pending_fcfs_window_end = ${window.end},
          pending_fcfs_requested_at = ${now},
          pending_fcfs_count = s.pending_fcfs_count + 1,
          updated_at = ${now}
        FROM batch
        WHERE s.friend_code = batch.friend_code
          AND s.enabled = true
      `);

      return claimedRows.length;
    });
  }

  private async dispatchStates(
    states: AutoUpdateProbeStateRow[],
    now: Date,
    ratePerMinute: number,
    healthyBots: number,
    signal?: AbortSignal,
  ): Promise<FcfsDispatchResult[]> {
    const results: FcfsDispatchResult[] = [];
    for (const state of states) {
      signal?.throwIfAborted();
      const result = await this.dispatchState(
        state,
        now,
        ratePerMinute,
        healthyBots,
      );
      results.push(result);
      if (result === 'rate_limited') {
        break;
      }
    }
    return results;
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
    if (this.isFastFcfsTask(task)) {
      await this.failFastTask(task, now, 'stale fast FC/FS dispatch claim');
    } else {
      await this.requeueTask(task, now, 'stale FC/FS dispatch claim');
    }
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
      if (this.isFastFcfsTask(task)) {
        await this.failFastTask(task, now, error, job.id);
      } else {
        await this.requeueTask(task, now, error, job.id);
      }
      return true;
    }
    if (this.metricString(task, 'dxnetJobId') !== job.id) {
      await this.trackJob(task, job.id, 'recovered');
      return true;
    }
    return false;
  }

  private async markTaskCompleted(
    task: AutoUpdateTaskRow,
    jobId: string,
    now: Date,
  ): Promise<void> {
    const fast = this.isFastFcfsTask(task);
    const transitioned = await this.pg.withTransaction(async (tx) => {
      const [updatedTask] = await tx
        .update(autoUpdateTasks)
        .set({
          status: 'completed',
          runAt: null,
          lastError: null,
          metrics: {
            ...(task.metrics ?? {}),
            dxnetJobId: jobId,
            outcome: 'completed',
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
        return false;
      }
      await tx
        .update(autoUpdateProbeStates)
        .set(
          fast
            ? {
                lastFcfsUpdateAt: now,
                fastFcfsErrorCount: 0,
              }
            : {
                lastFcfsUpdateAt: now,
                fcfsErrorCount: 0,
              },
        )
        .where(eq(autoUpdateProbeStates.friendCode, task.friendCode));
      return true;
    });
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
      attrs: fast
        ? {
            taskId: task.id,
            diffCount: this.metricNumberArray(task, 'diffs').length,
          }
        : {
            taskId: task.id,
            cidCount: this.metricStringArray(task, 'musicIds').length,
          },
    });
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

    const transitioned = await this.pg.withTransaction(async (tx) => {
      const [updatedTask] = await tx
        .update(autoUpdateTasks)
        .set({
          status: 'failed',
          runAt: null,
          lastError: error,
          metrics: {
            ...(task.metrics ?? {}),
            dxnetJobId: null,
            ...(previousJobId ? { previousJobId } : {}),
            failureCount,
            outcome: demote ? 'demoted_to_settled' : 'retry_scheduled',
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
        return false;
      }
      await tx
        .update(autoUpdateProbeStates)
        .set(statePatch)
        .where(eq(autoUpdateProbeStates.friendCode, task.friendCode));
      return true;
    });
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

  private async requeueTask(
    task: AutoUpdateTaskRow,
    now: Date,
    error: string,
    previousJobId?: string,
  ): Promise<void> {
    const musicIds = this.metricStringArray(task, 'musicIds');
    const failureCount = (this.metricNumber(task, 'failureCount') ?? 0) + 1;
    const retryAt = new Date(
      now.getTime() + this.timing.fcfsRetryDelayMs(failureCount),
    );
    const statePatch: Partial<NewAutoUpdateProbeStateRow> = {
      nextFcfsUpdateAt: retryAt,
      pendingFcfsRequestedAt: now,
      fcfsErrorCount: failureCount,
      pendingFcfsCount:
        sql`${autoUpdateProbeStates.pendingFcfsCount} + 1` as unknown as number,
    };
    if (musicIds.length) {
      const addedArr = sqlTextArray(musicIds);
      statePatch.pendingFcfsMusicIds =
        sql`ARRAY(SELECT DISTINCT x FROM unnest(${autoUpdateProbeStates.pendingFcfsMusicIds} || ${addedArr}) AS x)` as unknown as string[];
    }

    const transitioned = await this.pg.withTransaction(async (tx) => {
      const [updatedTask] = await tx
        .update(autoUpdateTasks)
        .set({
          status: 'failed',
          runAt: null,
          lastError: error,
          metrics: {
            ...(task.metrics ?? {}),
            dxnetJobId: null,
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
        return false;
      }
      await tx
        .update(autoUpdateProbeStates)
        .set(statePatch)
        .where(eq(autoUpdateProbeStates.friendCode, task.friendCode));
      return true;
    });
    if (transitioned && previousJobId) {
      this.observability.recordJobTimelineEvent({
        ts: now,
        jobId: previousJobId,
        jobKind: 'dxnet',
        jobType: 'update_score',
        eventName: 'auto_update_fcfs_requeued',
        toStatus: 'failed',
        errorClass: 'fcfs_job_failed',
        message: error,
        attrs: {
          taskId: task.id,
          cidCount: musicIds.length,
          failureCount,
          retryAt: retryAt.toISOString(),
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

  private async dispatchState(
    state: AutoUpdateProbeStateRow,
    now: Date,
    ratePerMinute: number,
    healthyBots: number,
  ): Promise<FcfsDispatchResult> {
    const pendingMusicIds = [...new Set(state.pendingFcfsMusicIds ?? [])];
    if (!pendingMusicIds.length) {
      return 'deferred';
    }
    if (await this.jobs.getActiveUpdateScoreByFriendCode(state.friendCode)) {
      return 'deferred';
    }
    const permit = await this.acquireProducerSlot(ratePerMinute);
    if (!permit.allowed) {
      this.recordStructuredEvent('auto_update_fcfs_rate_limited', now, {
        effectiveRatePerMinute: ratePerMinute,
        healthyBots,
        retryAfterMs: permit.retryAfterMs,
      });
      return 'rate_limited';
    }
    const musicIds = pendingMusicIds.slice(
      0,
      this.timing.fcfsMaxMusicIdsPerJob,
    );
    const remainingMusicIds = pendingMusicIds.length - musicIds.length;
    const nextDelayMs = remainingMusicIds
      ? this.timing.fcfsContinuationDelayMs
      : this.timing.fcfsCooldownMs;

    const taskId = randomUUID();
    const taskMetrics = {
      source: 'score_change_window',
      musicIds,
      windowStart: state.pendingFcfsWindowStart?.toISOString() ?? null,
      windowEnd: state.pendingFcfsWindowEnd?.toISOString() ?? null,
      failureCount: state.fcfsErrorCount ?? 0,
      outcome: 'claiming',
    };
    const taskSnapshot: AutoUpdateTaskRow = {
      id: taskId,
      type: FCFS_TASK_TYPE,
      friendCode: state.friendCode,
      cabinetUserId: state.cabinetUserId,
      status: 'processing',
      priority: 0,
      runAt: now,
      attempts: 1,
      lastError: null,
      metrics: taskMetrics,
      createdAt: now,
      updatedAt: now,
    };
    const claimed = await this.claimStateAndInsertTask(
      state,
      taskSnapshot,
      musicIds,
      now,
      nextDelayMs,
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
        musicIds,
        fcfsOnly: true,
        cancelActiveJobs: false,
        context: {
          source: FCFS_JOB_SOURCE,
          autoUpdateFcfs: true,
          fcfsTaskId: taskId,
          windowStart: state.pendingFcfsWindowStart?.toISOString() ?? null,
          windowEnd: state.pendingFcfsWindowEnd?.toISOString() ?? null,
        },
      });
      await this.trackJob(taskSnapshot, created.jobId, 'dispatched').catch(
        (error) =>
          this.logger.warn(
            `failed to track targeted FC/FS job ${created.jobId}: ${this.errorMessage(error)}`,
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
          cidCount: musicIds.length,
          remainingCidCount: remainingMusicIds,
          effectiveRatePerMinute: ratePerMinute,
          healthyBots,
          dueAgeMs: this.ageMs(now, state.nextFcfsUpdateAt),
          pendingAgeMs: this.ageMs(now, state.pendingFcfsRequestedAt),
        },
      });
      return 'dispatched';
    } catch (error) {
      if (error instanceof DxnetAutoUpdateIneligibleException) {
        await this.cancelOptedOutTask(taskSnapshot, state.friendCode);
        return 'deferred';
      }
      const message = this.errorMessage(error);
      await this.requeueTask(taskSnapshot, now, message);
      this.logger.warn(
        `failed to dispatch targeted FC/FS update fc=${state.friendCode}: ${message}`,
      );
      return 'failed';
    }
  }

  private async cancelOptedOutTask(
    task: AutoUpdateTaskRow,
    friendCode: string,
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
            dxnetJobId: null,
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
          pendingFastFcfsDiffs: [],
          pendingFastApDiffs: [],
          nextFastFcfsAt: null,
        })
        .where(eq(autoUpdateProbeStates.friendCode, friendCode));
    });
  }

  private async claimStateAndInsertTask(
    state: AutoUpdateProbeStateRow,
    taskSnapshot: AutoUpdateTaskRow,
    musicIds: string[],
    now: Date,
    nextDelayMs: number,
  ): Promise<boolean> {
    const pulledArr = sqlTextArray(musicIds);
    return this.pg.withTransaction(async (tx) => {
      const [claimedState] = await tx
        .update(autoUpdateProbeStates)
        .set({
          pendingFcfsMusicIds:
            sql`ARRAY(SELECT x FROM unnest(${autoUpdateProbeStates.pendingFcfsMusicIds}) AS x WHERE NOT (x = ANY(${pulledArr})))` as unknown as string[],
          nextFcfsUpdateAt: new Date(now.getTime() + nextDelayMs),
        })
        .where(
          and(
            eq(autoUpdateProbeStates.friendCode, state.friendCode),
            eq(autoUpdateProbeStates.cabinetUserId, state.cabinetUserId),
            eq(autoUpdateProbeStates.enabled, true),
            or(
              isNull(autoUpdateProbeStates.nextFcfsUpdateAt),
              lte(autoUpdateProbeStates.nextFcfsUpdateAt, now),
            ),
            or(
              isNull(autoUpdateProbeStates.backoffUntil),
              lte(autoUpdateProbeStates.backoffUntil, now),
            ),
            sql`${autoUpdateProbeStates.pendingFcfsMusicIds} @> ${pulledArr}`,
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

  private acquireProducerSlot(ratePerMinute: number) {
    return this.redis.tryAcquireLeakyBucket(
      this.redis.key(DRAIN_BUCKET_KEY),
      60_000 / ratePerMinute,
      this.timing.fcfsBurst,
    );
  }

  private async finishDrain(
    now: Date,
    summary: FcfsDrainSummary,
  ): Promise<FcfsDrainSummary> {
    this.recordStructuredEvent('auto_update_fcfs_drain_tick', now, {
      ...summary,
    });
    await this.recordBacklogSnapshotOnce(now, summary);
    return summary;
  }

  private async recordBacklogSnapshotOnce(
    now: Date,
    summary: FcfsDrainSummary,
  ): Promise<void> {
    const minute = now.toISOString().slice(0, 16);
    try {
      const won = await this.redis.setNx(
        this.redis.key(`observability:auto-fcfs:snapshot:${minute}`),
        '1',
        120_000,
      );
      if (!won) {
        return;
      }
      const [snapshot] = await this.pg.query<{
        pending_users: number;
        due_users: number;
        pending_cid_count: number;
        oldest_due_age_ms: number;
        due_age_percentiles_ms: number[] | null;
      }>(
        `WITH base AS (
           SELECT
             cardinality(pending_fcfs_music_ids)::int AS cid_count,
             ((next_fcfs_update_at IS NULL OR next_fcfs_update_at <= $1)
               AND (backoff_until IS NULL OR backoff_until <= $1)) AS is_due,
             EXTRACT(EPOCH FROM ($1::timestamptz - COALESCE(next_fcfs_update_at, pending_fcfs_requested_at))) * 1000 AS due_age_ms
           FROM auto_update_probe_states
           WHERE enabled = true
             AND cardinality(pending_fcfs_music_ids) > 0
         )
         SELECT
           COUNT(*)::int AS pending_users,
           COUNT(*) FILTER (WHERE is_due)::int AS due_users,
           COALESCE(SUM(cid_count), 0)::int AS pending_cid_count,
           COALESCE(MAX(due_age_ms) FILTER (WHERE is_due), 0)::double precision AS oldest_due_age_ms,
           COALESCE(
             PERCENTILE_CONT(ARRAY[0.5, 0.95]) WITHIN GROUP (ORDER BY due_age_ms) FILTER (WHERE is_due),
             ARRAY[]::double precision[]
           ) AS due_age_percentiles_ms
         FROM base`,
        [now],
      );
      const percentiles = Array.isArray(snapshot?.due_age_percentiles_ms)
        ? snapshot.due_age_percentiles_ms.map((v) => Number(v))
        : [];
      this.recordStructuredEvent('auto_update_fcfs_backlog_snapshot', now, {
        pendingUsers: Number(snapshot?.pending_users ?? 0),
        dueUsers: Number(snapshot?.due_users ?? 0),
        pendingCidCount: Number(snapshot?.pending_cid_count ?? 0),
        oldestDueAgeMs: Number(snapshot?.oldest_due_age_ms ?? 0),
        p50DueAgeMs: percentiles[0] ?? 0,
        p95DueAgeMs: percentiles[1] ?? 0,
        healthyBots: summary.healthyBots,
        effectiveRatePerMinute: summary.ratePerMinute,
      });
    } catch (error) {
      this.logger.warn(
        `failed to record targeted FC/FS backlog snapshot: ${this.errorMessage(error)}`,
      );
    }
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
    if (!value) {
      return 0;
    }
    return Math.max(0, now.getTime() - new Date(value).getTime());
  }

  private assertActive(...signals: Array<AbortSignal | undefined>): void {
    for (const signal of signals) {
      signal?.throwIfAborted();
    }
  }

  private metricString(task: AutoUpdateTaskRow, key: string): string | null {
    const value = task.metrics?.[key];
    return typeof value === 'string' ? value : null;
  }

  private metricNumber(task: AutoUpdateTaskRow, key: string): number | null {
    const value = task.metrics?.[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }

  private isFastFcfsTask(task: AutoUpdateTaskRow): boolean {
    return (
      this.metricString(task, 'source') === 'fast_fcfs' ||
      this.metricNumberArray(task, 'diffs').length > 0
    );
  }

  private metricStringArray(task: AutoUpdateTaskRow, key: string): string[] {
    const value = task.metrics?.[key];
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string')
      : [];
  }

  private metricNumberArray(task: AutoUpdateTaskRow, key: string): number[] {
    const value = task.metrics?.[key];
    return Array.isArray(value)
      ? value.filter(
          (item): item is number =>
            typeof item === 'number' && Number.isInteger(item),
        )
      : [];
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
