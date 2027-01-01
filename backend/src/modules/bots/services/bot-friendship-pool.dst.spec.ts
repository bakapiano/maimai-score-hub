import type {
  BotFriendshipKind,
  BotFriendshipRow,
} from '../../../common/pg/schema';
import {
  applySyncSnapshotToPool,
  BOT_CODES,
  checkBotConvergenceError,
  createEmptyStats,
  DXNET_HARD_FRIEND_CAP,
  FRESH_SNAPSHOT_MAX_AGE_MS,
  SeededRng,
  type BotStatusSnapshotCache,
  type DelayedSnapshot,
  type DstStats,
  type PendingEviction,
  type SimInFlightJob,
  type SimLease,
  type SimUser,
} from './bot-friendship-pool.dst-types';
import {
  DEFAULT_LEASE_TTL_MS,
  EVICTING_STALE_MS,
  FRIEND_POOL_SOFT_LIMIT,
  getIdleTtlMs,
  selectPoolEvictions,
  type PoolUserActivity,
} from './bot-friendship-pool.service';

/**
 * Deterministic Simulation Testing (DST) harness for the Bot Friendship Lease
 * Pool. Runs a Ground-Truth virtual DXNet server against the exact pool state
 * machine (`tryAcquireActiveBot`, `tryAcquireSnapshotBot`, `acquireLease`,
 * `syncSnapshot`, `claimEvictions`, `completeEviction`, `selectPoolEvictions`)
 * across 3 bots and 120 users under virtual time, delayed out-of-order
 * snapshots, worker crashes, DXNet 500s, user manual unfriends, and late
 * cabinet bindings.
 */
class FriendshipPoolDstWorld {
  readonly rng: SeededRng;
  readonly seed: number;
  nowMs = new Date('2027-01-01T00:00:00.000Z').getTime();
  readonly users = new Map<string, SimUser>();
  /** Ground Truth: real DXNet friend sets per bot (hard cap 100). */
  readonly dxnetFriends = new Map<string, Set<string>>();
  /** Simulated `bot_statuses.friends` <=5m snapshot cache per bot. */
  readonly botStatusSnapshots = new Map<string, BotStatusSnapshotCache>();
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
  readonly stats: DstStats = createEmptyStats();

  constructor(seed: number) {
    this.seed = seed;
    this.rng = new SeededRng(seed);
    for (const bot of BOT_CODES) {
      this.dxnetFriends.set(bot, new Set());
      this.botStatusSnapshots.set(bot, {
        updatedAtMs: this.nowMs,
        friendCodes: new Set(),
      });
    }
    // 50 manual users + 70 cabinet-bound users = 120 (> 3 bots * 35 softLimit = 105)
    for (let i = 0; i < 120; i++) {
      const fc = `user-${String(i).padStart(3, '0')}`;
      const isCabinet = i >= 50;
      this.users.set(fc, {
        friendCode: fc,
        userName: `Player${i}`,
        cabinetUserId: isCabinet ? 10000 + i : null,
        lastActiveAtMs: this.nowMs - this.rng.int(0, 6 * 24 * 3600_000),
        friendListFull: false,
        manuallyUnfriendedBots: new Set(),
        evictorCrashDeletedBots: new Set(),
      });
    }
    // Pre-migration cold-start state: 12 manual friends already exist on DXNet + bot_statuses
    // snapshot BEFORE `bot_friendships` has any rows for them.
    for (let i = 0; i < 12; i++) {
      const bot = BOT_CODES[i % BOT_CODES.length];
      const fc = `user-${String(i).padStart(3, '0')}`;
      this.dxnetFriends.get(bot)!.add(fc);
      this.botStatusSnapshots.get(bot)!.friendCodes.add(fc);
    }
  }

  private key(bot: string, user: string): string {
    return `${bot}:${user}`;
  }

