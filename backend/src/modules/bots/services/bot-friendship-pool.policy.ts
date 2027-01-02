import type {
  BotFriendshipKind,
  BotFriendshipRow,
} from '../../../common/pg/schema';

/** Idle keep-alive TTL for cabinet-bound temporary friendships (re-addable via SDGB). */
export const CABINET_TEMP_IDLE_TTL_MS = 4 * 60_000;
/** Extended keep-alive TTL for cabinet-bound friends actively in an Auto-Update V2 session. */
export const CABINET_TEMP_IN_SESSION_IDLE_TTL_MS = 20 * 60_000;
/** Idle keep-alive TTL for unbound manual friendships (must be kept for 7 days). */
export const MANUAL_IDLE_TTL_MS = 7 * 24 * 60 * 60_000;
/** Soft pool cap per bot; idle connections above this watermark are evicted LRU. */
export const FRIEND_POOL_SOFT_LIMIT = 45;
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
  inSessionFriendCodes?: ReadonlySet<string>;
  softLimit?: number;
  nowMs?: number;
}

export function getIdleTtlMs(kind: BotFriendshipKind): number {
  return kind === 'cabinet_temp'
    ? CABINET_TEMP_IDLE_TTL_MS
    : MANUAL_IDLE_TTL_MS;
}

/** Caps any lease expiry at `now + DEFAULT_LEASE_TTL_MS` (10m) so 6h background deadlines never pin slots. */
export function clampLeaseExpiresAt(
  leaseExpiresAt: Date | undefined,
  now: Date,
): Date {
  const maxMs = now.getTime() + DEFAULT_LEASE_TTL_MS;
  if (!leaseExpiresAt) {
    return new Date(maxMs);
  }
  return new Date(Math.min(leaseExpiresAt.getTime(), maxMs));
}

export function normalizeRivalName(
  name: string | null | undefined,
): string | null {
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
  isInSession: boolean,
): boolean {
  if (!user) {
    return true;
  }
  const kind = resolveEffectiveKind(row, user);
  const cooldownMs = row?.cooldownUntil?.getTime() ?? null;
  if (kind === 'cabinet_temp') {
    const lastUsedMs = row?.lastUsedAt?.getTime() ?? row?.updatedAt.getTime() ?? 0;
    if (isInSession && lastUsedMs > 0) {
      if (lastUsedMs + CABINET_TEMP_IN_SESSION_IDLE_TTL_MS > nowMs) {
        return false;
      }
    }
    if (cooldownMs === null) {
      return true;
    }
    const effectiveCooldownMs =
      row?.kind === 'manual'
        ? Math.min(
            cooldownMs,
            lastUsedMs +
              (isInSession
                ? CABINET_TEMP_IN_SESSION_IDLE_TTL_MS
                : CABINET_TEMP_IDLE_TTL_MS),
          )
        : cooldownMs;
    return effectiveCooldownMs <= nowMs;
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
 * 2. Evicts unknown users, expired `cabinet_temp` (>4m idle, or >20m when in_session), and inactive `manual` (>7d).
 * 3. If remaining active friends still exceed `softLimit`, evicts idle connections LRU
 *    with priority: 0 = idle `cabinet_temp`, 1 = `in_session` `cabinet_temp`, 2 = `manual`.
 */
export function selectPoolEvictions(input: SelectPoolEvictionsInput): string[] {
  const {
    observedFriends,
    rowsByFriendCode,
    leasedFriendCodes,
    protectedRivalNames,
    userActivityMap,
    inSessionFriendCodes,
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
    const isInSession = Boolean(inSessionFriendCodes?.has(friend.friendCode));
    if (isBaseEvictable(row, user, nowMs, isInSession)) {
      removals.add(friend.friendCode);
      continue;
    }
    const kind = resolveEffectiveKind(row, user);
    const lruMs =
      row?.lastUsedAt?.getTime() ??
      user?.lastActiveAt?.getTime() ??
      row?.lastConfirmedAt?.getTime() ??
      0;
    const kindPriority =
      kind === 'cabinet_temp' ? (isInSession ? 1 : 0) : 2;
    retainedCandidates.push({
      friendCode: friend.friendCode,
      kindPriority,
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
