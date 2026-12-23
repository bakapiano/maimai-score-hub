import { Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { getDxnetWorkerQueueNames } from '@maimai-score-hub/shared';
import { and, count, eq, inArray, lt, or, sql } from 'drizzle-orm';

import { PgService } from '../../../common/pg/pg.service';
import {
  ACTIVE_QUEUE_STATUSES,
  botStatuses,
  jobs,
} from '../../../common/pg/schema';
import { runMaintenanceWithLease } from '../../../common/redis/redis-lease.defaults';
import { RedisLeaseService } from '../../../common/redis/redis-lease.service';
import { MetricsService } from '../../observability/services/metrics.service';

export interface BotStatus {
  friendCode: string;
  available: boolean;
  lastReportedAt: string;
  friendCount: number | null;
  friendsUpdatedAt: string | null;
  remark: string | null;
  cabinetUserId: number | null;
  workerId: string | null;
  revision: string | null;
  consumersReady: string[];
}

const DXNET_BOT_FRIEND_LIMIT = (() => {
  const parsed = Number(process.env.DXNET_BOT_FRIEND_LIMIT ?? 80);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 80;
})();
const DXNET_BOT_SOFT_FRIEND_LIMIT = 50;
/**
 * Maximum acceptable age of a bot's reported `friendsUpdatedAt` timestamp.
 * Worker refreshes full friend lists every 5 minutes and skips immediate POSTs
 * when the friend set is unchanged (deferring to the 60s status heartbeat), so
 * the backend window must exceed 5m + 60s to avoid periodic false staleness.
 */
export const DXNET_BOT_FRIENDS_FRESHNESS_MS = 10 * 60_000;

/**
 * Bot 状态管理服务
 * 存储 Worker 上报的 Bot 可用性信息（PostgreSQL），并定期清理分配给不可用 Bot 的任务
 */
@Injectable()
export class BotStatusService implements OnModuleDestroy {
  private readonly logger = new Logger(BotStatusService.name);

  /** 定期清理不可用 Bot 任务的定时器 */
  private cleanupIntervalId: NodeJS.Timeout | null = null;

  /** 清理间隔 (ms) - 5 分钟 */
  private static readonly CLEANUP_INTERVAL_MS = 5 * 60 * 1000;

  /** Bot 上报超时阈值 (ms) - 5 分钟未上报视为不可用 */
  private static readonly REPORT_TIMEOUT_MS = 5 * 60 * 1000;

  constructor(
    private readonly pg: PgService,
    private readonly leases: RedisLeaseService,
    @Optional() private readonly metrics?: MetricsService,
  ) {
    this.startCleanup();
  }

  onModuleDestroy() {
    if (this.cleanupIntervalId) {
      clearInterval(this.cleanupIntervalId);
      this.cleanupIntervalId = null;
    }
  }

  /**
   * Worker 上报 Bot 状态
   */
  async report(
    bots: {
      friendCode: string;
      available: boolean;
      friendCount?: number;
      friendsUpdatedAt?: string;
      workerId?: string;
      revision?: string;
      consumersReady?: string[];
    }[],
  ): Promise<void> {
    if (bots.length === 0) {
      return;
    }

    const uniqueBots = deduplicateBotReports(bots);

    const now = new Date();
    const nowSeconds = Math.floor(now.getTime() / 1000);

    // 查询上报前的 Bot 状态，用于保留本次未上报的派生字段
    const friendCodes = uniqueBots.map((b) => b.friendCode);
    const previousDocs = await this.pg.db
      .select()
      .from(botStatuses)
      .where(inArray(botStatuses.friendCode, friendCodes));
    const previousMap = new Map(previousDocs.map((d) => [d.friendCode, d]));

    const rows = uniqueBots.map((bot) => {
      const friendsUpdatedAt = parseDateOrNull(bot.friendsUpdatedAt);

      return {
        friendCode: bot.friendCode,
        available: bot.available,
        lastReportedAt: now,
        friendCount: bot.friendCount ?? null,
        friendsUpdatedAt,
        workerId: bot.workerId ?? null,
        revision: bot.revision ?? null,
        consumersReady: bot.consumersReady ?? [],
      };
    });

    await this.pg.db
      .insert(botStatuses)
      .values(rows)
      .onConflictDoUpdate({
        target: botStatuses.friendCode,
        set: {
          available: sql`excluded.available`,
          lastReportedAt: sql`excluded.last_reported_at`,
          friendCount: sql`CASE
            WHEN excluded.friend_count IS NULL THEN ${botStatuses.friendCount}
            WHEN ${botStatuses.friendsUpdatedAt} IS NOT NULL
              AND excluded.friends_updated_at IS NOT NULL
              AND excluded.friends_updated_at < ${botStatuses.friendsUpdatedAt}
              THEN ${botStatuses.friendCount}
            ELSE excluded.friend_count
          END`,
          friendsUpdatedAt: sql`GREATEST(excluded.friends_updated_at, ${botStatuses.friendsUpdatedAt})`,
          workerId: sql`excluded.worker_id`,
          revision: sql`excluded.revision`,
          consumersReady: sql`excluded.consumers_ready`,
        },
      });

    for (const bot of uniqueBots) {
      const prev = previousMap.get(bot.friendCode);
      const worker = bot.workerId ?? prev?.workerId ?? 'unknown';
      this.metrics?.setDxnetBotStatus({
        bot: bot.friendCode,
        worker,
        available: bot.available,
        online: true,
        cookieValid: bot.available,
        lastReportTimestampSeconds: nowSeconds,
        friends: bot.friendCount ?? prev?.friendCount ?? null,
      });
      if (prev?.available && !bot.available) {
        this.metrics?.incDxnetBotCookieExpired(
          bot.friendCode,
          worker,
          'unavailable',
        );
      }
    }

    this.logger.log(
      `Bot status reported: ${uniqueBots.length} bots (${uniqueBots.filter((b) => b.available).length} available)`,
    );
  }

  /**
   * 获取所有 Bot 的状态
   */
  async getAll(): Promise<BotStatus[]> {
    const now = Date.now();
    const docs = await this.pg.db.select().from(botStatuses);

    return docs.map((doc) => {
      const timeSinceReport = now - new Date(doc.lastReportedAt).getTime();
      const timedOut = timeSinceReport > BotStatusService.REPORT_TIMEOUT_MS;

      return {
        friendCode: doc.friendCode,
        available: timedOut ? false : doc.available,
        lastReportedAt: new Date(doc.lastReportedAt).toISOString(),
        friendCount: doc.friendCount,
        friendsUpdatedAt: doc.friendsUpdatedAt
          ? new Date(doc.friendsUpdatedAt).toISOString()
          : null,
        remark: doc.remark ?? null,
        cabinetUserId: doc.cabinetUserId ?? null,
        workerId: doc.workerId ?? null,
        revision: doc.revision ?? null,
        consumersReady: doc.consumersReady ?? [],
      };
    });
  }

  /**
   * 获取指定 bot 的好友数量
   */
  async getFriendCount(friendCode: string): Promise<number | null> {
    const [doc] = await this.pg.db
      .select({ friendCount: botStatuses.friendCount })
      .from(botStatuses)
      .where(eq(botStatuses.friendCode, friendCode))
      .limit(1);
    return doc?.friendCount ?? null;
  }

  async getByFriendCode(friendCode: string): Promise<BotStatus | null> {
    const rows = await this.getAll();
    return rows.find((row) => row.friendCode === friendCode) ?? null;
  }

  async getHealthyBots(
    allowlist: string[] | null,
    options: { cabinetRequired?: boolean } = {},
  ): Promise<BotStatus[]> {
    const cutoff = Date.now() - 90_000;
    return (await this.getAll()).filter(
      (bot) =>
        bot.available &&
        !!bot.workerId &&
        this.hasExpectedConsumers(bot) &&
        new Date(bot.lastReportedAt).getTime() >= cutoff &&
        (allowlist === null || allowlist.includes(bot.friendCode)) &&
        (!options.cabinetRequired || bot.cabinetUserId !== null),
    );
  }

  /**
   * 更新指定 bot 的备注
   */
  async updateRemark(friendCode: string, remark: string | null): Promise<void> {
    await this.pg.db
      .update(botStatuses)
      .set({ remark })
      .where(eq(botStatuses.friendCode, friendCode));
  }

  /**
   * Set the cabinet (sdgb) userId for a bot. Used as `userId1` of
   * UserFriendRegistApi when the auto-update flow needs the bot to add a
   * user as a rival on the cabinet side.
   */
  async setCabinetUserId(
    friendCode: string,
    cabinetUserId: number | null,
  ): Promise<void> {
    await this.pg.db
      .update(botStatuses)
      .set({ cabinetUserId })
      .where(eq(botStatuses.friendCode, friendCode));
  }

  /**
   * Hard-remove a bot. No blacklist — if the worker is still alive
   * its next heartbeat will recreate the row. Mostly used to clean
   * up dead-cookie bots that clutter the admin UI.
   *
   * Side effects: embedded friend snapshot is deleted with the bot row.
   */
  async remove(friendCode: string): Promise<{
    botStatusDeleted: number;
  }> {
    const deleted = await this.pg.db
      .delete(botStatuses)
      .where(eq(botStatuses.friendCode, friendCode))
      .returning({ friendCode: botStatuses.friendCode });
    const botStatusDeleted = deleted.length;
    this.logger.log(
      `removed bot fc=${friendCode}: botStatus=${botStatusDeleted}`,
    );
    return { botStatusDeleted };
  }

  /**
   * Convenience: pick an available bot whose cabinetUserId is set, with
   * the lowest current friend-list load. Returns null if none qualifies.
   *
   * Requires a fresh routing heartbeat, the exact six consumers, a cabinet
   * binding, and a fresh friend snapshot below the soft capacity limit.
   */
  async pickAvailableCabinetBot(
    options: {
      allowlist?: string[] | null;
    } = {},
  ): Promise<{
    friendCode: string;
    cabinetUserId: number;
  } | null> {
    const all = await this.getAll();
    const candidates = all.filter(
      (b) =>
        b.available &&
        this.matchesRoutingSelection(b, options) &&
        b.cabinetUserId !== null &&
        b.cabinetUserId !== undefined &&
        this.hasFreshFriendCapacity(b),
    );
    if (candidates.length === 0) {
      return null;
    }

    const [pick] = await this.sortByPickPriority(candidates);
    return { friendCode: pick.friendCode, cabinetUserId: pick.cabinetUserId! };
  }

  hasExpectedConsumers(
    bot: Pick<BotStatus, 'friendCode' | 'consumersReady'>,
  ): boolean {
    const expected = getDxnetWorkerQueueNames(bot.friendCode);
    const actual = new Set(bot.consumersReady);
    return (
      actual.size === expected.length &&
      expected.every((queueName) => actual.has(queueName))
    );
  }

  private hasFreshFriendCapacity(
    bot: Pick<BotStatus, 'friendCount' | 'friendsUpdatedAt'>,
  ): boolean {
    return (
      bot.friendCount !== null &&
      bot.friendCount < DXNET_BOT_SOFT_FRIEND_LIMIT &&
      !!bot.friendsUpdatedAt &&
      Date.now() - new Date(bot.friendsUpdatedAt).getTime() <=
        DXNET_BOT_FRIENDS_FRESHNESS_MS
    );
  }

  private matchesRoutingSelection(
    bot: BotStatus,
    options: {
      allowlist?: string[] | null;
    },
  ): boolean {
    return (
      !!bot.workerId &&
      this.hasExpectedConsumers(bot) &&
      Date.now() - new Date(bot.lastReportedAt).getTime() <= 90_000 &&
      (options.allowlist === undefined ||
        options.allowlist === null ||
        options.allowlist.includes(bot.friendCode))
    );
  }

  private async sortByPickPriority<
    T extends { friendCode: string; friendCount: number | null },
  >(candidates: T[]): Promise<T[]> {
    // Active queued/processing job count is the actual worker load. friendCount
    // is only a capacity signal, so it is used as a tie-breaker after load.
    const fcs = candidates.map((c) => c.friendCode);
    const inflightRows = await this.pg.db
      .select({
        botUserFriendCode: jobs.botUserFriendCode,
        count: count(),
      })
      .from(jobs)
      .where(
        and(
          inArray(jobs.botUserFriendCode, fcs),
          inArray(jobs.status, [...ACTIVE_QUEUE_STATUSES]),
        ),
      )
      .groupBy(jobs.botUserFriendCode);
    const inflight = new Map(
      inflightRows
        .filter(
          (r): r is { botUserFriendCode: string; count: number } =>
            r.botUserFriendCode !== null,
        )
        .map((r) => [r.botUserFriendCode, Number(r.count)]),
    );

    candidates.sort((a, b) => {
      const aJobLoad = inflight.get(a.friendCode) ?? 0;
      const bJobLoad = inflight.get(b.friendCode) ?? 0;
      if (aJobLoad !== bJobLoad) {
        return aJobLoad - bJobLoad;
      }

      const aFriendUsage = a.friendCount ?? DXNET_BOT_FRIEND_LIMIT;
      const bFriendUsage = b.friendCount ?? DXNET_BOT_FRIEND_LIMIT;
      return aFriendUsage - bFriendUsage;
    });
    return candidates;
  }

  /**
   * 启动定期清理定时器
   */
  private startCleanup(): void {
    this.cleanupIntervalId = setInterval(() => {
      this.runStaleCleanup().catch((err) => {
        this.logger.error('Failed to cleanup stale bot jobs', err);
      });
    }, BotStatusService.CLEANUP_INTERVAL_MS);
    this.logger.log(
      `Stale bot job cleanup started (interval: ${BotStatusService.CLEANUP_INTERVAL_MS}ms)`,
    );
  }

  private async runStaleCleanup(): Promise<void> {
    await runMaintenanceWithLease(
      this.leases,
      'bot-stale-job-cleanup',
      ({ signal }) => this.cleanupStaleJobs(signal),
    );
  }

  /**
   * 清理分配给不可用 Bot 的任务
   * 将 queued/processing 且分配给 5 分钟内未上报可用的 Bot 的 claim 任务重新放回共享队列
   */
  private async cleanupStaleJobs(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const now = Date.now();
    const threshold = new Date(now - BotStatusService.REPORT_TIMEOUT_MS);

    // 从 DB 查询不可用的 bot
    const unavailableDocs = await this.pg.db
      .select({ friendCode: botStatuses.friendCode })
      .from(botStatuses)
      .where(
        or(
          eq(botStatuses.available, false),
          lt(botStatuses.lastReportedAt, threshold),
        ),
      );

    const unavailableBots = unavailableDocs.map((d) => d.friendCode);

    if (!unavailableBots.length) {
      return;
    }

    signal?.throwIfAborted();
    const requeued = await this.pg.query<{ id: string }>(
      `UPDATE jobs
       SET status = 'queued',
           bot_user_friend_code = NULL,
           routing = jsonb_set(
             jsonb_set(routing, '{deliveryMode}', '"shared"'::jsonb, true),
             '{deliveryEpoch}',
             to_jsonb(COALESCE((routing ->> 'deliveryEpoch')::int, 0) + 1),
             true
           ),
           execution = NULL,
           cabinet_friendship = jsonb_build_object(
             'status', 'pending',
             'botFriendCode', NULL,
             'deliveryEpoch', NULL,
             'attemptsStarted', NULL,
             'sdgbJobId', NULL,
             'lastError', NULL
           ),
           run_at = NULL,
           updated_at = now()
       WHERE bot_user_friend_code = ANY($1::text[])
         AND status IN ('queued', 'processing')
         AND completion_pending = false
         AND routing_version = 2
         AND routing ->> 'assignmentMode' = 'claim'
       RETURNING id`,
      [unavailableBots],
    );

    if (requeued.length > 0) {
      this.logger.warn(
        `Requeued ${requeued.length} claim jobs from unavailable bots: ${unavailableBots.join(', ')}`,
      );
    }
  }
}

type BotStatusReportItem = {
  friendCode: string;
  available: boolean;
  friendCount?: number;
  friendsUpdatedAt?: string;
  workerId?: string;
  revision?: string;
  consumersReady?: string[];
};

interface PendingBotStatusGroup {
  friendCode: string;
  finalHeartbeat: BotStatusReportItem;
  countMeta: {
    friendCount: number;
    friendsUpdatedAt: string | undefined;
    parsedTs: number | null;
  } | null;
  timestampOnlyMeta: {
    friendsUpdatedAt: string;
    parsedTs: number | null;
  } | null;
}

function keepPreviousTs(prevTs: number | null, nextTs: number | null): boolean {
  if (prevTs === null) {
    return false;
  }
  if (nextTs === null) {
    return true;
  }
  return prevTs > nextTs;
}

function deduplicateBotReports(
  bots: BotStatusReportItem[],
): BotStatusReportItem[] {
  const byFriendCode = new Map<string, PendingBotStatusGroup>();
  for (const bot of bots) {
    const parsedTs = parseDateOrNull(bot.friendsUpdatedAt)?.getTime() ?? null;
    let group = byFriendCode.get(bot.friendCode);
    if (!group) {
      group = {
        friendCode: bot.friendCode,
        finalHeartbeat: bot,
        countMeta: null,
        timestampOnlyMeta: null,
      };
      byFriendCode.set(bot.friendCode, group);
    } else {
      group.finalHeartbeat = bot;
    }

    if (bot.friendCount !== undefined) {
      if (
        !group.countMeta ||
        !keepPreviousTs(group.countMeta.parsedTs, parsedTs)
      ) {
        group.countMeta = {
          friendCount: bot.friendCount,
          friendsUpdatedAt: bot.friendsUpdatedAt,
          parsedTs,
        };
      }
    } else if (bot.friendsUpdatedAt !== undefined) {
      if (
        !group.timestampOnlyMeta ||
        !keepPreviousTs(group.timestampOnlyMeta.parsedTs, parsedTs)
      ) {
        group.timestampOnlyMeta = {
          friendsUpdatedAt: bot.friendsUpdatedAt,
          parsedTs,
        };
      }
    }
  }

  return [...byFriendCode.values()]
    .sort((a, b) => a.friendCode.localeCompare(b.friendCode))
    .map((group) => {
      const {
        friendCount: _fc,
        friendsUpdatedAt: _fua,
        ...routing
      } = group.finalHeartbeat;
      void _fc;
      void _fua;
      return {
        ...routing,
        ...(group.countMeta
          ? {
              friendCount: group.countMeta.friendCount,
              ...(group.countMeta.friendsUpdatedAt !== undefined
                ? { friendsUpdatedAt: group.countMeta.friendsUpdatedAt }
                : {}),
            }
          : group.timestampOnlyMeta
            ? { friendsUpdatedAt: group.timestampOnlyMeta.friendsUpdatedAt }
            : {}),
      };
    });
}

function parseDateOrNull(value: string | undefined): Date | null {
  if (!value) {
    return null;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}