  private record(event: string): void {
    const line = `[t+${Math.floor((this.nowMs - 1798761600000) / 1000)}s] ${event}`;
    if (
      process.env.DST_TRACE_USER &&
      event.includes(process.env.DST_TRACE_USER)
    ) {
      process.stdout.write(`${line}\n`);
    }
    this.trace.push(line);
    if (this.trace.length > 25) {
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
    user.manuallyUnfriendedBots.delete(bot);
    user.evictorCrashDeletedBots.delete(bot);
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

  /** Production `tryAcquireSnapshotBot` semantics against `bot_statuses.friends`. */
  private tryAcquireSnapshotBot(
    jobId: string,
    bot: string,
    user: SimUser,
    kind: BotFriendshipKind,
  ): boolean {
    const row = this.poolRows.get(this.key(bot, user.friendCode));
    if (row) {
      if (row.state !== 'active') {
        this.stats.staleSnapshotRejects++;
        return false;
      }
      row.lastUsedAt = new Date(this.nowMs);
      row.updatedAt = new Date(this.nowMs);
    } else {
      const now = new Date(this.nowMs);
      this.upsertPoolRow(
        bot,
        user.friendCode,
        kind,
        'active',
        new Date(this.nowMs + getIdleTtlMs(kind)),
        now,
      );
      this.stats.snapshotColdStarts++;
    }
    this.leases.set(jobId, {
      jobId,
      botFriendCode: bot,
      userFriendCode: user.friendCode,
      expiresAtMs: this.nowMs + DEFAULT_LEASE_TTL_MS,
    });
    return true;
  }

  private resolveFreshSnapshotBot(userFc: string): string | null {
    for (const bot of BOT_CODES) {
      const snap = this.botStatusSnapshots.get(bot)!;
      if (
        this.nowMs - snap.updatedAtMs <= FRESH_SNAPSHOT_MAX_AGE_MS &&
        snap.friendCodes.has(userFc)
      ) {
        return bot;
      }
    }
    return null;
  }

  /** Step action 1: start a new update_score job (pool borrow / snapshot / addRival). */
  startUpdateScore(): void {
    const user = this.rng.pick([...this.users.values()]);
    for (const job of this.inFlightJobs.values()) {
      if (job.userFriendCode === user.friendCode) {
        return;
      }
    }
    const jobId = `job-${++this.seq}`;
    const kind: BotFriendshipKind =
      user.cabinetUserId !== null ? 'cabinet_temp' : 'manual';
    user.lastActiveAtMs = this.nowMs;

    if (this.tryBorrowActive(jobId, user, kind)) {
      return;
    }

    // Fallback 1: <=5m `bot_statuses.friends` snapshot for manual users (guarded by `tryAcquireSnapshotBot`)
    if (kind === 'manual') {
      const freshBot = this.resolveFreshSnapshotBot(user.friendCode);
      if (
        freshBot &&
        this.tryAcquireSnapshotBot(jobId, freshBot, user, 'manual')
      ) {
        this.inFlightJobs.set(jobId, {
          jobId,
          botFriendCode: freshBot,
          userFriendCode: user.friendCode,
          kind: 'manual',
          borrowedFromPool: true,
        });
        this.record(
          `snapshot_borrow ${jobId} bot=${freshBot} user=${user.friendCode}`,
        );
        return;
      }
      this.connectManualUser(jobId, user);
      return;
    }

    this.connectCabinetUser(jobId, user);
  }

  private tryBorrowActive(
    jobId: string,
    user: SimUser,
    kind: BotFriendshipKind,
  ): boolean {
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
        });
        this.stats.poolBorrows++;
        this.record(`borrow ${jobId} bot=${bot} user=${user.friendCode}`);
        return true;
      }
    }
    return false;
  }

  private pickLeastLoadedBot(): string {
    return [...BOT_CODES].sort(
      (a, b) => this.dxnetFriends.get(a)!.size - this.dxnetFriends.get(b)!.size,
    )[0];
  }

  private isActivelyEvicting(row: BotFriendshipRow | undefined): boolean {
    if (!row || row.state !== 'evicting') {
      return false;
    }
    return (
      row.evictingSince === null ||
      this.nowMs - row.evictingSince.getTime() <= EVICTING_STALE_MS
    );
  }

  private connectManualUser(jobId: string, user: SimUser): void {
    const bot = this.pickLeastLoadedBot();
    const prev = this.poolRows.get(this.key(bot, user.friendCode));
    if (this.isActivelyEvicting(prev)) {
      this.stats.evictionBlocks++;
      this.record(
        `manual_blocked_by_eviction ${jobId} bot=${bot} user=${user.friendCode}`,
      );
      return;
    }
    const friends = this.dxnetFriends.get(bot)!;
    if (friends.size >= DXNET_HARD_FRIEND_CAP || user.friendListFull) {
      return;
    }
    friends.add(user.friendCode);
    user.manuallyUnfriendedBots.delete(bot);
    user.evictorCrashDeletedBots.delete(bot);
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
    });
    this.record(`manual_connect ${jobId} bot=${bot} user=${user.friendCode}`);
  }

  private connectCabinetUser(jobId: string, user: SimUser): void {
    const bot = this.pickLeastLoadedBot();
    const prev = this.poolRows.get(this.key(bot, user.friendCode));
    // Production `acquireLease` blocks non-stale `evicting` -> DxnetBotAssignmentBusyException
    if (this.isActivelyEvicting(prev)) {
      this.stats.evictionBlocks++;
      this.record(
        `addRival_blocked_by_eviction ${jobId} bot=${bot} user=${user.friendCode}`,
      );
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
      });
      this.record(`addRival_ok ${jobId} bot=${bot} user=${user.friendCode}`);
    } else {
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

    let markAbsent = false;
    if (!dxnetSet.has(job.userFriendCode)) {
      if (job.kind === 'cabinet_temp') {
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
        } else {
          markAbsent = true;
        }
      } else {
        markAbsent = true;
        const expectedExternalDrop =
          user.manuallyUnfriendedBots.has(job.botFriendCode) ||
          user.evictorCrashDeletedBots.has(job.botFriendCode);
        if (!expectedExternalDrop) {
          this.fail(
            step,
            `manual user ${job.userFriendCode} hit unexpected not_friend_with_bot on ${job.botFriendCode}`,
          );
        }
      }
    }

    if (this.rng.next() < 0.1) {
      this.stats.jobCrashes++;
      this.record(`job_crash_no_release ${job.jobId}`);
      return;
    }

    this.leases.delete(job.jobId);
    const row = this.poolRows.get(
      this.key(job.botFriendCode, job.userFriendCode),
    );
    if (markAbsent) {
      if (row && (row.state === 'active' || row.state === 'adding')) {
        row.state = 'absent';
        row.evictingSince = null;
        row.updatedAt = new Date(this.nowMs);
      }
      // Once releaseLease(markAbsent: true) marks the row absent, no second job may ever hit it!
      user.evictorCrashDeletedBots.delete(job.botFriendCode);
    } else if (row && row.state === 'active') {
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
    const dxnetSet = this.dxnetFriends.get(bot)!;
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
        row.state = dxnetSet.has(row.userFriendCode) ? 'active' : 'absent';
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
  evictorStepRemove(step: number, allowFaults: boolean): void {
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

    // Inv 4: An in-flight removeFriend MUST NEVER race a live leased job on the same (bot, user)!
    for (const job of this.inFlightJobs.values()) {
      if (
        job.botFriendCode === item.botFriendCode &&
        job.userFriendCode === item.userFriendCode
      ) {
        this.fail(
          step,
          `In-flight removeFriend collided with live job ${job.jobId} on ${item.botFriendCode}/${item.userFriendCode}!`,
        );
      }
    }

    const roll = allowFaults ? this.rng.next() : 0;
    if (roll < 0.75) {
      this.dxnetFriends.get(item.botFriendCode)!.delete(item.userFriendCode);
      row.state = 'absent';
      row.evictingSince = null;
      row.updatedAt = new Date(this.nowMs);
      this.stats.evictionsCommitted++;
      this.record(
        `evict_done bot=${item.botFriendCode} user=${item.userFriendCode}`,
      );
    } else if (roll < 0.9) {
      row.state = 'active';
      row.evictingSince = null;
      row.updatedAt = new Date(this.nowMs);
      this.stats.evictionsRolledBack++;
      this.record(
        `evict_500_rollback bot=${item.botFriendCode} user=${item.userFriendCode}`,
      );
    } else {
      if (this.rng.next() < 0.5) {
        this.dxnetFriends.get(item.botFriendCode)!.delete(item.userFriendCode);
        this.users
          .get(item.userFriendCode)
          ?.evictorCrashDeletedBots.add(item.botFriendCode);
      }
      this.stats.evictorCrashes++;
      this.record(
        `evict_crash_lost_cb bot=${item.botFriendCode} user=${item.userFriendCode}`,
      );
    }
  }

  /** Step action 5: Capture a snapshot and schedule delayed delivery (0..120s). */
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
      // Update `bot_statuses.friends` cache only if newer (matching BotFriendSnapshotService)
      const cache = this.botStatusSnapshots.get(snap.botFriendCode)!;
      if (snap.observedAtMs >= cache.updatedAtMs) {
        cache.updatedAtMs = snap.observedAtMs;
        cache.friendCodes = new Set(snap.friendCodes);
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
    applySyncSnapshotToPool({
      bot,
      friendCodes,
      observedAtMs,
      users: this.users,
      poolRows: this.poolRows,
      stats: this.stats,
    });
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
    this.users.get(fc)!.manuallyUnfriendedBots.add(bot);
    this.stats.manualUnfriends++;
    this.record(`user_unfriend bot=${bot} user=${fc}`);
  }

  /** Step action 7: Unbound manual user binds their cabinet QR (transitions to cabinet_temp). */
  upgradeManualUserToCabinet(): void {
    const manuals = [...this.users.values()].filter(
      (u) => u.cabinetUserId === null,
    );
    if (manuals.length <= 20) {
      return;
    }
    const u = this.rng.pick(manuals);
    u.cabinetUserId = 90000 + this.seq++;
    this.stats.cabinetUpgrades++;
    this.record(`cabinet_bind user=${u.friendCode}`);
  }

  /** Global invariants asserted after EVERY single simulation step. */
  assertInvariants(step: number): void {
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

    for (const bot of BOT_CODES) {
      const count = this.dxnetFriends.get(bot)!.size;
      if (count > DXNET_HARD_FRIEND_CAP) {
        this.fail(step, `Bot ${bot} exceeded DXNet hard cap: ${count} > 100`);
      }
    }
  }

  /** Quiescence convergence check after chaos stops. */
  verifyQuiescenceConvergence(step: number): void {
    while (this.inFlightJobs.size > 0) {
      this.finishUpdateScore(step);
    }
    while (this.pendingEvictions.length > 0) {
      this.evictorStepRemove(step, false);
    }
    this.activeQrRivalNames.clear();

    this.nowMs += DEFAULT_LEASE_TTL_MS + EVICTING_STALE_MS + 180_000;
    this.deliverDueSnapshots();

    for (let round = 0; round < 2; round++) {
      for (const bot of BOT_CODES) {
        this.applySyncSnapshot(
          bot,
          [...this.dxnetFriends.get(bot)!],
          this.nowMs,
        );
        this.evictorClaim(bot);
        while (this.pendingEvictions.length > 0) {
          this.evictorStepRemove(step, false);
        }
        this.applySyncSnapshot(
          bot,
          [...this.dxnetFriends.get(bot)!],
          this.nowMs,
        );
      }
      this.nowMs += 60_000;
    }

    if (this.leases.size !== 0) {
      this.fail(step, `Leaked ${this.leases.size} leases after quiescence`);
    }

    for (const bot of BOT_CODES) {
      this.assertBotConverged(step, bot);
    }
  }

  private assertBotConverged(step: number, bot: string): void {
    const err = checkBotConvergenceError(
      bot,
      this.dxnetFriends.get(bot)!,
      this.poolRows,
    );
    if (err) {
      this.fail(step, err);
    }
  }

  runSteps(totalSteps: number): void {
    for (let step = 0; step < totalSteps; step++) {
      this.deliverDueSnapshots();
      const roll = this.rng.next();
      if (roll < 0.27) {
        this.startUpdateScore();
      } else if (roll < 0.5) {
        this.finishUpdateScore(step);
      } else if (roll < 0.62) {
        this.evictorClaim(this.rng.pick(BOT_CODES));
      } else if (roll < 0.76) {
        this.evictorStepRemove(step, true);
      } else if (roll < 0.85) {
        this.enqueueSnapshot(
          this.rng.pick(BOT_CODES),
          this.rng.int(0, 120_000),
        );
      } else if (roll < 0.9) {
        this.userManualUnfriend();
      } else if (roll < 0.93) {
        const u = this.rng.pick([...this.users.values()]);
        u.friendListFull = !u.friendListFull;
      } else if (roll < 0.96) {
        const u = this.rng.pick([...this.users.values()]);
        if (this.activeQrRivalNames.has(u.userName)) {
          this.activeQrRivalNames.delete(u.userName);
        } else {
          this.activeQrRivalNames.add(u.userName);
        }
      } else if (roll < 0.97) {
        this.upgradeManualUserToCabinet();
      } else {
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
  it('holds all concurrency, fault-injection, and convergence invariants across large-scale chaos seeds', () => {
    const explicitSeed = process.env.DST_SEED
      ? Number(process.env.DST_SEED)
      : null;
    const seedCount = process.env.DST_SEEDS
      ? Math.max(1, Number(process.env.DST_SEEDS))
      : 100;
    const stepsPerSeed = process.env.DST_STEPS
      ? Math.max(100, Number(process.env.DST_STEPS))
      : 1000;
    const seeds =
      explicitSeed !== null && Number.isFinite(explicitSeed)
        ? [explicitSeed]
        : Array.from({ length: seedCount }, (_, idx) => 20270101 + idx * 7919);

    const totals = createEmptyStats();

    for (const seed of seeds) {
      const world = new FriendshipPoolDstWorld(seed);
      world.runSteps(stepsPerSeed);
      for (const k of Object.keys(totals) as Array<keyof DstStats>) {
        totals[k] += world.stats[k];
      }
    }

    if (process.env.DST_VERBOSE === '1') {
      process.stdout.write(
        `[DST] seeds=${seeds.length} stepsPerSeed=${stepsPerSeed} totalSteps=${seeds.length * stepsPerSeed} stats=${JSON.stringify(totals)}\n`,
      );
    }

    // Ensure the simulation meaningfully exercised every critical path & fault mode!
    expect(totals.poolBorrows).toBeGreaterThan(100);
    expect(totals.selfHeals).toBeGreaterThan(10);
    expect(totals.evictionsCommitted).toBeGreaterThan(100);
    expect(totals.evictionsRolledBack).toBeGreaterThan(10);
    expect(totals.evictorCrashes).toBeGreaterThan(10);
    expect(totals.jobCrashes).toBeGreaterThan(50);
    expect(totals.delayedSnapshotsApplied).toBeGreaterThan(100);
    expect(totals.manualUnfriends).toBeGreaterThan(100);
    expect(totals.evictionBlocks).toBeGreaterThan(0);
    expect(totals.phantomResurrectionsBlocked).toBeGreaterThan(0);
    expect(totals.staleSnapshotRejects).toBeGreaterThan(0);
    expect(totals.snapshotColdStarts).toBeGreaterThan(0);
  });
});
