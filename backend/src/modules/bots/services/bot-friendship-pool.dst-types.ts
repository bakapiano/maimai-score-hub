import type {
  BotFriendshipKind,
  BotFriendshipRow,
} from '../../../common/pg/schema';
import {
  EVICTING_STALE_MS,
  FRIEND_POOL_SOFT_LIMIT,
  getIdleTtlMs,
} from './bot-friendship-pool.service';

export const DXNET_HARD_FRIEND_CAP = 100;
export const FRESH_SNAPSHOT_MAX_AGE_MS = 5 * 60_000;
export const BOT_CODES = ['bot-1', 'bot-2', 'bot-3'] as const;

/** Mulberry32 deterministic PRNG (100% reproducible by integer seed). */
export class SeededRng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  int(minInclusive: number, maxInclusive: number): number {
    return (
      minInclusive + Math.floor(this.next() * (maxInclusive - minInclusive + 1))
    );
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)];
  }
}

export interface SimUser {
  friendCode: string;
  userName: string;
  cabinetUserId: number | null;
  lastActiveAtMs: number;
  friendListFull: boolean;
  /** Bots from which the user themselves manually unfriended (expected not_friend). */
  manuallyUnfriendedBots: Set<string>;
  /** Bots where an evictor crashed mid-removeFriend and DXNet deleted without callback. */
  evictorCrashDeletedBots: Set<string>;
}

export interface SimLease {
  jobId: string;
  botFriendCode: string;
  userFriendCode: string;
  expiresAtMs: number;
}

export interface SimInFlightJob {
  jobId: string;
  botFriendCode: string;
  userFriendCode: string;
  kind: BotFriendshipKind;
  borrowedFromPool: boolean;
}

export interface PendingEviction {
  botFriendCode: string;
  userFriendCode: string;
  claimedAtMs: number;
}

export interface DelayedSnapshot {
  botFriendCode: string;
  observedAtMs: number;
  deliverAtMs: number;
  friendCodes: string[];
}

export interface BotStatusSnapshotCache {
  updatedAtMs: number;
  friendCodes: Set<string>;
}

export interface DstStats {
  poolBorrows: number;
  snapshotColdStarts: number;
  evictionBlocks: number;
  staleSnapshotRejects: number;
  phantomResurrectionsBlocked: number;
  selfHeals: number;
  evictionsCommitted: number;
  evictionsRolledBack: number;
  evictorCrashes: number;
  jobCrashes: number;
  delayedSnapshotsApplied: number;
  manualUnfriends: number;
  cabinetUpgrades: number;
}

export function createEmptyStats(): DstStats {
  return {
    poolBorrows: 0,
    snapshotColdStarts: 0,
    evictionBlocks: 0,
    staleSnapshotRejects: 0,
    phantomResurrectionsBlocked: 0,
    selfHeals: 0,
    evictionsCommitted: 0,
    evictionsRolledBack: 0,
    evictorCrashes: 0,
    jobCrashes: 0,
    delayedSnapshotsApplied: 0,
    manualUnfriends: 0,
    cabinetUpgrades: 0,
  };
}

/** Applies exact `BotFriendshipPoolService.syncSnapshot` SQL semantics to in-memory pool rows. */
export function applySyncSnapshotToPool(input: {
  bot: string;
  friendCodes: string[];
  observedAtMs: number;
  users: ReadonlyMap<string, SimUser>;
  poolRows: Map<string, BotFriendshipRow>;
  stats: DstStats;
}): void {
  const { bot, friendCodes, observedAtMs, users, poolRows, stats } = input;
  const presentSet = new Set(friendCodes);
  const observedAt = new Date(observedAtMs);
  const staleCutoffMs = observedAtMs - EVICTING_STALE_MS;

  for (const fc of presentSet) {
    applyPresentRow({
      bot,
      fc,
      observedAt,
      observedAtMs,
      staleCutoffMs,
      users,
      poolRows,
      stats,
    });
  }

  for (const row of poolRows.values()) {
    if (row.botFriendCode !== bot || presentSet.has(row.userFriendCode)) {
      continue;
    }
    const canDropEvicting =
      row.state === 'evicting' &&
      (row.evictingSince === null ||
        row.evictingSince.getTime() <= observedAtMs);
    const canDropActive =
      row.state === 'active' &&
      (row.lastConfirmedAt === null ||
        row.lastConfirmedAt.getTime() < observedAtMs);
    if (canDropEvicting || canDropActive) {
      row.state = 'absent';
      row.evictingSince = null;
      row.updatedAt = observedAt;
    }
  }
}

