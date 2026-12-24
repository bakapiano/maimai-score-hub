import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { and, eq, gte, isNull, lt, lte, or, sql } from 'drizzle-orm';
import type {
  ScoreChange,
  ScoreChangeHistoryQuery,
  ScoreChangeHistoryResponse,
  ScoreHistoryCalendarQuery,
  ScoreHistoryCalendarResponse,
  ScoreHistoryFeedQuery,
  ScoreHistoryFeedResponse,
} from '@maimai-score-hub/shared';

import { descNullsLast, isEntityId, PgService } from '../../../common/pg';
import { scoreChanges, type ScoreChangeRow } from '../../../common/pg/schema';
import { RedisService } from '../../../common/redis/redis.service';

type HistoryCursor =
  | { kind: 'pg'; observedAt: Date; id: string }
  | { kind: 'legacy'; observedAt: Date; objectId: string }
  | { kind: 'legacy_native_tail'; observedAt: Date; id: string };

type CalendarDayBucket = { day: string; count: number };

type CachedCalendarHistory = {
  sig: string;
  days: CalendarDayBucket[];
  hasEarlier: boolean;
};

const EXCLUDE_RATING_ONLY_CHANGE = sql`${scoreChanges.changedFields} <> ARRAY['rating']::text[]`;
const CALENDAR_HISTORY_CACHE_TTL_SECONDS = 24 * 60 * 60;
const CALENDAR_SPLIT_SAFETY_MS = 60_000;

const ZONED_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function getZonedFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = ZONED_FORMATTERS.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    if (ZONED_FORMATTERS.size < 128) {
      ZONED_FORMATTERS.set(timeZone, fmt);
    }
  }
  return fmt;
}

function getZonedParts(date: Date, timeZone: string) {
  const parts = getZonedFormatter(timeZone).formatToParts(date);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    const val = Number(part.value);
    if (part.type === 'year') {
      year = val;
    } else if (part.type === 'month') {
      month = val;
    } else if (part.type === 'day') {
      day = val;
    } else if (part.type === 'hour') {
      hour = val === 24 ? 0 : val;
    } else if (part.type === 'minute') {
      minute = val;
    } else if (part.type === 'second') {
      second = val;
    }
  }
  return { year, month, day, hour, minute, second };
}

function localWallClockToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  timeZone: string,
): Date {
  const targetUtcMs = Date.UTC(year, month - 1, day, hour, 0, 0, 0);
  let guessMs = targetUtcMs;
  for (let i = 0; i < 2; i += 1) {
    const parts = getZonedParts(new Date(guessMs), timeZone);
    const asUtcMs = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
      0,
    );
    const diffMs = targetUtcMs - asUtcMs;
    if (diffMs === 0) {
      break;
    }
    guessMs += diffMs;
  }
  return new Date(guessMs);
}

function resolveCalendarImmutableSplit(
  now: Date,
  timeZone: string,
  dayStartHour: number,
): Date {
  const local = getZonedParts(now, timeZone);
  const logicalDayOffset = local.hour < dayStartHour ? -1 : 0;
  let split = localWallClockToUtc(
    local.year,
    local.month,
    local.day + logicalDayOffset,
    dayStartHour,
    timeZone,
  );
  // Keep a 60s safety margin after a day rollover so slight clock skew across
  // replicas never freezes an in-flight previous-day write into the cache.
  if (now.getTime() - split.getTime() < CALENDAR_SPLIT_SAFETY_MS) {
    split = localWallClockToUtc(
      local.year,
      local.month,
      local.day + logicalDayOffset - 1,
      dayStartHour,
      timeZone,
    );
  }
  if (split.getTime() > now.getTime()) {
    return new Date(now.getTime() - CALENDAR_SPLIT_SAFETY_MS);
  }
  return split;
}

