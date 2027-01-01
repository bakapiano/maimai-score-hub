import { Injectable, Logger } from '@nestjs/common';
import { and, eq, gt, inArray, lt, lte, notInArray, sql } from 'drizzle-orm';

import { PgService } from '../../../common/pg/pg.service';
import {
  botFriendshipLeases,
  botFriendships,
  users,
  type BotFriendshipKind,
  type BotFriendshipRow,
} from '../../../common/pg/schema';

/** Idle keep-alive TTL for cabinet-bound temporary friendships (re-addable via SDGB). */
export const CABINET_TEMP_IDLE_TTL_MS = 4 * 60_000;
/** Idle keep-alive TTL for unbound manual friendships (must be kept for 7 days). */
export const MANUAL_IDLE_TTL_MS = 7 * 24 * 60 * 60_000;
/** Soft pool cap per bot; idle connections above this watermark are evicted LRU. */
export const FRIEND_POOL_SOFT_LIMIT = 35;
/** Stale evicting fence recovery window if a worker crashes mid-removeFriend. */
export const EVICTING_STALE_MS = 2 * 60_000;
/** Grace window for in-flight addRival transitions before eviction may touch them. */
export const ADDING_GRACE_MS = 90_000;
/** Default lease safety TTL so crashed jobs never pin a slot forever. */
export const DEFAULT_LEASE_TTL_MS = 10 * 60_000;

export interface PoolObservedFriend {
  friendCode: string;
  userName?: string | null;
}

export interface PoolUserActivity {
  friendCode: string;
  cabinetUserId: number | null;
  lastActiveAt: Date | null;
}

export interface SelectPoolEvictionsInput {
  observedFriends: ReadonlyArray<PoolObservedFriend>;
  rowsByFriendCode: ReadonlyMap<string, BotFriendshipRow>;
  leasedFriendCodes: ReadonlySet<string>;
  protectedRivalNames: ReadonlySet<string>;
  userActivityMap: ReadonlyMap<string, PoolUserActivity>;
  softLimit?: number;
  nowMs?: number;
}

export function getIdleTtlMs(kind: BotFriendshipKind): number {
  return kind === 'cabinet_temp'
    ? CABINET_TEMP_IDLE_TTL_MS
    : MANUAL_IDLE_TTL_MS;
}

function normalizeRivalName(name: string | null | undefined): string | null {
  const trimmed = name?.trim();
  return trimmed ? trimmed : null;
}

function resolveEffectiveKind(
  row: BotFriendshipRow | undefined,
  user: PoolUserActivity | undefined,
): BotFriendshipKind {
  if (user) {
    return user.cabinetUserId !== null ? 'cabinet_temp' : 'manual';
  }
  return row?.kind ?? 'cabinet_temp';
}

function isProtectedFriend(
  friend: PoolObservedFriend,
  row: BotFriendshipRow | undefined,
  leasedFriendCodes: ReadonlySet<string>,
  protectedRivalNames: ReadonlySet<string>,
  nowMs: number,
): boolean {
  if (leasedFriendCodes.has(friend.friendCode)) {
    return true;
  }
  const normalizedName = normalizeRivalName(friend.userName);
  if (normalizedName && protectedRivalNames.has(normalizedName)) {
    return true;
  }
  if (
    row?.state === 'adding' &&
    nowMs - row.updatedAt.getTime() < ADDING_GRACE_MS
  ) {
    return true;
  }
  return false;
}

function isBaseEvictable(
  row: BotFriendshipRow | undefined,
  user: PoolUserActivity | undefined,
  nowMs: number,
): boolean {
  if (!user) {
    return true;
  }
  const kind = resolveEffectiveKind(row, user);
  const cooldownMs = row?.cooldownUntil?.getTime() ?? null;
  if (kind === 'cabinet_temp') {
    return cooldownMs === null || cooldownMs <= nowMs;
  }
  if (cooldownMs !== null && cooldownMs > nowMs) {
    return false;
  }
  if (!user.lastActiveAt) {
    return true;
  }
  return nowMs - user.lastActiveAt.getTime() > MANUAL_IDLE_TTL_MS;
}