function applyPresentRow(input: {
  bot: string;
  fc: string;
  observedAt: Date;
  observedAtMs: number;
  staleCutoffMs: number;
  users: ReadonlyMap<string, SimUser>;
  poolRows: Map<string, BotFriendshipRow>;
  stats: DstStats;
}): void {
  const {
    bot,
    fc,
    observedAt,
    observedAtMs,
    staleCutoffMs,
    users,
    poolRows,
    stats,
  } = input;
  const user = users.get(fc);
  const kind: BotFriendshipKind =
    user && user.cabinetUserId === null ? 'manual' : 'cabinet_temp';
  const k = `${bot}:${fc}`;
  const prev = poolRows.get(k);
  if (!prev) {
    poolRows.set(k, {
      botFriendCode: bot,
      userFriendCode: fc,
      kind,
      state: 'active',
      cooldownUntil: new Date(observedAtMs + getIdleTtlMs(kind)),
      lastUsedAt: observedAt,
      lastConfirmedAt: observedAt,
      evictingSince: null,
      createdAt: observedAt,
      updatedAt: observedAt,
    });
    return;
  }
  if (prev.state === 'absent' && prev.updatedAt.getTime() >= observedAtMs) {
    stats.phantomResurrectionsBlocked++;
    return;
  }
  const keepEvicting =
    prev.state === 'evicting' &&
    (prev.evictingSince === null ||
      prev.evictingSince.getTime() > staleCutoffMs);
  const prevKind = prev.kind;
  prev.kind = kind;
  prev.state = keepEvicting ? 'evicting' : 'active';
  if (prev.state === 'active') {
    prev.evictingSince = null;
  }
  if (prevKind === 'manual' && kind === 'cabinet_temp') {
    const clampedMs =
      (prev.lastUsedAt?.getTime() ?? observedAtMs) +
      getIdleTtlMs('cabinet_temp');
    prev.cooldownUntil = new Date(
      Math.min(prev.cooldownUntil?.getTime() ?? clampedMs, clampedMs),
    );
  } else if (!prev.cooldownUntil || prevKind !== kind) {
    prev.cooldownUntil = new Date(observedAtMs + getIdleTtlMs(kind));
  }
  prev.lastConfirmedAt = new Date(
    Math.max(prev.lastConfirmedAt?.getTime() ?? 0, observedAtMs),
  );
  prev.updatedAt = new Date(Math.max(prev.updatedAt.getTime(), observedAtMs));
}

/** Validates post-quiescence parity & soft-limit convergence for one bot. */
export function checkBotConvergenceError(
  bot: string,
  realFriends: ReadonlySet<string>,
  poolRows: ReadonlyMap<string, BotFriendshipRow>,
): string | null {
  const poolActive = new Set<string>();
  for (const row of poolRows.values()) {
    if (row.botFriendCode !== bot) {
      continue;
    }
    if (row.state === 'evicting') {
      return `Zombie evicting row left on ${bot}/${row.userFriendCode}`;
    }
    if (row.state === 'active') {
      poolActive.add(row.userFriendCode);
      if (row.kind === 'cabinet_temp') {
        return `Expired cabinet_temp ${bot}/${row.userFriendCode} was not evicted after quiescence`;
      }
    }
  }
  if (
    poolActive.size !== realFriends.size ||
    [...realFriends].some((fc) => !poolActive.has(fc))
  ) {
    return `Pool active set diverged from DXNet Ground Truth on ${bot}: pool=${poolActive.size} real=${realFriends.size}`;
  }
  if (realFriends.size > FRIEND_POOL_SOFT_LIMIT) {
    return `Bot ${bot} stayed above softLimit (${realFriends.size} > ${FRIEND_POOL_SOFT_LIMIT}) after quiescence`;
  }
  return null;
}