function isCachedCalendarHistory(
  value: unknown,
): value is CachedCalendarHistory {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const obj = value as Partial<CachedCalendarHistory>;
  return (
    typeof obj.sig === 'string' &&
    typeof obj.hasEarlier === 'boolean' &&
    Array.isArray(obj.days)
  );
}

function mergeCalendarDays(
  a: readonly CalendarDayBucket[],
  b: readonly CalendarDayBucket[],
): CalendarDayBucket[] {
  if (b.length === 0) {
    return a.map((row) => ({ day: row.day, count: Number(row.count) }));
  }
  if (a.length === 0) {
    return b.map((row) => ({ day: row.day, count: Number(row.count) }));
  }
  const totals = new Map<string, number>();
  for (const row of a) {
    totals.set(row.day, (totals.get(row.day) ?? 0) + Number(row.count));
  }
  for (const row of b) {
    totals.set(row.day, (totals.get(row.day) ?? 0) + Number(row.count));
  }
  return [...totals.entries()]
    .sort(([left], [right]) => right.localeCompare(left))
    .map(([day, count]) => ({ day, count }));
}

@Injectable()
export class ScoreChangeHistoryService {
  private readonly logger = new Logger(ScoreChangeHistoryService.name);

  constructor(
    private readonly pg: PgService,
    @Optional() private readonly redis?: RedisService,
  ) {}

  async distinctFriendCodesObservedBetween(
    start: Date,
    end: Date,
  ): Promise<string[]> {
    const rows = await this.pg.db
      .selectDistinct({ friendCode: scoreChanges.friendCode })
      .from(scoreChanges)
      .where(
        and(
          gte(scoreChanges.observedAt, start),
          lt(scoreChanges.observedAt, end),
        ),
      );
    return rows.map((row) => row.friendCode);
  }

  async listRawObservedBetween(
    friendCode: string,
    start: Date,
    end: Date,
  ): Promise<ScoreChangeRow[]> {
    return this.pg.db
      .select()
      .from(scoreChanges)
      .where(
        and(
          eq(scoreChanges.friendCode, friendCode),
          gte(scoreChanges.observedAt, start),
          lt(scoreChanges.observedAt, end),
          EXCLUDE_RATING_ONLY_CHANGE,
        ),
      )
      .orderBy(
        descNullsLast(scoreChanges.observedAt),
        descNullsLast(scoreChanges.id),
      );
  }

  async listForUser(
    friendCode: string,
    query: ScoreChangeHistoryQuery,
  ): Promise<ScoreChangeHistoryResponse> {
    const cursor = query.cursor ? this.decodeCursor(query.cursor) : null;
    const predicates = [
      eq(scoreChanges.friendCode, friendCode),
      eq(scoreChanges.musicId, query.musicId),
      eq(scoreChanges.chartIndex, query.chartIndex),
      eq(scoreChanges.type, query.type),
      EXCLUDE_RATING_ONLY_CHANGE,
    ];

    if (cursor) {
      // Include lte(observedAt, cursor.observedAt) so PG partition pruning skips
      // all monthly partitions strictly newer than the cursor timestamp.
      predicates.push(lte(scoreChanges.observedAt, cursor.observedAt));
      predicates.push(this.buildCursorPredicate(cursor));
    }

    const orderByClauses =
      cursor?.kind === 'legacy'
        ? [
            descNullsLast(scoreChanges.observedAt),
            sql`CASE WHEN ${scoreChanges.observedAt} = ${cursor.observedAt} THEN ${scoreChanges.legacyObjectId} END DESC NULLS LAST`,
            descNullsLast(scoreChanges.id),
          ]
        : [
            descNullsLast(scoreChanges.observedAt),
            descNullsLast(scoreChanges.id),
          ];

    const rows = await this.pg.db
      .select()
      .from(scoreChanges)
      .where(and(...predicates))
      .orderBy(...orderByClauses)
      .limit(query.limit + 1);

    const hasMore = rows.length > query.limit;
    const page = hasMore ? rows.slice(0, query.limit) : rows;
    const last = page.at(-1);

    return {
      items: page.map((row) => this.toResponse(row)),
      nextCursor: hasMore && last ? this.encodeNextCursor(cursor, last) : null,
    };
  }

