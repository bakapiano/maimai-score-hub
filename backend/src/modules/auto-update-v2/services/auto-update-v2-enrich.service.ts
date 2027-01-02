import {
  Inject,
  Injectable,
  Logger,
  Optional,
  forwardRef,
} from '@nestjs/common';
import { and, desc, eq, isNotNull, lte, or, sql } from 'drizzle-orm';

import { PgService } from '../../../common/pg/pg.service';
import {
  autoUpdateV2Events,
  autoUpdateV2States,
  jobs,
  users,
  type AutoUpdateV2StateRow,
} from '../../../common/pg/schema';
import { UpstreamCircuitService } from '../../../common/upstream-circuit';
import { BotFriendshipPoolService } from '../../bots/services/bot-friendship-pool.service';
import { JobService } from '../../job/services/job.service';
import type { AutoUpdateV2Config } from '../auto-update-v2.config';
import { AutoUpdateCohortRouter } from './auto-update-cohort.router';
import type { Au2JobTerminalEvent } from './auto-update-v2-events.bus';
import { AutoUpdateV2MetricsService } from './auto-update-v2-metrics.service';
import {
  onDxnetFailure,
  subtractDiffs,
  unionSortedDiffs,
} from './auto-update-v2-pll.policy';

const ENRICH_BATCH_LIMIT = 12;
const MAX_CONCURRENT_ENRICH = 24;

@Injectable()
export class AutoUpdateV2EnrichService {
  private readonly logger = new Logger(AutoUpdateV2EnrichService.name);
  private readonly config: AutoUpdateV2Config;

  constructor(
    private readonly pg: PgService,
    private readonly router: AutoUpdateCohortRouter,
    @Inject(forwardRef(() => JobService))
    private readonly jobService: JobService,
    private readonly metrics: AutoUpdateV2MetricsService,
    @Optional() private readonly friendshipPool?: BotFriendshipPoolService,
    @Optional() private readonly upstreamCircuit?: UpstreamCircuitService,
  ) {
    this.config = router.config;
  }

  /** Event-driven immediate dispatch right after a rival diff commits dirty_diffs. */
  async tryDispatchNow(friendCode: string, now = new Date()): Promise<boolean> {
    if (!(await this.canDispatchDxnet(now))) {
      return false;
    }
    const [row] = await this.pg.db
      .select()
      .from(autoUpdateV2States)
      .where(
        and(
          eq(autoUpdateV2States.friendCode, friendCode),
          eq(autoUpdateV2States.enabled, true),
          sql`cardinality(${autoUpdateV2States.dirtyDiffs}) > 0`,
          sql`${autoUpdateV2States.activeDxnetJobId} IS NULL`,
          or(
            sql`${autoUpdateV2States.dxnetBackoffUntil} IS NULL`,
            lte(autoUpdateV2States.dxnetBackoffUntil, now),
          ),
        ),
      )
      .limit(1);
    if (!row) {
      return false;
    }
    return this.dispatchOne(row, now);
  }

  /** 5s fallback sweep for retries, backpressure recovery, and missed direct triggers. */
  async sweepDueEnrich(now = new Date()): Promise<number> {
    if (!(await this.canDispatchDxnet(now))) {
      return 0;
    }
    const rows = await this.pg.db
      .select()
      .from(autoUpdateV2States)
      .where(
        and(
          eq(autoUpdateV2States.enabled, true),
          sql`cardinality(${autoUpdateV2States.dirtyDiffs}) > 0`,
          sql`${autoUpdateV2States.activeDxnetJobId} IS NULL`,
          or(
            sql`${autoUpdateV2States.enrichDueAt} IS NULL`,
            lte(autoUpdateV2States.enrichDueAt, now),
          ),
          or(
            sql`${autoUpdateV2States.dxnetBackoffUntil} IS NULL`,
            lte(autoUpdateV2States.dxnetBackoffUntil, now),
          ),
        ),
      )
      .orderBy(
        desc(autoUpdateV2States.enrichPriority),
        autoUpdateV2States.enrichDueAt,
      )
      .limit(ENRICH_BATCH_LIMIT);

    let dispatched = 0;
    for (const row of rows) {
      if (await this.dispatchOne(row, now)) {
        dispatched += 1;
      }
    }
    return dispatched;
  }