/**
 * Pure pool eviction selector:
 * 1. Never evicts leased friends, active QR-login rival names, or fresh `adding` rows.
 * 2. Evicts unknown users, expired `cabinet_temp` (>4m idle), and inactive `manual` (>7d).
 * 3. If remaining active friends still exceed `softLimit`, evicts idle connections LRU
 *    with `cabinet_temp` reclaimed before `manual`.
 */
export function selectPoolEvictions(input: SelectPoolEvictionsInput): string[] {
  const {
    observedFriends,
    rowsByFriendCode,
    leasedFriendCodes,
    protectedRivalNames,
    userActivityMap,
    softLimit = FRIEND_POOL_SOFT_LIMIT,
    nowMs = Date.now(),
  } = input;

  const removals = new Set<string>();
  const retainedCandidates: Array<{
    friendCode: string;
    kindPriority: number;
    lruMs: number;
  }> = [];

  for (const friend of observedFriends) {
    const row = rowsByFriendCode.get(friend.friendCode);
    if (
      isProtectedFriend(
        friend,
        row,
        leasedFriendCodes,
        protectedRivalNames,
        nowMs,
      )
    ) {
      continue;
    }
    const user = userActivityMap.get(friend.friendCode);
    if (isBaseEvictable(row, user, nowMs)) {
      removals.add(friend.friendCode);
      continue;
    }
    const kind = resolveEffectiveKind(row, user);
    const lruMs =
      row?.lastUsedAt?.getTime() ??
      user?.lastActiveAt?.getTime() ??
      row?.lastConfirmedAt?.getTime() ??
      0;
    retainedCandidates.push({
      friendCode: friend.friendCode,
      kindPriority: kind === 'cabinet_temp' ? 0 : 1,
      lruMs,
    });
  }

  const remainingAfterBase = observedFriends.length - removals.size;
  if (remainingAfterBase > softLimit) {
    const overflow = remainingAfterBase - softLimit;
    retainedCandidates.sort(
      (a, b) => a.kindPriority - b.kindPriority || a.lruMs - b.lruMs,
    );
    for (const candidate of retainedCandidates.slice(0, overflow)) {
      removals.add(candidate.friendCode);
    }
  }

  return observedFriends
    .map((friend) => friend.friendCode)
    .filter((friendCode) => removals.has(friendCode));
}

@Injectable()
export class BotFriendshipPoolService {
  private readonly logger = new Logger(BotFriendshipPoolService.name);

  constructor(private readonly pg: PgService) {}