  private buildCursorPredicate(cursor: HistoryCursor) {
    if (cursor.kind === 'legacy') {
      return or(
        lt(scoreChanges.observedAt, cursor.observedAt),
        and(
          eq(scoreChanges.observedAt, cursor.observedAt),
          or(
            lt(scoreChanges.legacyObjectId, cursor.objectId),
            isNull(scoreChanges.legacyObjectId),
          ),
        ),
      )!;
    }
    if (cursor.kind === 'legacy_native_tail') {
      return or(
        lt(scoreChanges.observedAt, cursor.observedAt),
        and(
          eq(scoreChanges.observedAt, cursor.observedAt),
          isNull(scoreChanges.legacyObjectId),
          lt(scoreChanges.id, cursor.id),
        ),
      )!;
    }
    return or(
      lt(scoreChanges.observedAt, cursor.observedAt),
      and(
        eq(scoreChanges.observedAt, cursor.observedAt),
        lt(scoreChanges.id, cursor.id),
      ),
    )!;
  }

  private encodeNextCursor(
    cursor: HistoryCursor | null,
    last: ScoreChangeRow,
  ): string {
    const stillAtCursorMs =
      cursor !== null &&
      new Date(last.observedAt).getTime() === cursor.observedAt.getTime();
    if (cursor?.kind === 'legacy' && stillAtCursorMs) {
      return last.legacyObjectId
        ? this.encodeLegacyCursor(last)
        : this.encodeLegacyNativeTailCursor(last);
    }
    if (cursor?.kind === 'legacy_native_tail' && stillAtCursorMs) {
      return this.encodeLegacyNativeTailCursor(last);
    }
    return this.encodeCursor(last);
  }

  async listFeedForUser(
    friendCode: string,
    query: ScoreHistoryFeedQuery,
  ): Promise<ScoreHistoryFeedResponse> {
    const start = new Date(query.start);
    const end = new Date(query.end);

    const [rows, earlier] = await Promise.all([
      this.listRawObservedBetween(friendCode, start, end),
      this.pg.db
        .select({ id: scoreChanges.id })
        .from(scoreChanges)
        .where(
          and(
            eq(scoreChanges.friendCode, friendCode),
            lt(scoreChanges.observedAt, start),
            EXCLUDE_RATING_ONLY_CHANGE,
          ),
        )
        .limit(1),
    ]);

    return {
      items: rows.map((row) => this.toResponse(row)),
      hasEarlier: earlier.length > 0,
    };
  }

