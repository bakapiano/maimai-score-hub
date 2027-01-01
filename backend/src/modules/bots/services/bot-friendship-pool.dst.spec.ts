import type {
  BotFriendshipKind,
  BotFriendshipRow,
} from '../../../common/pg/schema';
import {
  DEFAULT_LEASE_TTL_MS,
  EVICTING_STALE_MS,
  FRIEND_POOL_SOFT_LIMIT,
  getIdleTtlMs,
  selectPoolEvictions,
  type PoolUserActivity,
} from './bot-friendship-pool.service';

const DXNET_HARD_FRIEND_CAP = 100;
const BOT_CODES = ['bot-1', 'bot-2'] as const;

/** Mulberry32 deterministic PRNG (100% reproducible by integer seed). */
class SeededRng {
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

interface SimUser {
  friendCode: string;
  userName: string;
  cabinetUserId: number | null;
  lastActiveAtMs: number;
  friendListFull: boolean;
}

interface SimLease {
  jobId: string;
  botFriendCode: string;
  userFriendCode: string;
  expiresAtMs: number;
}

interface SimInFlightJob {
  jobId: string;
  botFriendCode: string;
  userFriendCode: string;
  kind: BotFriendshipKind;
  borrowedFromPool: boolean;
  /** Whether the job already passed addRival or borrowed an active pooled row. */
  expectedToSucceed: boolean;
}

interface PendingEviction {
  botFriendCode: string;
  userFriendCode: string;
  claimedAtMs: number;
}

interface DelayedSnapshot {
  botFriendCode: string;
  observedAtMs: number;
  deliverAtMs: number;
  friendCodes: string[];
}

/**
 * Deterministic Simulation Testing (DST) harness for the Bot Friendship Lease
 * Pool. Runs a Ground-Truth virtual DXNet server against the exact pool state
 * machine and production `selectPoolEvictions` policy under virtual time,
 * delayed snapshots, worker crashes, DXNet 500s, and user manual unfriends.
 */
class FriendshipPoolDstWorld {
  readonly rng: SeededRng;
  readonly seed: number;
  nowMs = new Date('2027-01-01T00:00:00.000Z').getTime();
  readonly users = new Map<string, SimUser>();
  /** Ground Truth: real DXNet friend sets per bot (hard cap 100). */
  readonly dxnetFriends = new Map<string, Set<string>>();
  /** Pool table: key = `${bot}:${user}`. */
  readonly poolRows = new Map<string, BotFriendshipRow>();
  /** Lease table: key = jobId. */
  readonly leases = new Map<string, SimLease>();
  readonly inFlightJobs = new Map<string, SimInFlightJob>();
  readonly pendingEvictions: PendingEviction[] = [];
  readonly delayedSnapshots: DelayedSnapshot[] = [];
  readonly activeQrRivalNames = new Set<string>();
  readonly trace: string[] = [];
  private seq = 0;

  // Counters for ensuring simulation actually exercises interesting paths
  stats = {
    poolBorrows: 0,
    selfHeals: 0,
    evictionsCommitted: 0,
    evictionsRolledBack: 0,
    evictorCrashes: 0,
    jobCrashes: 0,
    delayedSnapshotsApplied: 0,
    manualUnfriends: 0,
  };

  constructor(seed: number) {
    this.seed = seed;
    this.rng = new SeededRng(seed);
    for (const bot of BOT_CODES) {
      this.dxnetFriends.set(bot, new Set());
    }
    // 25 manual users + 35 cabinet-bound users (total 60 > softLimit 35)
    for (let i = 0; i < 60; i++) {
      const fc = `user-${String(i).padStart(2, '0')}`;
      const isCabinet = i >= 25;
      this.users.set(fc, {
        friendCode: fc,
        userName: `Player${i}`,
        cabinetUserId: isCabinet ? 10000 + i : null,
        lastActiveAtMs: this.nowMs - this.rng.int(0, 5 * 24 * 3600_000),
        friendListFull: false,
      });
    }
  }

  private key(bot: string, user: string): string {
    return `${bot}:${user}`;
  }