  /**
   * Atomically borrow an existing `active` pooled friendship on one of the
   * candidate bots. Skips `evicting` / `absent` / `adding` rows so routing can
   * never collide with an in-flight eviction.
   */
  async tryAcquireActiveBot(input: {
    jobId: string;
    userFriendCode: string;
    candidateBotFriendCodes: string[];
    leaseExpiresAt?: Date;
    now?: Date;
  }): Promise<{ botFriendCode: string; kind: BotFriendshipKind } | null> {
    if (input.candidateBotFriendCodes.length === 0) {
      return null;
    }
    const now = input.now ?? new Date();
    const expiresAt =
      input.leaseExpiresAt ?? new Date(now.getTime() + DEFAULT_LEASE_TTL_MS);

    return this.pg.db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(botFriendships)
        .where(
          and(
            eq(botFriendships.userFriendCode, input.userFriendCode),
            inArray(
              botFriendships.botFriendCode,
              input.candidateBotFriendCodes,
            ),
            eq(botFriendships.state, 'active'),
          ),
        )
        .for('update', { skipLocked: true });

      const byBot = new Map(rows.map((row) => [row.botFriendCode, row]));
      const chosenBot = input.candidateBotFriendCodes.find((code) =>
        byBot.has(code),
      );
      if (!chosenBot) {
        return null;
      }
      const chosen = byBot.get(chosenBot)!;

      await tx
        .insert(botFriendshipLeases)
        .values({
          jobId: input.jobId,
          botFriendCode: chosen.botFriendCode,
          userFriendCode: input.userFriendCode,
          leasedAt: now,
          expiresAt,
        })
        .onConflictDoUpdate({
          target: botFriendshipLeases.jobId,
          set: {
            botFriendCode: chosen.botFriendCode,
            userFriendCode: input.userFriendCode,
            leasedAt: now,
            expiresAt,
          },
        });

      await tx
        .update(botFriendships)
        .set({ lastUsedAt: now, updatedAt: now })
        .where(
          and(
            eq(botFriendships.botFriendCode, chosen.botFriendCode),
            eq(botFriendships.userFriendCode, input.userFriendCode),
          ),
        );

      return { botFriendCode: chosen.botFriendCode, kind: chosen.kind };
    });
  }

  /**
   * Acquire or refresh a lease on a specific `(bot, user)` pair and ensure the
   * friendship row exists in `adding` or `active` state.
   */
  async acquireLease(input: {
    jobId: string;
    botFriendCode: string;
    userFriendCode: string;
    kind: BotFriendshipKind;
    targetState?: 'adding' | 'active';
    leaseExpiresAt?: Date;
    now?: Date;
  }): Promise<void> {
    const now = input.now ?? new Date();
    const targetState = input.targetState ?? 'adding';
    const expiresAt =
      input.leaseExpiresAt ?? new Date(now.getTime() + DEFAULT_LEASE_TTL_MS);
    const cooldownUntil = new Date(now.getTime() + getIdleTtlMs(input.kind));

    await this.pg.db.transaction(async (tx) => {
      await tx
        .insert(botFriendships)
        .values({
          botFriendCode: input.botFriendCode,
          userFriendCode: input.userFriendCode,
          kind: input.kind,
          state: targetState,
          cooldownUntil: targetState === 'active' ? cooldownUntil : null,
          lastUsedAt: now,
          lastConfirmedAt: targetState === 'active' ? now : null,
          evictingSince: null,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [botFriendships.botFriendCode, botFriendships.userFriendCode],
          set: {
            kind: input.kind,
            state:
              targetState === 'active'
                ? 'active'
                : sql`CASE WHEN ${botFriendships.state} = 'active' THEN 'active' ELSE 'adding' END`,
            cooldownUntil:
              targetState === 'active'
                ? cooldownUntil
                : botFriendships.cooldownUntil,
            lastUsedAt: now,
            lastConfirmedAt:
              targetState === 'active' ? now : botFriendships.lastConfirmedAt,
            evictingSince: null,
            updatedAt: now,
          },
        });

      await tx
        .insert(botFriendshipLeases)
        .values({
          jobId: input.jobId,
          botFriendCode: input.botFriendCode,
          userFriendCode: input.userFriendCode,
          leasedAt: now,
          expiresAt,
        })
        .onConflictDoUpdate({
          target: botFriendshipLeases.jobId,
          set: {
            botFriendCode: input.botFriendCode,
            userFriendCode: input.userFriendCode,
            leasedAt: now,
            expiresAt,
          },
        });
    });
  }

  async markActive(input: {
    botFriendCode: string;
    userFriendCode: string;
    kind: BotFriendshipKind;
    now?: Date;
  }): Promise<void> {
    const now = input.now ?? new Date();
    const cooldownUntil = new Date(now.getTime() + getIdleTtlMs(input.kind));
    await this.pg.db
      .insert(botFriendships)
      .values({
        botFriendCode: input.botFriendCode,
        userFriendCode: input.userFriendCode,
        kind: input.kind,
        state: 'active',
        cooldownUntil,
        lastUsedAt: now,
        lastConfirmedAt: now,
        evictingSince: null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [botFriendships.botFriendCode, botFriendships.userFriendCode],
        set: {
          kind: input.kind,
          state: 'active',
          cooldownUntil,
          lastUsedAt: now,
          lastConfirmedAt: now,
          evictingSince: null,
          updatedAt: now,
        },
      });
  }

  async markAbsentIfAdding(input: {
    botFriendCode: string;
    userFriendCode: string;
    now?: Date;
  }): Promise<void> {
    const now = input.now ?? new Date();
    await this.pg.db
      .update(botFriendships)
      .set({ state: 'absent', evictingSince: null, updatedAt: now })
      .where(
        and(
          eq(botFriendships.botFriendCode, input.botFriendCode),
          eq(botFriendships.userFriendCode, input.userFriendCode),
          eq(botFriendships.state, 'adding'),
        ),
      );
  }

  async hasFreshActiveFriendship(
    botFriendCode: string,
    userFriendCode: string,
    maxAgeMs: number,
    now = new Date(),
  ): Promise<boolean> {
    const freshAfter = new Date(now.getTime() - maxAgeMs);
    const [row] = await this.pg.db
      .select({ state: botFriendships.state })
      .from(botFriendships)
      .where(
        and(
          eq(botFriendships.botFriendCode, botFriendCode),
          eq(botFriendships.userFriendCode, userFriendCode),
          eq(botFriendships.state, 'active'),
          gt(botFriendships.lastConfirmedAt, freshAfter),
        ),
      )
      .limit(1);
    return !!row;
  }

  /**
   * Release a job's lease and extend the pooled connection's idle cooldown
   * (`cabinet_temp`: +4m, `manual`: +7d) without deleting the friendship.
   */
  async releaseLease(
    jobId: string,
    options: { markConfirmed?: boolean; now?: Date } = {},
  ): Promise<void> {
    const now = options.now ?? new Date();
    await this.pg.db.transaction(async (tx) => {
      const deleted = await tx
        .delete(botFriendshipLeases)
        .where(eq(botFriendshipLeases.jobId, jobId))
        .returning({
          botFriendCode: botFriendshipLeases.botFriendCode,
          userFriendCode: botFriendshipLeases.userFriendCode,
        });
      const lease = deleted[0];
      if (!lease) {
        return;
      }
      const [row] = await tx
        .select()
        .from(botFriendships)
        .where(
          and(
            eq(botFriendships.botFriendCode, lease.botFriendCode),
            eq(botFriendships.userFriendCode, lease.userFriendCode),
          ),
        )
        .limit(1);
      if (!row) {
        return;
      }
      if (
        row.state === 'active' ||
        (options.markConfirmed && row.state === 'adding')
      ) {
        const cooldownUntil = new Date(now.getTime() + getIdleTtlMs(row.kind));
        await tx
          .update(botFriendships)
          .set({
            state: 'active',
            lastUsedAt: now,
            cooldownUntil,
            lastConfirmedAt: options.markConfirmed ? now : row.lastConfirmedAt,
            updatedAt: now,
          })
          .where(
            and(
              eq(botFriendships.botFriendCode, lease.botFriendCode),
              eq(botFriendships.userFriendCode, lease.userFriendCode),
            ),
          );
      }
    });
  }

  /**
   * Reconcile pool state against an authoritative DXNet friend list snapshot.
   * Respects in-flight `evicting` fences (only recovering stale evictions >2m).
   */
  async syncSnapshot(
    botFriendCode: string,
    friends: ReadonlyArray<{ friendCode: string }>,
    observedAt = new Date(),
  ): Promise<void> {
    const friendCodes = [...new Set(friends.map((f) => f.friendCode))];
    const userActivityMap = await this.loadUserActivityMap(friendCodes);
    const staleEvictingCutoff = new Date(
      observedAt.getTime() - EVICTING_STALE_MS,
    );

    await this.pg.db.transaction(async (tx) => {
      if (friendCodes.length > 0) {
        const values = friendCodes.map((userFriendCode) => {
          const user = userActivityMap.get(userFriendCode);
          const kind: BotFriendshipKind =
            user && user.cabinetUserId === null ? 'manual' : 'cabinet_temp';
          return {
            botFriendCode,
            userFriendCode,
            kind,
            state: 'active' as const,
            cooldownUntil: new Date(observedAt.getTime() + getIdleTtlMs(kind)),
            lastUsedAt: observedAt,
            lastConfirmedAt: observedAt,
            evictingSince: null,
            createdAt: observedAt,
            updatedAt: observedAt,
          };
        });
        await tx
          .insert(botFriendships)
          .values(values)
          .onConflictDoUpdate({
            target: [
              botFriendships.botFriendCode,
              botFriendships.userFriendCode,
            ],
            set: {
              kind: sql`excluded.kind`,
              state: sql`CASE
                WHEN ${botFriendships.state} = 'evicting'
                  AND (${botFriendships.evictingSince} IS NULL OR ${botFriendships.evictingSince} > ${staleEvictingCutoff})
                THEN 'evicting'
                ELSE 'active'
              END`,
              cooldownUntil: sql`CASE
                WHEN ${botFriendships.state} IN ('absent', 'adding')
                THEN excluded.cooldown_until
                ELSE COALESCE(${botFriendships.cooldownUntil}, excluded.cooldown_until)
              END`,
              lastConfirmedAt: sql`GREATEST(excluded.last_confirmed_at, COALESCE(${botFriendships.lastConfirmedAt}, excluded.last_confirmed_at))`,
              evictingSince: sql`CASE
                WHEN ${botFriendships.state} = 'evicting'
                  AND (${botFriendships.evictingSince} IS NULL OR ${botFriendships.evictingSince} > ${staleEvictingCutoff})
                THEN ${botFriendships.evictingSince}
                ELSE NULL
              END`,
              updatedAt: observedAt,
            },
          });
      }

      const missingFilter =
        friendCodes.length > 0
          ? notInArray(botFriendships.userFriendCode, friendCodes)
          : sql`true`;
      await tx
        .update(botFriendships)
        .set({
          state: 'absent',
          evictingSince: null,
          updatedAt: observedAt,
        })
        .where(
          and(
            eq(botFriendships.botFriendCode, botFriendCode),
            missingFilter,
            inArray(botFriendships.state, ['active', 'evicting']),
            sql`((${botFriendships.state} = 'evicting' AND (${botFriendships.evictingSince} IS NULL OR ${botFriendships.evictingSince} <= ${observedAt})) OR (${botFriendships.state} = 'active' AND (${botFriendships.lastConfirmedAt} IS NULL OR ${botFriendships.lastConfirmedAt} < ${observedAt})))`,
          ),
        );
    });
  }

  /**
   * Two-phase eviction phase 1 (CAS): atomically fence eligible idle
   * friendships as `evicting` so no new job can borrow them while the worker
   * calls DXNet `removeFriend`.
   */
  async claimEvictions(input: {
    botFriendCode: string;
    observedFriends: ReadonlyArray<PoolObservedFriend>;
    activeJobFriendCodes: ReadonlyArray<string>;
    protectedRivalNames: ReadonlyArray<string>;
    softLimit?: number;
    now?: Date;
  }): Promise<{ evictFriendCodes: string[] }> {
    const now = input.now ?? new Date();
    const observedCodes = [
      ...new Set(input.observedFriends.map((friend) => friend.friendCode)),
    ];
    if (observedCodes.length === 0) {
      return { evictFriendCodes: [] };
    }

    const userActivityMap = await this.loadUserActivityMap(observedCodes);
    const protectedRivalSet = new Set(
      input.protectedRivalNames
        .map((name) => normalizeRivalName(name))
        .filter((name): name is string => Boolean(name)),
    );
    const staleEvictingCutoff = new Date(now.getTime() - EVICTING_STALE_MS);

    return this.pg.db.transaction(async (tx) => {
      await tx
        .delete(botFriendshipLeases)
        .where(
          and(
            eq(botFriendshipLeases.botFriendCode, input.botFriendCode),
            lte(botFriendshipLeases.expiresAt, now),
          ),
        );

      // Heal any stale `evicting` rows left behind by a crashed worker.
      await tx
        .update(botFriendships)
        .set({ state: 'active', evictingSince: null, updatedAt: now })
        .where(
          and(
            eq(botFriendships.botFriendCode, input.botFriendCode),
            eq(botFriendships.state, 'evicting'),
            lt(botFriendships.evictingSince, staleEvictingCutoff),
          ),
        );

      // Seed missing observed friends so pre-migration rows participate in CAS.
      await this.seedObservedFriendsInTx(
        tx,
        input.botFriendCode,
        observedCodes,
        userActivityMap,
        now,
      );

      const [activeLeases, lockedRows] = await Promise.all([
        tx
          .select({ userFriendCode: botFriendshipLeases.userFriendCode })
          .from(botFriendshipLeases)
          .where(
            and(
              eq(botFriendshipLeases.botFriendCode, input.botFriendCode),
              gt(botFriendshipLeases.expiresAt, now),
            ),
          ),
        tx
          .select()
          .from(botFriendships)
          .where(
            and(
              eq(botFriendships.botFriendCode, input.botFriendCode),
              inArray(botFriendships.userFriendCode, observedCodes),
              inArray(botFriendships.state, ['active', 'adding']),
            ),
          )
          .for('update', { skipLocked: true }),
      ]);

      const leasedFriendCodes = new Set<string>([
        ...input.activeJobFriendCodes,
        ...activeLeases.map((lease) => lease.userFriendCode),
      ]);
      const rowsByFriendCode = new Map(
        lockedRows.map((row) => [row.userFriendCode, row]),
      );
      const lockedObserved = input.observedFriends.filter((friend) =>
        rowsByFriendCode.has(friend.friendCode),
      );

      const candidates = selectPoolEvictions({
        observedFriends: lockedObserved,
        rowsByFriendCode,
        leasedFriendCodes,
        protectedRivalNames: protectedRivalSet,
        userActivityMap,
        softLimit: input.softLimit ?? FRIEND_POOL_SOFT_LIMIT,
        nowMs: now.getTime(),
      });

      if (candidates.length === 0) {
        return { evictFriendCodes: [] };
      }

      const fenced = await tx
        .update(botFriendships)
        .set({ state: 'evicting', evictingSince: now, updatedAt: now })
        .where(
          and(
            eq(botFriendships.botFriendCode, input.botFriendCode),
            inArray(botFriendships.userFriendCode, candidates),
            eq(botFriendships.state, 'active'),
          ),
        )
        .returning({ userFriendCode: botFriendships.userFriendCode });

      const evictFriendCodes = fenced.map((row) => row.userFriendCode);
      if (evictFriendCodes.length > 0) {
        this.logger.log(
          `fenced ${evictFriendCodes.length} friendships for eviction bot=${input.botFriendCode}`,
        );
      }
      return { evictFriendCodes };
    });
  }

  private async seedObservedFriendsInTx(
    tx: Pick<PgService['db'], 'insert'>,
    botFriendCode: string,
    observedCodes: string[],
    userActivityMap: ReadonlyMap<string, PoolUserActivity>,
    now: Date,
  ): Promise<void> {
    await tx
      .insert(botFriendships)
      .values(
        observedCodes.map((userFriendCode) => {
          const user = userActivityMap.get(userFriendCode);
          const kind: BotFriendshipKind =
            user && user.cabinetUserId === null ? 'manual' : 'cabinet_temp';
          return {
            botFriendCode,
            userFriendCode,
            kind,
            state: 'active' as const,
            cooldownUntil: null,
            lastUsedAt: user?.lastActiveAt ?? null,
            lastConfirmedAt: now,
            evictingSince: null,
            createdAt: now,
            updatedAt: now,
          };
        }),
      )
      .onConflictDoNothing({
        target: [botFriendships.botFriendCode, botFriendships.userFriendCode],
      });
  }

  /**
   * Two-phase eviction phase 2: transition fenced `evicting` row to `absent`
   * on successful DXNet removal, or roll back to `active` if removal failed.
   */
  async completeEviction(input: {
    botFriendCode: string;
    userFriendCode: string;
    succeeded: boolean;
    now?: Date;
  }): Promise<void> {
    const now = input.now ?? new Date();
    await this.pg.db
      .update(botFriendships)
      .set({
        state: input.succeeded ? 'absent' : 'active',
        evictingSince: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(botFriendships.botFriendCode, input.botFriendCode),
          eq(botFriendships.userFriendCode, input.userFriendCode),
          eq(botFriendships.state, 'evicting'),
        ),
      );
  }

  private async loadUserActivityMap(
    friendCodes: string[],
  ): Promise<Map<string, PoolUserActivity>> {
    if (friendCodes.length === 0) {
      return new Map();
    }
    const rows = await this.pg.db
      .select({
        friendCode: users.friendCode,
        cabinetUserId: users.cabinetUserId,
        lastActiveAt: users.lastActiveAt,
      })
      .from(users)
      .where(inArray(users.friendCode, friendCodes));
    return new Map(rows.map((row) => [row.friendCode, row]));
  }
}
