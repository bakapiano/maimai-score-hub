import { BadRequestException, Injectable } from '@nestjs/common';
import { and, asc, eq, gte, isNull, lt, lte, or, sql } from 'drizzle-orm';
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

type HistoryCursor =
  | { kind: 'pg'; observedAt: Date; id: string }
  | { kind: 'legacy'; observedAt: Date; objectId: string }
  | { kind: 'legacy_native_tail'; observedAt: Date; id: string };
export type ChangedScoreChartsByFriend = {
  friendCode: string;
  musicIds: string[];
};

const EXCLUDE_RATING_ONLY_CHANGE = sql`${scoreChanges.changedFields} <> ARRAY['rating']::text[]`;

@Injectable()
export class ScoreChangeHistoryService {
  constructor(private readonly pg: PgService) {}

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

  async changedScoreChartsByFriendBetween(
    start: Date,
    end: Date,
  ): Promise<ChangedScoreChartsByFriend[]> {
    const rows = await this.pg.db
      .selectDistinct({
        friendCode: scoreChanges.friendCode,
        musicId: scoreChanges.musicId,
        chartIndex: scoreChanges.chartIndex,
      })
      .from(scoreChanges)
      .where(
        and(
          gte(scoreChanges.observedAt, start),
          lt(scoreChanges.observedAt, end),
          sql`${scoreChanges.changedFields} && ARRAY['score', 'dxScore']::text[]`,
        ),
      )
      .orderBy(
        asc(scoreChanges.friendCode),
        asc(scoreChanges.musicId),
        asc(scoreChanges.chartIndex),
      );

    const grouped = new Map<string, string[]>();
    for (const row of rows) {
      const ids = grouped.get(row.friendCode) ?? [];
      ids.push(`${row.musicId}_${row.chartIndex === 10 ? 0 : row.chartIndex}`);
      grouped.set(row.friendCode, ids);
    }
    return [...grouped].map(([friendCode, musicIds]) => ({
      friendCode,
      musicIds,
    }));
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

    const [days, earlier] = await Promise.all([
      this.pg.query<{ day: string; count: number }>(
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
        [friendCode, from, to, query.timeZone, query.dayStartHour],
      ),
      this.pg.db
        .select({ id: scoreChanges.id })
        .from(scoreChanges)
        .where(
          and(
            eq(scoreChanges.friendCode, friendCode),
            lt(scoreChanges.observedAt, from),
            EXCLUDE_RATING_ONLY_CHANGE,
          ),
        )
        .limit(1),
    ]);

    return {
      days: days.map((row) => ({ day: row.day, count: Number(row.count) })),
      hasEarlier: earlier.length > 0,
    };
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