  private record(event: string): void {
    this.trace.push(
      `[t+${Math.floor((this.nowMs - 1798761600000) / 1000)}s] ${event}`,
    );
    if (this.trace.length > 20) {
      this.trace.shift();
    }
  }

  private fail(step: number, message: string): never {
    throw new Error(
      `DST invariant violated (DST_SEED=${this.seed} step=${step}): ${message}\nRecent events:\n${this.trace.join('\n')}`,
    );
  }

  private dxnetAddFriend(
    bot: string,
    userFc: string,
  ): { rc1: number; rc2: number } {
    const friends = this.dxnetFriends.get(bot)!;
    const user = this.users.get(userFc)!;
    if (friends.has(userFc)) {
      return { rc1: 0, rc2: 0 };
    }
    if (user.friendListFull || friends.size >= DXNET_HARD_FRIEND_CAP) {
      return { rc1: 0, rc2: 0 };
    }
    friends.add(userFc);
    return { rc1: 2, rc2: 1 };
  }

  private upsertPoolRow(
    bot: string,
    userFc: string,
    kind: BotFriendshipKind,
    state: BotFriendshipRow['state'],
    cooldownUntil: Date | null,
    lastConfirmedAt: Date | null,
  ): void {
    const k = this.key(bot, userFc);
    const prev = this.poolRows.get(k);
    const now = new Date(this.nowMs);
    this.poolRows.set(k, {
      botFriendCode: bot,
      userFriendCode: userFc,
      kind,
      state,
      cooldownUntil,
      lastUsedAt: now,
      lastConfirmedAt: lastConfirmedAt ?? prev?.lastConfirmedAt ?? null,
      evictingSince: state === 'evicting' ? now : null,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
    });
  }

  /** Step action 1: start a new update_score job (pool borrow or addRival). */
  startUpdateScore(): void {
    const user = this.rng.pick([...this.users.values()]);
    // Skip if this user already has an in-flight job on any bot
    for (const job of this.inFlightJobs.values()) {
      if (job.userFriendCode === user.friendCode) {
        return;
      }
    }
    const jobId = `job-${++this.seq}`;
    const kind: BotFriendshipKind =
      user.cabinetUserId !== null ? 'cabinet_temp' : 'manual';
    user.lastActiveAtMs = this.nowMs;

    // 1) Try borrowing an active pooled connection (NEVER `evicting` or `absent`)
    for (const bot of BOT_CODES) {
      const row = this.poolRows.get(this.key(bot, user.friendCode));
      if (row?.state === 'active') {
        row.lastUsedAt = new Date(this.nowMs);
        row.updatedAt = new Date(this.nowMs);
        this.leases.set(jobId, {
          jobId,
          botFriendCode: bot,
          userFriendCode: user.friendCode,
          expiresAtMs: this.nowMs + DEFAULT_LEASE_TTL_MS,
        });
        this.inFlightJobs.set(jobId, {
          jobId,
          botFriendCode: bot,
          userFriendCode: user.friendCode,
          kind,
          borrowedFromPool: true,
          expectedToSucceed: true,
        });
        this.stats.poolBorrows++;
        this.record(`borrow ${jobId} bot=${bot} user=${user.friendCode}`);
        return;
      }
    }

    // 2) No active pooled connection -> pick least-loaded bot
    const bot =
      this.dxnetFriends.get(BOT_CODES[0])!.size <=
      this.dxnetFriends.get(BOT_CODES[1])!.size
        ? BOT_CODES[0]
        : BOT_CODES[1];

    if (kind === 'manual') {
      // Unbound manual user connects via friend request (if bot not at hard cap)
      const friends = this.dxnetFriends.get(bot)!;
      if (friends.size >= DXNET_HARD_FRIEND_CAP || user.friendListFull) {
        return;
      }
      friends.add(user.friendCode);
      const now = new Date(this.nowMs);
      this.upsertPoolRow(
        bot,
        user.friendCode,
        'manual',
        'active',
        new Date(this.nowMs + getIdleTtlMs('manual')),
        now,
      );
      this.leases.set(jobId, {
        jobId,
        botFriendCode: bot,
        userFriendCode: user.friendCode,
        expiresAtMs: this.nowMs + DEFAULT_LEASE_TTL_MS,
      });
      this.inFlightJobs.set(jobId, {
        jobId,
        botFriendCode: bot,
        userFriendCode: user.friendCode,
        kind: 'manual',
        borrowedFromPool: false,
        expectedToSucceed: true,
      });
      this.record(`manual_connect ${jobId} bot=${bot} user=${user.friendCode}`);
      return;
    }

    // Cabinet-bound user: acquire `adding` lease + call addRival
    this.connectCabinetUser(jobId, bot, user);
  }

