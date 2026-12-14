import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { eq } from 'drizzle-orm';

import { PgService } from '../../../common/pg/pg.service';
import {
  botStatuses,
  dailyProductMetrics,
  type DailyProductMetricsRow,
} from '../../../common/pg/schema';
import { RedisLeaseService } from '../../../common/redis/redis-lease.service';
import { RedisService } from '../../../common/redis/redis.service';
import {
  MetricsService,
  sanitizeFrontendRoute,
  sanitizeLabel,
  type DauMetricType,
} from './metrics.service';

const DAU_TYPES: readonly DauMetricType[] = [
  'site',
  'sync',
  'score',
  'login',
  'auto_update',
];
const REDIS_RETENTION_SECONDS = 35 * 24 * 60 * 60;
const GAUGE_REFRESH_INTERVAL_MS = 60_000;
const INITIAL_REFRESH_DELAY_MS = 5_000;
const SNAPSHOT_PERSIST_INTERVAL_MS = 60 * 60 * 1000;
const BOT_REPORT_TIMEOUT_MS = 5 * 60 * 1000;

export interface UserBaseTotals {
  total: number;
  cabinetBound: number;
  autoUpdateEnabled: number;
  proberConfigured: number;
}

export type DailyProductMetricsSnapshot = Omit<
  DailyProductMetricsRow,
  'createdAt' | 'updatedAt'
>;