  async getCalendarForUser(
    friendCode: string,
    query: ScoreHistoryCalendarQuery,
  ): Promise<ScoreHistoryCalendarResponse> {
    this.assertTimeZone(query.timeZone);
    const from = new Date(query.from);
    const to = new Date(query.to);

    if (!this.redis) {
      const [days, hasEarlier] = await Promise.all([
        this.queryCalendarBuckets(
          friendCode,
          from,
          to,
          query.timeZone,
          query.dayStartHour,
        ),
        this.queryHasEarlier(friendCode, from),
      ]);
      return { days, hasEarlier };
    }

    const splitAt = resolveCalendarImmutableSplit(
      new Date(),
      query.timeZone,
      query.dayStartHour,
    );
    // Query only covers today/future — tiny live range, no historical cache needed.
    if (from.getTime() >= splitAt.getTime()) {
      const [days, hasEarlier] = await Promise.all([
        this.queryCalendarBuckets(
          friendCode,
          from,
          to,
          query.timeZone,
          query.dayStartHour,
        ),
        this.queryHasEarlier(friendCode, from),
      ]);
      return { days, hasEarlier };
    }

    const histEnd = to.getTime() <= splitAt.getTime() ? to : splitAt;
    const hasLiveTail = to.getTime() > splitAt.getTime();
    const sig = `${from.getTime()}:${histEnd.getTime()}:${query.timeZone}:${query.dayStartHour}`;
    const cacheKey = this.calendarCacheKey(friendCode);

    const cached = await this.readCalendarHistoryCacheBestEffort(cacheKey, sig);
    if (cached) {
      if (!hasLiveTail) {
        return {
          days: cached.days.map((row) => ({
            day: row.day,
            count: Number(row.count),
          })),
          hasEarlier: cached.hasEarlier,
        };
      }
      const liveDays = await this.queryCalendarBuckets(
        friendCode,
        splitAt,
        to,
        query.timeZone,
        query.dayStartHour,
      );
      return {
        days: mergeCalendarDays(cached.days, liveDays),
        hasEarlier: cached.hasEarlier,
      };
    }

    const [histDays, hasEarlier, liveDays] = await Promise.all([
      this.queryCalendarBuckets(
        friendCode,
        from,
        histEnd,
        query.timeZone,
        query.dayStartHour,
      ),
      this.queryHasEarlier(friendCode, from),
      hasLiveTail
        ? this.queryCalendarBuckets(
            friendCode,
            splitAt,
            to,
            query.timeZone,
            query.dayStartHour,
          )
        : Promise.resolve<CalendarDayBucket[]>([]),
    ]);

    await this.writeCalendarHistoryCacheBestEffort(cacheKey, {
      sig,
      days: histDays,
      hasEarlier,
    });

    return {
      days: mergeCalendarDays(histDays, liveDays),
      hasEarlier,
    };
  }