  private connectCabinetUser(jobId: string, bot: string, user: SimUser): void {
    const prev = this.poolRows.get(this.key(bot, user.friendCode));
    // Never clobber an active `evicting` row until eviction finishes (wait/retry)
    if (prev?.state === 'evicting') {
      return;
    }
    this.upsertPoolRow(
      bot,
      user.friendCode,
      'cabinet_temp',
      'adding',
      null,
      null,
    );
    this.leases.set(jobId, {
      jobId,
      botFriendCode: bot,
      userFriendCode: user.friendCode,
      expiresAtMs: this.nowMs + DEFAULT_LEASE_TTL_MS,
    });
    const res = this.dxnetAddFriend(bot, user.friendCode);
    const onDxnet = this.dxnetFriends.get(bot)!.has(user.friendCode);
    if (res.rc1 > 0 || onDxnet) {
      this.upsertPoolRow(
        bot,
        user.friendCode,
        'cabinet_temp',
        'active',
        new Date(this.nowMs + getIdleTtlMs('cabinet_temp')),
        new Date(this.nowMs),
      );
      this.inFlightJobs.set(jobId, {
        jobId,
        botFriendCode: bot,
        userFriendCode: user.friendCode,
        kind: 'cabinet_temp',
        borrowedFromPool: false,
        expectedToSucceed: true,
      });
      this.record(`addRival_ok ${jobId} bot=${bot} user=${user.friendCode}`);
    } else {
      // Genuine 100-friend limit: mark absent & release lease
      this.upsertPoolRow(
        bot,
        user.friendCode,
        'cabinet_temp',
        'absent',
        null,
        null,
      );
      this.leases.delete(jobId);
      this.record(`addRival_limit ${jobId} bot=${bot} user=${user.friendCode}`);
    }
  }

  /** Step action 2: finish an in-flight update_score (with self-heal & crash fault). */
  finishUpdateScore(step: number): void {
    const jobs = [...this.inFlightJobs.values()];
    if (jobs.length === 0) {
      return;
    }
    const job = this.rng.pick(jobs);
    this.inFlightJobs.delete(job.jobId);
    const user = this.users.get(job.userFriendCode)!;
    const dxnetSet = this.dxnetFriends.get(job.botFriendCode)!;

    // Verify friendship on Ground Truth DXNet
    if (!dxnetSet.has(job.userFriendCode)) {
      if (job.kind === 'cabinet_temp') {
        // Bad-connection self-heal (`force: true` -> addRival reconnect)
        const heal = this.dxnetAddFriend(job.botFriendCode, job.userFriendCode);
        if (heal.rc1 > 0 || dxnetSet.has(job.userFriendCode)) {
          this.stats.selfHeals++;
          this.upsertPoolRow(
            job.botFriendCode,
            job.userFriendCode,
            'cabinet_temp',
            'active',
            new Date(this.nowMs + getIdleTtlMs('cabinet_temp')),
            new Date(this.nowMs),
          );
          this.record(
            `self_heal_ok ${job.jobId} bot=${job.botFriendCode} user=${job.userFriendCode}`,
          );
        } else if (
          !user.friendListFull &&
          dxnetSet.size < DXNET_HARD_FRIEND_CAP
        ) {
          this.fail(
            step,
            `cabinet_temp job ${job.jobId} hit unhealed not_friend_with_bot for ${job.userFriendCode}`,
          );
        }
      }
      // For manual users who manually unfriended the bot, not_friend_with_bot is expected.
    }

    // 10% chance: worker crashes before releaseLease (tests lease TTL auto-expiry)
    if (this.rng.next() < 0.1) {
      this.stats.jobCrashes++;
      this.record(`job_crash_no_release ${job.jobId}`);
      return;
    }

    this.leases.delete(job.jobId);
    const row = this.poolRows.get(
      this.key(job.botFriendCode, job.userFriendCode),
    );
    if (row && row.state === 'active') {
      row.lastUsedAt = new Date(this.nowMs);
      row.lastConfirmedAt = new Date(this.nowMs);
      row.cooldownUntil = new Date(this.nowMs + getIdleTtlMs(row.kind));
      row.updatedAt = new Date(this.nowMs);
    }
    this.record(
      `finish_job ${job.jobId} bot=${job.botFriendCode} user=${job.userFriendCode}`,
    );
  }