@Injectable()
export class DauService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DauService.name);
  private readonly timersEnabled: boolean;
  private initialTimer: NodeJS.Timeout | null = null;
  private refreshTimer: NodeJS.Timeout | null = null;
  private persistTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly redis: RedisService,
    private readonly leases: RedisLeaseService,
    private readonly metrics: MetricsService,
    private readonly pg: PgService,
    config: ConfigService,
  ) {
    const isTest = config.get<string>('NODE_ENV') === 'test';
    const disabled =
      config.get<string>('OBSERVABILITY_DAU_TIMERS_DISABLED') === 'true';
    this.timersEnabled = !isTest && !disabled;
  }

  onModuleInit(): void {
    if (!this.timersEnabled) {
      return;
    }
    this.initialTimer = setTimeout(() => {
      void this.refreshGauges();
    }, INITIAL_REFRESH_DELAY_MS);
    this.initialTimer.unref?.();

    this.refreshTimer = setInterval(() => {
      void this.refreshGauges();
    }, GAUGE_REFRESH_INTERVAL_MS);
    this.refreshTimer.unref?.();

    this.persistTimer = setInterval(() => {
      void this.persistDailyMetricsWithLease();
    }, SNAPSHOT_PERSIST_INTERVAL_MS);
    this.persistTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.persistTimer) {
      clearInterval(this.persistTimer);
      this.persistTimer = null;
    }
  }

  recordActiveUser(
    type: DauMetricType,
    friendCode: string | null | undefined,
    at?: Date,
  ): void {
    const normalized = friendCode?.trim();
    if (!normalized) {
      return;
    }
    const date = formatShanghaiDate(at ?? new Date());
    void this.redis
      .sAddWithExpiry(
        this.dauKey(type, date),
        normalized,
        REDIS_RETENTION_SECONDS,
      )
      .catch((err) => this.logRedisFailure('recordActiveUser', err));
  }

  recordPageView(
    rawRoute: string,
    actorKey: string | null | undefined,
    displayMode?: string | null,
    at?: Date,
  ): void {
    const route = sanitizeFrontendRoute(rawRoute);
    const date = formatShanghaiDate(at ?? new Date());
    this.metrics.incPageView(route, displayMode);
    void this.redis
      .hIncrByWithExpiry(
        this.pageViewCountKey(date),
        route,
        1,
        REDIS_RETENTION_SECONDS,
      )
      .catch((err) => this.logRedisFailure('recordPageView:count', err));

    const actor = actorKey?.trim();
    if (!actor) {
      return;
    }
    void Promise.all([
      this.redis.sAddWithExpiry(
        this.pageDauKey(date, route),
        actor,
        REDIS_RETENTION_SECONDS,
      ),
      this.redis.sAddWithExpiry(
        this.pagesIndexKey(date),
        route,
        REDIS_RETENTION_SECONDS,
      ),
    ]).catch((err) => this.logRedisFailure('recordPageView:uv', err));
  }

  recordFeatureEvent(
    rawEvent: string,
    actorKey: string | null | undefined,
    source?: string | null,
    displayMode?: string | null,
    at?: Date,
  ): void {
    const event = sanitizeLabel(rawEvent, 64, 'other');
    const date = formatShanghaiDate(at ?? new Date());
    this.metrics.incProductEvent(event, source, displayMode);
    void this.redis
      .hIncrByWithExpiry(
        this.productEventCountKey(date),
        event,
        1,
        REDIS_RETENTION_SECONDS,
      )
      .catch((err) => this.logRedisFailure('recordFeatureEvent:count', err));

    const actor = actorKey?.trim();
    if (!actor) {
      return;
    }
    void Promise.all([
      this.redis.sAddWithExpiry(
        this.featureDauKey(date, event),
        actor,
        REDIS_RETENTION_SECONDS,
      ),
      this.redis.sAddWithExpiry(
        this.featuresIndexKey(date),
        event,
        REDIS_RETENTION_SECONDS,
      ),
    ]).catch((err) => this.logRedisFailure('recordFeatureEvent:uv', err));
  }

  async refreshGauges(now = new Date()): Promise<void> {
    const today = formatShanghaiDate(now);
    try {
      const [activity, pageDau, featureDau, userTotals] = await Promise.all([
        this.computeActivitySummary(today),
        this.computePageDau(today),
        this.computeFeatureDau(today),
        this.queryUserBaseTotals(),
      ]);
      for (const type of DAU_TYPES) {
        this.metrics.setDauUsers(type, activity.dau[type]);
        this.metrics.setWauUsers(type, activity.wau[type]);
        this.metrics.setMauUsers(type, activity.mau[type]);
      }
      this.metrics.replacePageDauUsers(pageDau);
      this.metrics.replaceFeatureDauUsers(featureDau);
      this.metrics.setUserBaseTotals(userTotals);
      await this.refreshDxnetBotGauges(now);
    } catch (err) {
      this.logger.warn(
        `DAU gauge refresh failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async persistDailyMetricsWithLease(now = new Date()): Promise<void> {
    await this.leases.run(
      {
        name: 'observability-daily-product-metrics',
        ttlMs: 60_000,
        renewEveryMs: 20_000,
        hardTimeoutMs: 120_000,
        abortGraceMs: 10_000,
      },
      async () => {
        const today = formatShanghaiDate(now);
        const yesterday = shiftShanghaiDate(today, -1);
        await this.persistDailySnapshot(today, false);

        const [prevDoc] = await this.pg.db
          .select({ finalized: dailyProductMetrics.finalized })
          .from(dailyProductMetrics)
          .where(eq(dailyProductMetrics.date, yesterday))
          .limit(1);
        if (!prevDoc?.finalized) {
          await this.persistDailySnapshot(yesterday, true);
        }
      },
    );
  }

  async persistDailySnapshot(
    date: string,
    finalize: boolean,
  ): Promise<DailyProductMetricsSnapshot> {
    const [
      activity,
      pageDau,
      featureDau,
      pageViewsRaw,
      productEventsRaw,
      userTotals,
    ] = await Promise.all([
      this.computeActivitySummary(date),
      this.computePageDau(date),
      this.computeFeatureDau(date),
      this.redis.hGetAll(this.pageViewCountKey(date)),
      this.redis.hGetAll(this.productEventCountKey(date)),
      this.queryUserBaseTotals(),
    ]);

    const snapshot: DailyProductMetricsSnapshot = {
      date,
      dauSite: activity.dau.site,
      dauSync: activity.dau.sync,
      dauScore: activity.dau.score,
      dauLogin: activity.dau.login,
      dauAutoUpdate: activity.dau.auto_update,
      wauSite: activity.wau.site,
      wauSync: activity.wau.sync,
      wauScore: activity.wau.score,
      wauLogin: activity.wau.login,
      wauAutoUpdate: activity.wau.auto_update,
      mauSite: activity.mau.site,
      mauSync: activity.mau.sync,
      mauScore: activity.mau.score,
      mauLogin: activity.mau.login,
      mauAutoUpdate: activity.mau.auto_update,
      pageDau,
      featureDau,
      pageViews: parseCountRecord(pageViewsRaw),
      productEvents: parseCountRecord(productEventsRaw),
      usersTotal: userTotals.total,
      usersCabinetBound: userTotals.cabinetBound,
      usersAutoUpdateEnabled: userTotals.autoUpdateEnabled,
      usersProberConfigured: userTotals.proberConfigured,
      finalized: finalize,
      source: 'live',
    };

    await this.pg.db
      .insert(dailyProductMetrics)
      .values(snapshot)
      .onConflictDoUpdate({
        target: dailyProductMetrics.date,
        set: {
          ...snapshot,
          updatedAt: new Date(),
        },
      });
    return snapshot;
  }

  private async computeActivitySummary(date: string): Promise<{
    dau: Record<DauMetricType, number>;
    wau: Record<DauMetricType, number>;
    mau: Record<DauMetricType, number>;
  }> {
    const dates7 = getTrailingDates(date, 7);
    const dates30 = getTrailingDates(date, 30);
    const dau = {} as Record<DauMetricType, number>;
    const wau = {} as Record<DauMetricType, number>;
    const mau = {} as Record<DauMetricType, number>;

    await Promise.all(
      DAU_TYPES.map(async (type) => {
        const [d1, d7, d30] = await Promise.all([
          this.redis.sCard(this.dauKey(type, date)),
          this.redis.sUnionCard(
            dates7.map((d) => this.dauKey(type, d)),
            this.redis.key(`tmp:wau:${type}:${process.pid}:${Date.now()}`),
          ),
          this.redis.sUnionCard(
            dates30.map((d) => this.dauKey(type, d)),
            this.redis.key(`tmp:mau:${type}:${process.pid}:${Date.now()}`),
          ),
        ]);
        dau[type] = d1;
        wau[type] = d7;
        mau[type] = d30;
      }),
    );
    return { dau, wau, mau };
  }

  private async computePageDau(date: string): Promise<Record<string, number>> {
    const routes = await this.redis.sMembers(this.pagesIndexKey(date));
    const entries = await Promise.all(
      routes.map(async (route) => {
        const count = await this.redis.sCard(this.pageDauKey(date, route));
        return [route, count] as const;
      }),
    );
    return Object.fromEntries(entries.filter(([, count]) => count > 0));
  }

  private async computeFeatureDau(
    date: string,
  ): Promise<Record<string, number>> {
    const features = await this.redis.sMembers(this.featuresIndexKey(date));
    const entries = await Promise.all(
      features.map(async (feature) => {
        const count = await this.redis.sCard(this.featureDauKey(date, feature));
        return [feature, count] as const;
      }),
    );
    return Object.fromEntries(entries.filter(([, count]) => count > 0));
  }

  private async queryUserBaseTotals(): Promise<UserBaseTotals> {
    const [row] = await this.pg.query<{
      total: number;
      cabinet_bound: number;
      auto_update_enabled: number;
      prober_configured: number;
    }>(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE cabinet_user_id IS NOT NULL)::int AS cabinet_bound,
         COUNT(*) FILTER (WHERE auto_update = true)::int AS auto_update_enabled,
         COUNT(*) FILTER (
           WHERE (diving_fish_import_token IS NOT NULL AND diving_fish_import_token <> '')
              OR (lxns_import_token IS NOT NULL AND lxns_import_token <> '')
         )::int AS prober_configured
       FROM users`,
    );
    return {
      total: Number(row?.total ?? 0),
      cabinetBound: Number(row?.cabinet_bound ?? 0),
      autoUpdateEnabled: Number(row?.auto_update_enabled ?? 0),
      proberConfigured: Number(row?.prober_configured ?? 0),
    };
  }

  private async refreshDxnetBotGauges(now: Date): Promise<void> {
    const bots = await this.pg.db.select().from(botStatuses);
    const nowMs = now.getTime();
    for (const bot of bots) {
      const lastMs = bot.lastReportedAt
        ? new Date(bot.lastReportedAt).getTime()
        : 0;
      const stale = nowMs - lastMs > BOT_REPORT_TIMEOUT_MS;
      this.metrics.setDxnetBotStatus({
        bot: bot.friendCode,
        worker: bot.workerId ?? 'unknown',
        available: stale ? false : Boolean(bot.available),
        online: !stale,
        cookieValid: Boolean(bot.available),
        lastReportTimestampSeconds:
          lastMs > 0 ? Math.floor(lastMs / 1000) : null,
        friends: bot.friendCount ?? null,
      });
    }
  }

  private dauKey(type: DauMetricType, date: string): string {
    return this.redis.key(`dau:${type}:${date}`);
  }

  private pageDauKey(date: string, route: string): string {
    return this.redis.key(`dau:page:${date}:${route}`);
  }

  private pagesIndexKey(date: string): string {
    return this.redis.key(`dau:pages:${date}`);
  }

  private featureDauKey(date: string, event: string): string {
    return this.redis.key(`dau:feature:${date}:${event}`);
  }

  private featuresIndexKey(date: string): string {
    return this.redis.key(`dau:features:${date}`);
  }

  private pageViewCountKey(date: string): string {
    return this.redis.key(`cnt:pv:${date}`);
  }

  private productEventCountKey(date: string): string {
    return this.redis.key(`cnt:ev:${date}`);
  }

  private logRedisFailure(op: string, err: unknown): void {
    this.logger.debug(
      `DauService.${op} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function formatShanghaiDate(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

export function shiftShanghaiDate(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const utc = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + deltaDays));
  const year = utc.getUTCFullYear();
  const month = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const day = String(utc.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function getTrailingDates(endDate: string, days: number): string[] {
  const result: string[] = [];
  for (let i = 0; i < days; i += 1) {
    result.push(shiftShanghaiDate(endDate, -i));
  }
  return result;
}

function parseCountRecord(raw: Record<string, string>): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) {
      result[key] = Math.floor(parsed);
    }
  }
  return result;
}