  async invalidateCalendarCache(friendCode: string): Promise<void> {
    if (!this.redis) {
      return;
    }
    try {
      await this.redis.del(this.calendarCacheKey(friendCode));
    } catch (error) {
      this.logger.warn(
        `Failed to invalidate calendar cache for ${friendCode}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private calendarCacheKey(friendCode: string): string {
    return this.redis
      ? this.redis.key(`score-history:cal:${friendCode}`)
      : `score-history:cal:${friendCode}`;
  }

  private async readCalendarHistoryCacheBestEffort(
    cacheKey: string,
    expectedSig: string,
  ): Promise<CachedCalendarHistory | null> {
    if (!this.redis) {
      return null;
    }
    try {
      const stored = await this.redis.getJson<unknown>(cacheKey);
      if (isCachedCalendarHistory(stored) && stored.sig === expectedSig) {
        return stored;
      }
      return null;
    } catch (error) {
      this.logger.warn(
        `Calendar cache read failed (${cacheKey}): ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private async writeCalendarHistoryCacheBestEffort(
    cacheKey: string,
    payload: CachedCalendarHistory,
  ): Promise<void> {
    if (!this.redis) {
      return;
    }
    try {
      await this.redis.setJson(cacheKey, payload, {
        ttlSeconds: CALENDAR_HISTORY_CACHE_TTL_SECONDS,
      });
    } catch (error) {
      this.logger.warn(
        `Calendar cache write failed (${cacheKey}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async queryCalendarBuckets(
    friendCode: string,
    from: Date,
    to: Date,
    timeZone: string,
    dayStartHour: number,
  ): Promise<CalendarDayBucket[]> {
    const days = await this.pg.query<{ day: string; count: number }>(
      `SELECT
         to_char((observed_at AT TIME ZONE $4) - make_interval(hours => $5::int), 'YYYY-MM-DD') AS day,
         count(*)::int AS count
       FROM score_changes
       WHERE friend_code = $1
         AND observed_at >= $2
         AND observed_at < $3
         AND changed_fields <> ARRAY['rating']::text[]
       GROUP BY 1
       ORDER BY 1 DESC`,
      [friendCode, from, to, timeZone, dayStartHour],
    );
    return days.map((row) => ({ day: row.day, count: Number(row.count) }));
  }

  private async queryHasEarlier(
    friendCode: string,
    before: Date,
  ): Promise<boolean> {
    const earlier = await this.pg.db
      .select({ id: scoreChanges.id })
      .from(scoreChanges)
      .where(
        and(
          eq(scoreChanges.friendCode, friendCode),
          lt(scoreChanges.observedAt, before),
          EXCLUDE_RATING_ONLY_CHANGE,
        ),
      )
      .limit(1);
    return earlier.length > 0;
  }

  private toResponse(row: ScoreChangeRow): ScoreChange {
    return {
      id: row.id,
      observedAt: new Date(row.observedAt).toISOString(),
      sourceType: row.sourceType,
      beforeScoreVersion: row.beforeScoreVersion ?? null,
      afterScoreVersion: row.afterScoreVersion,
      musicId: row.musicId,
      chartIndex: row.chartIndex,
      type: row.type,
      before: row.before ?? {},
      after: row.after ?? {},
      changedFields: row.changedFields ?? [],
      achievementDelta: row.achievementDelta ?? null,
      dxScoreDelta: row.dxScoreDelta ?? null,
      ratingDelta: row.ratingDelta ?? null,
      fcRankDelta: row.fcRankDelta ?? null,
      fsRankDelta: row.fsRankDelta ?? null,
    };
  }

  private encodeCursor(row: ScoreChangeRow): string {
    return Buffer.from(
      JSON.stringify({
        observedAt: new Date(row.observedAt).toISOString(),
        id: row.id,
      }),
      'utf8',
    ).toString('base64url');
  }

  private encodeLegacyCursor(row: ScoreChangeRow): string {
    return Buffer.from(
      JSON.stringify({
        observedAt: new Date(row.observedAt).toISOString(),
        objectId: row.legacyObjectId,
      }),
      'utf8',
    ).toString('base64url');
  }

  private encodeLegacyNativeTailCursor(row: ScoreChangeRow): string {
    return Buffer.from(
      JSON.stringify({
        observedAt: new Date(row.observedAt).toISOString(),
        id: row.id,
        phase: 'legacy_native_tail',
      }),
      'utf8',
    ).toString('base64url');
  }

  private decodeCursor(raw: string): HistoryCursor {
    let value: unknown;
    try {
      value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    } catch {
      throw this.invalidCursor();
    }

    if (
      !value ||
      typeof value !== 'object' ||
      !('observedAt' in value) ||
      typeof value.observedAt !== 'string'
    ) {
      throw this.invalidCursor();
    }

    const observedAt = new Date(value.observedAt);
    if (!Number.isFinite(observedAt.getTime())) {
      throw this.invalidCursor();
    }

    if ('id' in value && typeof value.id === 'string' && value.id.length > 0) {
      if ('phase' in value && value.phase !== undefined) {
        if (value.phase === 'legacy_native_tail') {
          return {
            kind: 'legacy_native_tail',
            observedAt,
            id: value.id,
          };
        }
        throw this.invalidCursor();
      }
      return {
        kind: 'pg',
        observedAt,
        id: value.id,
      };
    }

    if ('objectId' in value && isEntityId(value.objectId)) {
      return {
        kind: 'legacy',
        observedAt,
        objectId: value.objectId,
      };
    }

    throw this.invalidCursor();
  }

  private invalidCursor(): BadRequestException {
    return new BadRequestException({
      code: 'INVALID_SCORE_CHANGE_CURSOR',
      message: 'Invalid score change history cursor',
    });
  }

  private assertTimeZone(timeZone: string): void {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date(0));
    } catch {
      throw new BadRequestException({
        code: 'INVALID_TIME_ZONE',
        message: 'Invalid browser time zone',
      });
    }
  }
}