  /** Step action 3: Evictor phase 1 (`claimEvictions` using production `selectPoolEvictions`). */
  evictorClaim(bot: string): void {
    this.pruneExpiredLeasesAndStaleEvictions(bot);

    const dxnetSet = this.dxnetFriends.get(bot)!;
    const observedFriends = [...dxnetSet].map((fc) => ({
      friendCode: fc,
      userName: this.users.get(fc)?.userName ?? null,
    }));
    const rowsByFriendCode = new Map<string, BotFriendshipRow>();
    const userActivityMap = new Map<string, PoolUserActivity>();
    for (const fc of dxnetSet) {
      const row = this.poolRows.get(this.key(bot, fc));
      if (row && (row.state === 'active' || row.state === 'adding')) {
        rowsByFriendCode.set(fc, row);
      }
      const u = this.users.get(fc);
      if (u) {
        userActivityMap.set(fc, {
          friendCode: u.friendCode,
          cabinetUserId: u.cabinetUserId,
          lastActiveAt: new Date(u.lastActiveAtMs),
        });
      }
    }
    const leasedFriendCodes = this.collectLeasedFriendCodes(bot);
    const lockedObserved = observedFriends.filter((f) =>
      rowsByFriendCode.has(f.friendCode),
    );
    const candidates = selectPoolEvictions({
      observedFriends: lockedObserved,
      rowsByFriendCode,
      leasedFriendCodes,
      protectedRivalNames: this.activeQrRivalNames,
      userActivityMap,
      softLimit: FRIEND_POOL_SOFT_LIMIT,
      nowMs: this.nowMs,
    });

    for (const fc of candidates) {
      const row = this.poolRows.get(this.key(bot, fc));
      if (row && row.state === 'active') {
        row.state = 'evicting';
        row.evictingSince = new Date(this.nowMs);
        row.updatedAt = new Date(this.nowMs);
        this.pendingEvictions.push({
          botFriendCode: bot,
          userFriendCode: fc,
          claimedAtMs: this.nowMs,
        });
      }
    }
    if (candidates.length > 0) {
      this.record(`evict_claim bot=${bot} count=${candidates.length}`);
    }
  }

  private pruneExpiredLeasesAndStaleEvictions(bot: string): void {
    for (const [jobId, lease] of this.leases.entries()) {
      if (lease.botFriendCode === bot && lease.expiresAtMs <= this.nowMs) {
        this.leases.delete(jobId);
      }
    }
    for (const row of this.poolRows.values()) {
      if (
        row.botFriendCode === bot &&
        row.state === 'evicting' &&
        row.evictingSince &&
        this.nowMs - row.evictingSince.getTime() > EVICTING_STALE_MS
      ) {
        row.state = 'active';
        row.evictingSince = null;
        row.updatedAt = new Date(this.nowMs);
      }
    }
  }

  private collectLeasedFriendCodes(bot: string): Set<string> {
    const leased = new Set<string>();
    for (const lease of this.leases.values()) {
      if (lease.botFriendCode === bot && lease.expiresAtMs > this.nowMs) {
        leased.add(lease.userFriendCode);
      }
    }
    for (const job of this.inFlightJobs.values()) {
      if (job.botFriendCode === bot) {
        leased.add(job.userFriendCode);
      }
    }
    return leased;
  }