  /** 30s orphan lock sweeper: releases active_dxnet_job_id if terminal or >5m old. */
  async sweepOrphanLocks(now = new Date()): Promise<number> {
    const timeoutCutoff = new Date(
      now.getTime() - this.config.orphanLockTimeoutMs,
    );
    const active = await this.pg.db
      .select({
        friendCode: autoUpdateV2States.friendCode,
        activeDxnetJobId: autoUpdateV2States.activeDxnetJobId,
        activeDxnetStartedAt: autoUpdateV2States.activeDxnetStartedAt,
        enrichPriority: autoUpdateV2States.enrichPriority,
        dxnetErrorCount: autoUpdateV2States.dxnetErrorCount,
      })
      .from(autoUpdateV2States)
      .where(isNotNull(autoUpdateV2States.activeDxnetJobId))
      .limit(100);

    let released = 0;
    for (const row of active) {
      const jobId = row.activeDxnetJobId;
      if (!jobId) {
        continue;
      }
      const [job] = await this.pg.db
        .select({
          id: jobs.id,
          status: jobs.status,
          errorCode: jobs.errorCode,
          context: jobs.context,
        })
        .from(jobs)
        .where(eq(jobs.id, jobId))
        .limit(1);

      const timedOut =
        row.activeDxnetStartedAt &&
        row.activeDxnetStartedAt.getTime() < timeoutCutoff.getTime();
      const terminal =
        job &&
        (job.status === 'completed' ||
          job.status === 'failed' ||
          job.status === 'canceled');

      if (!job || terminal || timedOut) {
        const requestedDiffs = Array.isArray(job?.context?.v2RequestedDiffs)
          ? (job.context.v2RequestedDiffs as number[])
          : [];
        if (terminal && job) {
          await this.handleJobTerminal({
            kind: 'v2_enrich',
            jobId: job.id,
            friendCode: row.friendCode,
            status: job.status as 'completed' | 'failed' | 'canceled',
            errorCode: job.errorCode,
            requestedDiffs,
            isFullEnrich: job.context?.v2FullEnrich === true,
            atMs: now.getTime(),
          });
        } else {
          await this.pg.db
            .update(autoUpdateV2States)
            .set({
              activeDxnetJobId: null,
              activeDxnetStartedAt: null,
              updatedAt: now,
            })
            .where(
              and(
                eq(autoUpdateV2States.friendCode, row.friendCode),
                eq(autoUpdateV2States.activeDxnetJobId, jobId),
              ),
            );
        }
        this.metrics.recordEnrich(
          row.enrichPriority >= 10 ? 'fast' : 'cooling',
          'orphan_released',
        );
        released += 1;
      }
    }
    return released;
  }

