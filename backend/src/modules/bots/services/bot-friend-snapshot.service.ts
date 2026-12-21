import { Injectable } from '@nestjs/common';
import { and, eq, gte, inArray, sql } from 'drizzle-orm';

import { PgService } from '../../../common/pg/pg.service';
import { botStatuses } from '../../../common/pg/schema';

export interface BotFriendRow {
  friendCode: string;
  userName: string | null;
  rating: number | null;
  awakeningCount?: number | null;
}

@Injectable()
export class BotFriendSnapshotService {
  constructor(private readonly pg: PgService) {}

  /** Full-overwrite per bot. Workers call this when they have a friend list. */
  async report(
    botFriendCode: string,
    friends: BotFriendRow[],
    updatedAt = new Date(),
  ): Promise<boolean> {
    const applied = await this.pg.db
      .insert(botStatuses)
      .values({
        friendCode: botFriendCode,
        available: true,
        lastReportedAt: updatedAt,
        friends,
        friendCount: friends.length,
        friendsUpdatedAt: updatedAt,
        friendsSnapshotUpdatedAt: updatedAt,
      })
      .onConflictDoUpdate({
        target: botStatuses.friendCode,
        set: {
          friends,
          friendCount: sql`CASE
            WHEN ${botStatuses.friendsUpdatedAt} IS NULL
              OR excluded.friends_updated_at >= ${botStatuses.friendsUpdatedAt}
            THEN excluded.friend_count
            ELSE ${botStatuses.friendCount}
          END`,
          friendsUpdatedAt: sql`GREATEST(excluded.friends_updated_at, ${botStatuses.friendsUpdatedAt})`,
          friendsSnapshotUpdatedAt: updatedAt,
        },
        setWhere: sql`${botStatuses.friendsSnapshotUpdatedAt} IS NULL OR excluded.friends_snapshot_updated_at >= ${botStatuses.friendsSnapshotUpdatedAt}`,
      })
      .returning({ friendCode: botStatuses.friendCode });
    return applied.length > 0;
  }

  async get(botFriendCode: string): Promise<{
    botFriendCode: string;
    friends: BotFriendRow[];
    updatedAt: Date | null;
  } | null> {
    const [row] = await this.pg.db
      .select({
        friendCode: botStatuses.friendCode,
        friends: botStatuses.friends,
        friendsSnapshotUpdatedAt: botStatuses.friendsSnapshotUpdatedAt,
      })
      .from(botStatuses)
      .where(eq(botStatuses.friendCode, botFriendCode))
      .limit(1);
    if (!row) {
      return null;
    }
    return {
      botFriendCode: row.friendCode,
      friends: row.friends ?? [],
      updatedAt: row.friendsSnapshotUpdatedAt ?? null,
    };
  }

  async hasFriend(botFriendCode: string, friendCode: string): Promise<boolean> {
    const [row] = await this.pg.db
      .select({ friendCode: botStatuses.friendCode })
      .from(botStatuses)
      .where(
        and(
          eq(botStatuses.friendCode, botFriendCode),
          sql`${botStatuses.friends} @> ${JSON.stringify([{ friendCode }])}::jsonb`,
        ),
      )
      .limit(1);
    return !!row;
  }

  async findBotHavingFriend(
    friendCode: string,
    botFriendCodes: string[],
  ): Promise<string | null> {
    if (botFriendCodes.length === 0) {
      return null;
    }

    const rows = await this.pg.db
      .select({ friendCode: botStatuses.friendCode })
      .from(botStatuses)
      .where(
        and(
          inArray(botStatuses.friendCode, botFriendCodes),
          sql`${botStatuses.friends} @> ${JSON.stringify([{ friendCode }])}::jsonb`,
        ),
      );
    const hits = new Set(rows.map((d) => d.friendCode));
    return (
      botFriendCodes.find((botFriendCode) => hits.has(botFriendCode)) ?? null
    );
  }

  async findFreshBotHavingFriend(
    friendCode: string,
    botFriendCodes: string[],
    freshAfter: Date,
  ): Promise<string | null> {
    if (botFriendCodes.length === 0) {
      return null;
    }
    const rows = await this.pg.db
      .select({ friendCode: botStatuses.friendCode })
      .from(botStatuses)
      .where(
        and(
          inArray(botStatuses.friendCode, botFriendCodes),
          gte(botStatuses.friendsSnapshotUpdatedAt, freshAfter),
          sql`${botStatuses.friends} @> ${JSON.stringify([{ friendCode }])}::jsonb`,
        ),
      );
    const hits = new Set(rows.map((doc) => doc.friendCode));
    return botFriendCodes.find((code) => hits.has(code)) ?? null;
  }

  /**
   * Look up a friend by (userName, rating) inside one bot's snapshot.
   * Used by QR-login to translate (cabinet displayName, computed b50)
   * back to friendCode.
   *
   * - 'not_found': no row matches both fields exactly
   * - 'ambiguous': multiple rows match (rare; same-name + same-rating)
   * - { friendCode }: unique match
   */
  async findFriendByNameRating(
    botFriendCode: string,
    userName: string,
    rating: number,
  ): Promise<
    | { kind: 'found'; friendCode: string }
    | { kind: 'not_found' }
    | { kind: 'ambiguous'; matches: number }
  > {
    const snap = await this.get(botFriendCode);
    if (!snap) {
      return { kind: 'not_found' };
    }
    const matches = snap.friends.filter(
      (f) => f.userName === userName && f.rating === rating,
    );
    if (matches.length === 0) {
      return { kind: 'not_found' };
    }
    if (matches.length > 1) {
      return { kind: 'ambiguous', matches: matches.length };
    }
    return { kind: 'found', friendCode: matches[0].friendCode };
  }
}