  /** Step action 4: Evictor phase 2 (DXNet removeFriend + completeEviction or fault). */
  evictorStepRemove(allowFaults: boolean): void {
    const item = this.pendingEvictions.shift();
    if (!item) {
      return;
    }
    const row = this.poolRows.get(
      this.key(item.botFriendCode, item.userFriendCode),
    );
    if (!row || row.state !== 'evicting') {
      return;
    }

    const roll = allowFaults ? this.rng.next() : 0;
    if (roll < 0.75) {
      // Normal path: DXNet removeFriend succeeds + completeEviction(true)
      this.dxnetFriends.get(item.botFriendCode)!.delete(item.userFriendCode);
      row.state = 'absent';
      row.evictingSince = null;
      row.updatedAt = new Date(this.nowMs);
      this.stats.evictionsCommitted++;
      this.record(
        `evict_done bot=${item.botFriendCode} user=${item.userFriendCode}`,
      );
    } else if (roll < 0.9) {
      // DXNet HTTP 500 -> completeEviction(false) rolls back to active
      row.state = 'active';
      row.evictingSince = null;
      row.updatedAt = new Date(this.nowMs);
      this.stats.evictionsRolledBack++;
      this.record(
        `evict_500_rollback bot=${item.botFriendCode} user=${item.userFriendCode}`,
      );
    } else {
      // Worker crash mid-remove: half the time DXNet delete happened, callback lost!
      if (this.rng.next() < 0.5) {
        this.dxnetFriends.get(item.botFriendCode)!.delete(item.userFriendCode);
      }
      this.stats.evictorCrashes++;
      this.record(
        `evict_crash_lost_cb bot=${item.botFriendCode} user=${item.userFriendCode}`,
      );
    }
  }

  /** Step action 5: Capture a snapshot and schedule delayed delivery (0..60s). */
  enqueueSnapshot(bot: string, delayMs: number): void {
    this.delayedSnapshots.push({
      botFriendCode: bot,
      observedAtMs: this.nowMs,
      deliverAtMs: this.nowMs + delayMs,
      friendCodes: [...this.dxnetFriends.get(bot)!],
    });
  }

  /** Deliver due delayed snapshots using exact `syncSnapshot` SQL semantics. */
  deliverDueSnapshots(): void {
    const remaining: DelayedSnapshot[] = [];
    for (const snap of this.delayedSnapshots) {
      if (snap.deliverAtMs > this.nowMs) {
        remaining.push(snap);
        continue;
      }
      this.applySyncSnapshot(
        snap.botFriendCode,
        snap.friendCodes,
        snap.observedAtMs,
      );
      this.stats.delayedSnapshotsApplied++;
    }
    this.delayedSnapshots.length = 0;
    this.delayedSnapshots.push(...remaining);
  }

  applySyncSnapshot(
    bot: string,
    friendCodes: string[],
    observedAtMs: number,
  ): void {
    const presentSet = new Set(friendCodes);
    const observedAt = new Date(observedAtMs);
    const staleCutoffMs = observedAtMs - EVICTING_STALE_MS;

    for (const fc of presentSet) {
      const user = this.users.get(fc);
      const kind: BotFriendshipKind =
        user && user.cabinetUserId === null ? 'manual' : 'cabinet_temp';
      const k = this.key(bot, fc);
      const prev = this.poolRows.get(k);
      if (!prev) {
        this.upsertPoolRow(
          bot,
          fc,
          kind,
          'active',
          new Date(observedAtMs + getIdleTtlMs(kind)),
          observedAt,
        );
        continue;
      }
      const keepEvicting =
        prev.state === 'evicting' &&
        (prev.evictingSince === null ||
          prev.evictingSince.getTime() > staleCutoffMs);
      prev.kind = kind;
      prev.state = keepEvicting ? 'evicting' : 'active';
      if (prev.state === 'active') {
        prev.evictingSince = null;
      }
      if (!prev.cooldownUntil) {
        prev.cooldownUntil = new Date(observedAtMs + getIdleTtlMs(kind));
      }
      const prevConfirmedMs = prev.lastConfirmedAt?.getTime() ?? 0;
      prev.lastConfirmedAt = new Date(Math.max(prevConfirmedMs, observedAtMs));
      prev.updatedAt = observedAt;
    }

    this.reconcileMissingSnapshotRows(bot, presentSet, observedAtMs);
  }