  /**
   * Handles terminal DXNet job events:
   * - Set-difference removal of ONLY `requestedDiffs` so concurrent new diffs are never lost
   * - Independent exponential backoff on `cabinet_friendship_unconfirmed` (never blocks SDGB)
   * - Resets lingering `bot_friendships.adding` rows back to `absent`
   */
  async handleJobTerminal(event: Au2JobTerminalEvent): Promise<void> {
    if (event.kind !== 'v2_enrich') {
      return;
    }
    const now = new Date(event.atMs || Date.now());
    const [row] = await this.pg.db
      .select()
      .from(autoUpdateV2States)
      .where(eq(autoUpdateV2States.friendCode, event.friendCode))
      .limit(1);
    if (!row) {
      return;
    }
    const priorityLabel = row.enrichPriority >= 10 ? 'fast' : 'cooling';

    if (event.status === 'completed') {
      const requested = Array.isArray(event.requestedDiffs)
        ? event.requestedDiffs
        : row.dirtyDiffs;
      const remaining = subtractDiffs(row.dirtyDiffs, requested);
      const isFull = event.isFullEnrich === true;
      await this.pg.db
        .update(autoUpdateV2States)
        .set({
          dirtyDiffs: remaining,
          enrichPriority: remaining.length > 0 ? row.enrichPriority : 0,
          enrichDueAt: remaining.length > 0 ? now : null,
          activeDxnetJobId:
            row.activeDxnetJobId === event.jobId ? null : row.activeDxnetJobId,
          activeDxnetStartedAt:
            row.activeDxnetJobId === event.jobId
              ? null
              : row.activeDxnetStartedAt,
          dxnetErrorCount: 0,
          dxnetBackoffUntil: null,
          ...(isFull ? { lastFullEnrichAt: now } : {}),
          updatedAt: now,
        })
        .where(eq(autoUpdateV2States.friendCode, event.friendCode));

      this.metrics.recordEnrich(priorityLabel, 'completed');
      await this.logEvent(event.friendCode, row.sessionId, 'dxnet_done', {
        jobId: event.jobId,
        removedDiffs: requested,
        remainingDiffs: remaining,
        isFull,
      });
      if (remaining.length > 0 && row.activeDxnetJobId === event.jobId) {
        void this.tryDispatchNow(event.friendCode, now);
      }
      return;
    }

    // Failed or canceled
    const backoff = onDxnetFailure(row.dxnetErrorCount, event.errorCode, now);
    await this.pg.db
      .update(autoUpdateV2States)
      .set({
        activeDxnetJobId:
          row.activeDxnetJobId === event.jobId ? null : row.activeDxnetJobId,
        activeDxnetStartedAt:
          row.activeDxnetJobId === event.jobId
            ? null
            : row.activeDxnetStartedAt,
        dxnetErrorCount: backoff.dxnetErrorCount,
        dxnetBackoffUntil: backoff.dxnetBackoffUntil,
        enrichDueAt: backoff.dxnetBackoffUntil,
        updatedAt: now,
      })
      .where(eq(autoUpdateV2States.friendCode, event.friendCode));

    if (event.errorCode === 'cabinet_friendship_unconfirmed') {
      await this.friendshipPool
        ?.resetAddingToAbsent?.(null, event.friendCode)
        .catch(() => undefined);
    }

    this.metrics.recordEnrich(priorityLabel, 'failed');
    await this.logEvent(event.friendCode, row.sessionId, 'dxnet_failed', {
      jobId: event.jobId,
      errorCode: event.errorCode ?? null,
      dxnetErrorCount: backoff.dxnetErrorCount,
      dxnetBackoffUntil: backoff.dxnetBackoffUntil?.toISOString() ?? null,
    });
  }

  async enqueueDirtyDiffs(
    friendCode: string,
    diffs: readonly number[],
    priority: number,
    now = new Date(),
    isFullEnrich = false,
  ): Promise<number[]> {
    if (diffs.length === 0) {
      return [];
    }
    const [row] = await this.pg.db
      .select({
        dirtyDiffs: autoUpdateV2States.dirtyDiffs,
        enrichPriority: autoUpdateV2States.enrichPriority,
      })
      .from(autoUpdateV2States)
      .where(eq(autoUpdateV2States.friendCode, friendCode))
      .limit(1);
    if (!row) {
      return [];
    }
    const merged = unionSortedDiffs(row.dirtyDiffs, diffs);
    const nextPriority = Math.max(row.enrichPriority, priority);
    await this.pg.db
      .update(autoUpdateV2States)
      .set({
        dirtyDiffs: merged,
        enrichPriority: nextPriority,
        enrichDueAt: now,
        updatedAt: now,
      })
      .where(eq(autoUpdateV2States.friendCode, friendCode));
    void isFullEnrich;
    return merged;
  }

