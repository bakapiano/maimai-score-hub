import { Injectable, Logger } from '@nestjs/common';
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  lt,
  lte,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';

import { PgService } from '../../../common/pg/pg.service';
import {
  autoUpdateV2States,
  botFriendshipLeases,
  botFriendships,
  jobs,
  users,
  type BotFriendshipKind,
} from '../../../common/pg/schema';
import {
  CABINET_TEMP_IDLE_TTL_MS,
  CABINET_TEMP_IN_SESSION_IDLE_TTL_MS,
  clampLeaseExpiresAt,
  EVICTING_STALE_MS,
  FRIEND_POOL_SOFT_LIMIT,
  getIdleTtlMs,
  normalizeRivalName,
  selectPoolEvictions,
  type PoolObservedFriend,
  type PoolUserActivity,
} from './bot-friendship-pool.policy';

export {
  ADDING_GRACE_MS,
  CABINET_TEMP_IDLE_TTL_MS,
  CABINET_TEMP_IN_SESSION_IDLE_TTL_MS,
  DEFAULT_LEASE_TTL_MS,
  EVICTING_STALE_MS,
  FRIEND_POOL_SOFT_LIMIT,
  MANUAL_IDLE_TTL_MS,
  getIdleTtlMs,
  selectPoolEvictions,
  type PoolObservedFriend,
  type PoolUserActivity,
  type SelectPoolEvictionsInput,
} from './bot-friendship-pool.policy';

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
    const expiresAt = clampLeaseExpiresAt(input.leaseExpiresAt, now);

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
   * Cold-start fallback for a bot seen in a <=5m `bot_statuses.friends`
   * snapshot when `tryAcquireActiveBot` returned null.
   *
   * Locks `(bot, user)` `FOR UPDATE` to wait out any brief concurrent
   * `claimEvictions` transaction:
   * - No row exists yet (pre-migration cold start): inserts `active` + lease.
   * - Row exists in `active` (briefly skipped by `SKIP LOCKED`): acquires lease.
   * - Row exists in `evicting`, `absent`, or `adding`: refuses to resurrect a
   *   stale snapshot over authoritative pool state and returns `false`.
   */
  async tryAcquireSnapshotBot(input: {
    jobId: string;
    botFriendCode: string;
    userFriendCode: string;
    kind: BotFriendshipKind;
    leaseExpiresAt?: Date;
    now?: Date;
  }): Promise<boolean> {
    const now = input.now ?? new Date();
    const expiresAt = clampLeaseExpiresAt(input.leaseExpiresAt, now);
    const cooldownUntil = new Date(now.getTime() + getIdleTtlMs(input.kind));

    return this.pg.db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(botFriendships)
        .where(
          and(
            eq(botFriendships.botFriendCode, input.botFriendCode),
            eq(botFriendships.userFriendCode, input.userFriendCode),
          ),
        )
        .for('update');

      if (existing) {
        if (existing.state !== 'active') {
          return false;
        }
        await tx
          .update(botFriendships)
          .set({ lastUsedAt: now, updatedAt: now })
          .where(
            and(
              eq(botFriendships.botFriendCode, input.botFriendCode),
              eq(botFriendships.userFriendCode, input.userFriendCode),
            ),
          );
      } else {
        await tx.insert(botFriendships).values({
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
        });
      }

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
      return true;
    });
  }

  /**
   * Acquire or refresh a lease on a specific `(bot, user)` pair and ensure the
   * friendship row exists in `adding` or `active` state.
   *
   * Refuses to clobber a non-stale in-flight `evicting` row so an incoming
   * `addRival` / borrow can never race a worker's live DXNet `removeFriend`.
   */
  async acquireLease(input: {
    jobId: string;
    botFriendCode: string;
    userFriendCode: string;
    kind: BotFriendshipKind;
    targetState?: 'adding' | 'active';
    leaseExpiresAt?: Date;
    now?: Date;
  }): Promise<{ acquired: boolean; blockedByEviction: boolean }> {
    const now = input.now ?? new Date();
    const targetState = input.targetState ?? 'adding';
    const expiresAt = clampLeaseExpiresAt(input.leaseExpiresAt, now);
    const cooldownUntil = new Date(now.getTime() + getIdleTtlMs(input.kind));

    return this.pg.db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(botFriendships)
        .where(
          and(
            eq(botFriendships.botFriendCode, input.botFriendCode),
            eq(botFriendships.userFriendCode, input.userFriendCode),
          ),
        )
        .for('update');

      if (
        existing?.state === 'evicting' &&
        (existing.evictingSince === null ||
          now.getTime() - existing.evictingSince.getTime() <= EVICTING_STALE_MS)
      ) {
        return { acquired: false, blockedByEviction: true };
      }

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
      return { acquired: true, blockedByEviction: false };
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

  async hasRecentlyConfirmedFriendship(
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
          or(
            eq(botFriendships.state, 'active'),
            gt(botFriendships.lastConfirmedAt, freshAfter),
          ),
        ),
      )
      .limit(1);
    return !!row;
  }

  /**
   * Release a job's lease and either mark the pooled connection `absent` (when
   * the job proved `not_friend_with_bot`) or update its idle cooldown
   * (`immediateEvict` -> `now` for background `auto_update`, otherwise +4m / +7d).
   */
  async releaseLease(
    jobId: string,
    options: {
      markConfirmed?: boolean;
      markAbsent?: boolean;
      immediateEvict?: boolean;
      now?: Date;
    } = {},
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
      if (options.markAbsent) {
        if (row.state === 'active' || row.state === 'adding') {
          await tx
            .update(botFriendships)
            .set({
              state: 'absent',
              evictingSince: null,
              updatedAt: now,
            })
            .where(
              and(
                eq(botFriendships.botFriendCode, lease.botFriendCode),
                eq(botFriendships.userFriendCode, lease.userFriendCode),
              ),
            );
        }
        return;
      }
      if (
        row.state === 'active' ||
        (options.markConfirmed && row.state === 'adding')
      ) {
        const cooldownUntil =
          options.immediateEvict && row.kind === 'cabinet_temp'
            ? now
            : new Date(now.getTime() + getIdleTtlMs(row.kind));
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
    const friendCodes = [...new Set(friends.map((f) => f.friendCode))].sort();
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
                WHEN ${botFriendships.state} = 'absent'
                  AND ${botFriendships.updatedAt} >= ${observedAt}
                THEN 'absent'
                ELSE 'active'
              END`,
              cooldownUntil: sql`CASE
                WHEN ${botFriendships.state} = 'absent'
                  AND ${botFriendships.updatedAt} >= ${observedAt}
                THEN ${botFriendships.cooldownUntil}
                WHEN ${botFriendships.state} IN ('absent', 'adding')
                THEN excluded.cooldown_until
                WHEN ${botFriendships.kind} = 'manual'
                  AND excluded.kind = 'cabinet_temp'
                THEN LEAST(
                  COALESCE(${botFriendships.cooldownUntil}, excluded.cooldown_until),
                  COALESCE(${botFriendships.lastUsedAt} + (${CABINET_TEMP_IDLE_TTL_MS} * interval '1 millisecond'), excluded.cooldown_until)
                )
                WHEN ${botFriendships.kind} <> excluded.kind
                THEN excluded.cooldown_until
                ELSE COALESCE(${botFriendships.cooldownUntil}, excluded.cooldown_until)
              END`,
              lastConfirmedAt: sql`CASE
                WHEN ${botFriendships.state} = 'absent'
                  AND ${botFriendships.updatedAt} >= ${observedAt}
                THEN ${botFriendships.lastConfirmedAt}
                ELSE GREATEST(excluded.last_confirmed_at, COALESCE(${botFriendships.lastConfirmedAt}, excluded.last_confirmed_at))
              END`,
              evictingSince: sql`CASE
                WHEN ${botFriendships.state} = 'evicting'
                  AND (${botFriendships.evictingSince} IS NULL OR ${botFriendships.evictingSince} > ${staleEvictingCutoff})
                THEN ${botFriendships.evictingSince}
                ELSE NULL
              END`,
              updatedAt: sql`GREATEST(${botFriendships.updatedAt}, ${observedAt})`,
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
    ].sort();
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
      await tx.delete(botFriendshipLeases).where(
        and(
          eq(botFriendshipLeases.botFriendCode, input.botFriendCode),
          or(
            lte(botFriendshipLeases.expiresAt, now),
            sql`EXISTS (
                SELECT 1 FROM ${jobs}
                WHERE ${jobs.id} = ${botFriendshipLeases.jobId}
                  AND ${jobs.status} IN ('completed', 'failed', 'canceled')
              )`,
          ),
        ),
      );

      await this.reconcileStaleEvictionsInTx(
        tx,
        input.botFriendCode,
        observedCodes,
        staleEvictingCutoff,
        now,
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
          .orderBy(asc(botFriendships.userFriendCode))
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

      const inSessionFriendCodes = await this.loadInSessionFriendCodes(
        tx,
        observedCodes,
      );

      const candidates = selectPoolEvictions({
        observedFriends: lockedObserved,
        rowsByFriendCode,
        leasedFriendCodes,
        protectedRivalNames: protectedRivalSet,
        userActivityMap,
        inSessionFriendCodes,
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

  private async reconcileStaleEvictionsInTx(
    tx: Pick<PgService['db'], 'update'>,
    botFriendCode: string,
    observedCodes: string[],
    staleEvictingCutoff: Date,
    now: Date,
  ): Promise<void> {
    await tx
      .update(botFriendships)
      .set({ state: 'active', evictingSince: null, updatedAt: now })
      .where(
        and(
          eq(botFriendships.botFriendCode, botFriendCode),
          eq(botFriendships.state, 'evicting'),
          lt(botFriendships.evictingSince, staleEvictingCutoff),
          inArray(botFriendships.userFriendCode, observedCodes),
        ),
      );
    await tx
      .update(botFriendships)
      .set({ state: 'absent', evictingSince: null, updatedAt: now })
      .where(
        and(
          eq(botFriendships.botFriendCode, botFriendCode),
          eq(botFriendships.state, 'evicting'),
          lt(botFriendships.evictingSince, staleEvictingCutoff),
          notInArray(botFriendships.userFriendCode, observedCodes),
        ),
      );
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
      .onConflictDoUpdate({
        target: [botFriendships.botFriendCode, botFriendships.userFriendCode],
        set: {
          kind: sql`excluded.kind`,
          state: 'active',
          cooldownUntil: null,
          lastConfirmedAt: sql`GREATEST(COALESCE(${botFriendships.lastConfirmedAt}, excluded.last_confirmed_at), excluded.last_confirmed_at)`,
          evictingSince: null,
          updatedAt: now,
        },
        setWhere: eq(botFriendships.state, 'absent'),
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

  /**
   * Immediately releases lingering `adding` rows to `absent` after repeated
   * `cabinet_friendship_unconfirmed` failures so they never block pool cleanup.
   */
  async resetAddingToAbsent(
    botFriendCode: string | null,
    userFriendCode: string,
    now = new Date(),
  ): Promise<void> {
    const cond = botFriendCode
      ? and(
          eq(botFriendships.botFriendCode, botFriendCode),
          eq(botFriendships.userFriendCode, userFriendCode),
          eq(botFriendships.state, 'adding'),
        )
      : and(
          eq(botFriendships.userFriendCode, userFriendCode),
          eq(botFriendships.state, 'adding'),
        );
    await this.pg.db
      .update(botFriendships)
      .set({ state: 'absent', updatedAt: now })
      .where(cond);
  }

  private async loadInSessionFriendCodes(
    tx: Pick<PgService['db'], 'select'>,
    observedCodes: string[],
  ): Promise<ReadonlySet<string>> {
    if (observedCodes.length === 0) {
      return new Set();
    }
    try {
      const rows = await tx
        .select({ friendCode: autoUpdateV2States.friendCode })
        .from(autoUpdateV2States)
        .where(
          and(
            eq(autoUpdateV2States.enabled, true),
            eq(autoUpdateV2States.state, 'in_session'),
            inArray(autoUpdateV2States.friendCode, observedCodes),
          ),
        );
      return new Set(rows.map((r) => r.friendCode));
    } catch {
      return new Set();
    }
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