  private reconcileMissingSnapshotRows(
    bot: string,
    presentSet: ReadonlySet<string>,
    observedAtMs: number,
  ): void {
    const observedAt = new Date(observedAtMs);
    for (const row of this.poolRows.values()) {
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

  /** Step action 6: User manually unfriends the bot on their phone. */
  userManualUnfriend(): void {
    const bot = this.rng.pick(BOT_CODES);
    const friends = [...this.dxnetFriends.get(bot)!];
    if (friends.length === 0) {
      return;
    }
    const fc = this.rng.pick(friends);
    this.dxnetFriends.get(bot)!.delete(fc);
    this.stats.manualUnfriends++;
    this.record(`user_unfriend bot=${bot} user=${fc}`);
  }

  /** Global invariants asserted after EVERY single simulation step. */
  assertInvariants(step: number): void {
    // Inv 1: In-flight job's borrowed/active friendship MUST NEVER be `evicting`!
    for (const job of this.inFlightJobs.values()) {
      const row = this.poolRows.get(
        this.key(job.botFriendCode, job.userFriendCode),
      );
      if (row?.state === 'evicting') {
        this.fail(
          step,
          `In-flight job ${job.jobId} (${job.botFriendCode}/${job.userFriendCode}) is simultaneously in state=evicting!`,
        );
      }
    }

    // Inv 2: Ground Truth DXNet friend count NEVER exceeds 100 hard cap!
    for (const bot of BOT_CODES) {
      const count = this.dxnetFriends.get(bot)!.size;
      if (count > DXNET_HARD_FRIEND_CAP) {
        this.fail(step, `Bot ${bot} exceeded DXNet hard cap: ${count} > 100`);
      }
    }
  }

  /** Quiescence convergence check after chaos stops. */
  verifyQuiescenceConvergence(step: number): void {
    // Drain all in-flight jobs cleanly
    while (this.inFlightJobs.size > 0) {
      this.finishUpdateScore(step);
    }
    // Drain pending evictions without faults
    while (this.pendingEvictions.length > 0) {
      this.evictorStepRemove(false);
    }
    this.activeQrRivalNames.clear();

    // Advance past lease TTL + cabinet_temp cooldown + stale evicting window
    this.nowMs += DEFAULT_LEASE_TTL_MS + EVICTING_STALE_MS + 60_000;
    this.deliverDueSnapshots();

    // Run 2 clean rounds of snapshot sync + eviction on every bot
    for (let round = 0; round < 2; round++) {
      for (const bot of BOT_CODES) {
        this.applySyncSnapshot(
          bot,
          [...this.dxnetFriends.get(bot)!],
          this.nowMs,
        );
        this.evictorClaim(bot);
        while (this.pendingEvictions.length > 0) {
          this.evictorStepRemove(false);
        }
        this.applySyncSnapshot(
          bot,
          [...this.dxnetFriends.get(bot)!],
          this.nowMs,
        );
      }
      this.nowMs += 60_000;
    }

    // 1) Zero leaked leases
    if (this.leases.size !== 0) {
      this.fail(step, `Leaked ${this.leases.size} leases after quiescence`);
    }

    // 2) Zero zombie `evicting` rows and 100% convergence with Ground Truth DXNet
    for (const bot of BOT_CODES) {
      const realFriends = this.dxnetFriends.get(bot)!;
      const poolActive = new Set<string>();
      for (const row of this.poolRows.values()) {
        if (row.botFriendCode !== bot) {
          continue;
        }
        if (row.state === 'evicting') {
          this.fail(
            step,
            `Zombie evicting row left on ${bot}/${row.userFriendCode}`,
          );
        }
        if (row.state === 'active') {
          poolActive.add(row.userFriendCode);
          if (row.kind === 'cabinet_temp') {
            this.fail(
              step,
              `Expired cabinet_temp ${bot}/${row.userFriendCode} was not evicted after quiescence`,
            );
          }
        }
      }
      if (
        poolActive.size !== realFriends.size ||
        [...realFriends].some((fc) => !poolActive.has(fc))
      ) {
        this.fail(
          step,
          `Pool active set diverged from DXNet Ground Truth on ${bot}: pool=${poolActive.size} real=${realFriends.size}`,
        );
      }
      if (realFriends.size > FRIEND_POOL_SOFT_LIMIT) {
        this.fail(
          step,
          `Bot ${bot} stayed above softLimit (${realFriends.size} > ${FRIEND_POOL_SOFT_LIMIT}) after quiescence`,
        );
      }
    }
  }

  runSteps(totalSteps: number): void {
    for (let step = 0; step < totalSteps; step++) {
      this.deliverDueSnapshots();
      const roll = this.rng.next();
      if (roll < 0.28) {
        this.startUpdateScore();
      } else if (roll < 0.52) {
        this.finishUpdateScore(step);
      } else if (roll < 0.64) {
        this.evictorClaim(this.rng.pick(BOT_CODES));
      } else if (roll < 0.78) {
        this.evictorStepRemove(true);
      } else if (roll < 0.86) {
        this.enqueueSnapshot(this.rng.pick(BOT_CODES), this.rng.int(0, 60_000));
      } else if (roll < 0.91) {
        this.userManualUnfriend();
      } else if (roll < 0.94) {
        const u = this.rng.pick([...this.users.values()]);
        u.friendListFull = !u.friendListFull;
      } else if (roll < 0.97) {
        const u = this.rng.pick([...this.users.values()]);
        if (this.activeQrRivalNames.has(u.userName)) {
          this.activeQrRivalNames.delete(u.userName);
        } else {
          this.activeQrRivalNames.add(u.userName);
        }
      } else {
        // Advance virtual clock (mostly 10s..3m, rarely +8 days for manual expiry)
        const jumpMs =
          this.rng.next() < 0.05
            ? 8 * 24 * 3600_000
            : this.rng.int(10_000, 180_000);
        this.nowMs += jumpMs;
      }
      this.assertInvariants(step);
    }
    this.verifyQuiescenceConvergence(totalSteps);
  }
}

describe('BotFriendshipPool Deterministic Simulation Testing (DST)', () => {
  it('holds all concurrency, fault-injection, and convergence invariants across 30 seeds x 500 chaos steps', () => {
    const explicitSeed = process.env.DST_SEED
      ? Number(process.env.DST_SEED)
      : null;
    const seeds =
      explicitSeed !== null && Number.isFinite(explicitSeed)
        ? [explicitSeed]
        : Array.from({ length: 30 }, (_, idx) => 20270101 + idx * 7919);

    const totals = {
      poolBorrows: 0,
      selfHeals: 0,
      evictionsCommitted: 0,
      evictionsRolledBack: 0,
      evictorCrashes: 0,
      jobCrashes: 0,
      delayedSnapshotsApplied: 0,
      manualUnfriends: 0,
    };

    for (const seed of seeds) {
      const world = new FriendshipPoolDstWorld(seed);
      world.runSteps(500);
      for (const k of Object.keys(totals) as Array<keyof typeof totals>) {
        totals[k] += world.stats[k];
      }
    }

    // Ensure the simulation meaningfully exercised every critical path & fault mode!
    expect(totals.poolBorrows).toBeGreaterThan(50);
    expect(totals.selfHeals).toBeGreaterThan(5);
    expect(totals.evictionsCommitted).toBeGreaterThan(50);
    expect(totals.evictionsRolledBack).toBeGreaterThan(5);
    expect(totals.evictorCrashes).toBeGreaterThan(5);
    expect(totals.jobCrashes).toBeGreaterThan(20);
    expect(totals.delayedSnapshotsApplied).toBeGreaterThan(50);
    expect(totals.manualUnfriends).toBeGreaterThan(50);
  });
});