  private async canDispatchDxnet(now: Date): Promise<boolean> {
    if (this.upstreamCircuit) {
      const policy = await this.upstreamCircuit.getTrafficPolicy('dxnet', now);
      if (policy.backgroundScale <= 0) {
        return false;
      }
    }
    const [active] = await this.pg.db
      .select({ count: sql<number>`COUNT(*)::int` })
      .from(autoUpdateV2States)
      .where(isNotNull(autoUpdateV2States.activeDxnetJobId));
    return Number(active?.count ?? 0) < MAX_CONCURRENT_ENRICH;
  }

  private async dispatchOne(
    row: AutoUpdateV2StateRow,
    now: Date,
  ): Promise<boolean> {
    const requestedDiffs = [...row.dirtyDiffs];
    if (requestedDiffs.length === 0) {
      return false;
    }
    const [user] = await this.pg.db
      .select({ id: users.id, autoUpdate: users.autoUpdate })
      .from(users)
      .where(eq(users.friendCode, row.friendCode))
      .limit(1);
    if (!user?.autoUpdate) {
      return false;
    }

    const isFast = row.enrichPriority >= 10;
    const isFullEnrich =
      !isFast && [0, 1, 2, 3, 4, 10].every((d) => requestedDiffs.includes(d));

    // Optimistic claim to prevent concurrent double-dispatch
    const placeholderId = `pending:${Date.now()}:${row.friendCode}`;
    const [claimed] = await this.pg.db
      .update(autoUpdateV2States)
      .set({
        activeDxnetJobId: placeholderId,
        activeDxnetStartedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(autoUpdateV2States.friendCode, row.friendCode),
          sql`${autoUpdateV2States.activeDxnetJobId} IS NULL`,
        ),
      )
      .returning({ friendCode: autoUpdateV2States.friendCode });
    if (!claimed) {
      return false;
    }

    try {
      const created = await this.jobService.create({
        friendCode: row.friendCode,
        jobType: 'update_score',
        diffsToScrape: requestedDiffs,
        fcfsOnly: isFast,
        context: {
          source: 'auto_update_v2_enrich',
          autoUpdateFcfs: isFast,
          v2SessionId: row.sessionId,
          v2RequestedDiffs: requestedDiffs,
          v2FullEnrich: isFullEnrich,
          ownerUserId: user.id,
        },
      });
      await this.pg.db
        .update(autoUpdateV2States)
        .set({
          activeDxnetJobId: created.jobId,
          activeDxnetStartedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(autoUpdateV2States.friendCode, row.friendCode),
            eq(autoUpdateV2States.activeDxnetJobId, placeholderId),
          ),
        );
      this.metrics.recordEnrich(isFast ? 'fast' : 'cooling', 'dispatched');
      await this.logEvent(row.friendCode, row.sessionId, 'dxnet_dispatched', {
        jobId: created.jobId,
        diffs: requestedDiffs,
        isFast,
        isFullEnrich,
      });
      return true;
    } catch (err) {
      this.logger.warn(
        `au2 dxnet dispatch failed fc=${row.friendCode}: ${err instanceof Error ? err.message : String(err)}`,
      );
      await this.pg.db
        .update(autoUpdateV2States)
        .set({
          activeDxnetJobId: null,
          activeDxnetStartedAt: null,
          enrichDueAt: new Date(now.getTime() + 30_000),
          updatedAt: now,
        })
        .where(
          and(
            eq(autoUpdateV2States.friendCode, row.friendCode),
            eq(autoUpdateV2States.activeDxnetJobId, placeholderId),
          ),
        );
      return false;
    }
  }

  private async logEvent(
    friendCode: string,
    sessionId: string | null,
    eventType: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.pg.db
      .insert(autoUpdateV2Events)
      .values({
        friendCode,
        sessionId,
        eventType,
        payload,
      })
      .catch(() => undefined);
  }
}
