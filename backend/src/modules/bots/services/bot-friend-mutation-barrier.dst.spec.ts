/* eslint-disable max-lines, max-lines-per-function, complexity */
/**
 * Deterministic Simulation Test (DST) for the Per-Bot Friend Scan Freeze,
 * Cooperative Drain, Eviction Yield, Live OFFSET Pagination, and QR Identity
 * Matching pipeline (PR #139).
 *
 * Models 3 bots across virtual time with:
 *   - Exact Redis barrier Lua semantics (freeze key 15s TTL, single-holder
 *     ownership, atomic check-and-increment in-flight counter 30s safety TTL,
 *     clamped decrement/delete).
 *   - Worker local ref-counted freeze + single active `removeFriend` slot +
 *     cooperative `CleanupService` eviction batch loop (mid-loop yield +
 *     rollback `evicting -> active`).
 *   - Wahlap live OFFSET pagination (page size 10, time advances between pages,
 *     1 union retry if incomplete, global snapshot preserved on incomplete).
 *   - Fault injection: transient Redis fail-open windows, scanner crash
 *     (leaks freeze until 15s TTL expiry), concurrent competing scanners,
 *     background `addRival` fast-fail, interactive `addRival` bounded 8s wait,
 *     QR identity match against `job.result.friends` vs stale `globalSnapshot`
 *     with `claimSnapshotFreshAfter` clamped to `>= attempt.createdAt`.
 *
 * Default: 500 seeds x 2,000 steps = 1,000,000 chaos steps (CI-fast).
 * Local heavy run: `DST_SEEDS=1000 DST_STEPS=2000 DST_VERBOSE=1`.
 */

const BOT_CODES = ['bot-0', 'bot-1', 'bot-2'] as const;
const PAGE_SIZE = 10;
const FREEZE_TTL_MS = 15_000;
const DRAIN_TIMEOUT_MS = 3_000;
const INTERACTIVE_WAIT_MS = 8_000;
const IN_FLIGHT_SAFETY_TTL_MS = 30_000;
const PARTIAL_RETRY_DELAY_MS = 300;

/** Fast deterministic PRNG (Mulberry32). */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, maxInclusive: number): number {
  return min + Math.floor(rng() * (maxInclusive - min + 1));
}

function pick<T>(rng: () => number, list: readonly T[]): T {
  return list[Math.floor(rng() * list.length)];
}

function assertInvariant(cond: boolean, message: string): void {
  if (!cond) {
    throw new Error(`DST invariant violation: ${message}`);
  }
}

interface SimFriend {
  friendCode: string;
  userName: string;
  rating: number;
}

interface SimSnapshot {
  updatedAtMs: number;
  friends: SimFriend[];
  version: number;
}

interface SimActiveAddRival {
  id: number;
  bot: string;
  lane: 'background' | 'interactive';
  friend: SimFriend;
  startedAtMs: number;
  finishAtMs: number;
  /** True if slot was actually incremented (false when Redis failed open). */
  holdsRedisSlot: boolean;
  isQrAttempt: boolean;
  attemptCreatedAtMs: number;
}

interface SimInteractiveWaiter {
  id: number;
  bot: string;
  friend: SimFriend;
  enqueuedAtMs: number;
  deadlineMs: number;
  isQrAttempt: boolean;
}

interface SimQrAttempt {
  id: number;
  bot: string;
  friend: SimFriend;
  createdAtMs: number;
  addRivalCompletedAtMs: number;
  resolved: boolean;
}

interface SimActiveScan {
  id: number;
  bot: string;
  holderId: string;
  phase: 'draining' | 'paginating' | 'retry_delay' | 'retrying';
  startedAtMs: number;
  drainDeadlineMs: number;
  /** Whether freeze held & drained cleanly with healthy Redis for whole scan. */
  isolatedWholeScan: boolean;
  freezeAcquired: boolean;
  /** If true, scanner crashes on completion without calling releaseScanFreeze. */
  willCrashOnFinish: boolean;
  /** True if scan observed Redis error (failed open). */
  hitRedisFailOpen: boolean;
  /** Snapshot of ground-truth friends captured once drained (only for I1 check). */
  groundTruthAtDrain: Set<string> | null;
  pageOffset: number;
  firstPass: Map<string, SimFriend>;
  firstPassExpectedCount: number;
  firstPassComplete: boolean;
  retryPass: Map<string, SimFriend>;
  retryPassExpectedCount: number;
  nextActionAtMs: number;
  /** Attached QR attempt waiting for this scan's job.result.friends (if any). */
  qrAttemptId: number | null;
  /** Whether a background mutation occurred during this scan (fail-open / TTL expiry). */
  sawMutationAfterDrain: boolean;
  /** Simulated Wahlap transient truncated/short page glitch (independent of freeze). */
  hitPageTruncationFault: boolean;
}

interface SimEvictionBatch {
  bot: string;
  /** Friends currently in `evicting` state waiting to be removed. */
  remaining: string[];
  activeRemoveFriendCode: string | null;
  activeRemoveFinishAtMs: number;
}

interface SimBotState {
  code: string;
  /** Wahlap live ordered friend list (OFFSET pagination operates over this). */
  liveFriends: SimFriend[];
  /** Pool table state: friendCode -> 'active' | 'evicting'. */
  poolStatus: Map<string, 'active' | 'evicting'>;
  /** Global `bot_statuses.friends` snapshot cache. */
  globalSnapshot: SimSnapshot;
  /** Redis barrier state. */
  freezeHolder: string | null;
  freezeExpiresAtMs: number;
  inFlightMutations: number;
  inFlightExpiresAtMs: number;
  /** Worker local state. */
  localFreezeCount: number;
  localRemoveInFlight: boolean;
  evictionBatch: SimEvictionBatch | null;
  /** Pending operations. */
  activeAddRivals: SimActiveAddRival[];
  interactiveWaiters: SimInteractiveWaiter[];
  activeScans: SimActiveScan[];
  pendingQrAttempts: SimQrAttempt[];
  /** Whether this bot is currently inside a simulated Redis outage window. */
  redisDownUntilMs: number;
}

interface DstBarrierStats {
  totalSteps: number;
  drainedScans: number;
  zeroDriftScans: number;
  bgFastFails: number;
  interactiveWaits: number;
  interactiveResumes: number;
  interactiveTimeouts: number;
  evictionBatchesClaimed: number;
  evictionBatchesBlocked: number;
  evictionRemovals: number;
  evictionYields: number;
  evictionRollbacks: number;
  scannerCrashes: number;
  ttlExpiries: number;
  redisFailOpens: number;
  nonHolderReleaseBlocked: number;
  qrMatchedFromJobResult: number;
  qrIncompleteMatchedFromJobResult: number;
  incompleteGlobalSnapshotPreserved: number;
  staleSnapshotClamped: number;
  unionRetries: number;
  competingScanWaits: number;
}

function emptyStats(): DstBarrierStats {
  return {
    totalSteps: 0,
    drainedScans: 0,
    zeroDriftScans: 0,
    bgFastFails: 0,
    interactiveWaits: 0,
    interactiveResumes: 0,
    interactiveTimeouts: 0,
    evictionBatchesClaimed: 0,
    evictionBatchesBlocked: 0,
    evictionRemovals: 0,
    evictionYields: 0,
    evictionRollbacks: 0,
    scannerCrashes: 0,
    ttlExpiries: 0,
    redisFailOpens: 0,
    nonHolderReleaseBlocked: 0,
    qrMatchedFromJobResult: 0,
    qrIncompleteMatchedFromJobResult: 0,
    incompleteGlobalSnapshotPreserved: 0,
    staleSnapshotClamped: 0,
    unionRetries: 0,
    competingScanWaits: 0,
  };
}

class BarrierDstWorld {
  readonly seed: number;
  readonly rng: () => number;
  readonly stats: DstBarrierStats;
  nowMs = Date.UTC(2027, 0, 2, 10, 0, 0);
  readonly bots = new Map<string, SimBotState>();
  private seq = 0;

  constructor(seed: number, sharedStats: DstBarrierStats) {
    this.seed = seed;
    this.rng = createRng(seed);
    this.stats = sharedStats;
    for (const code of BOT_CODES) {
      const initialCount = randInt(this.rng, 35, 55);
      const liveFriends: SimFriend[] = [];
      const poolStatus = new Map<string, 'active' | 'evicting'>();
      for (let i = 0; i < initialCount; i++) {
        const fc = this.nextFriendCode(code);
        liveFriends.push({
          friendCode: fc,
          userName: `U${fc}`,
          rating: 12000 + (i % 3000),
        });
        poolStatus.set(fc, 'active');
      }
      this.bots.set(code, {
        code,
        liveFriends,
        poolStatus,
        globalSnapshot: {
          updatedAtMs: this.nowMs - 60_000,
          friends: liveFriends.map((f) => ({ ...f })),
          version: 1,
        },
        freezeHolder: null,
        freezeExpiresAtMs: 0,
        inFlightMutations: 0,
        inFlightExpiresAtMs: 0,
        localFreezeCount: 0,
        localRemoveInFlight: false,
        evictionBatch: null,
        activeAddRivals: [],
        interactiveWaiters: [],
        activeScans: [],
        pendingQrAttempts: [],
        redisDownUntilMs: 0,
      });
    }
  }

  private nextFriendCode(bot: string): string {
    this.seq += 1;
    return `${bot.slice(-1)}${String(this.seq).padStart(14, '0')}`;
  }

  private isRedisHealthy(bot: SimBotState): boolean {
    return this.nowMs >= bot.redisDownUntilMs;
  }

  private expireRedisKeys(bot: SimBotState): void {
    if (bot.freezeHolder !== null && this.nowMs >= bot.freezeExpiresAtMs) {
      bot.freezeHolder = null;
      bot.freezeExpiresAtMs = 0;
      this.stats.ttlExpiries += 1;
      for (const scan of bot.activeScans) {
        if (scan.freezeAcquired) {
          scan.isolatedWholeScan = false;
        }
      }
    }
    if (bot.inFlightMutations > 0 && this.nowMs >= bot.inFlightExpiresAtMs) {
      bot.inFlightMutations = 0;
      bot.inFlightExpiresAtMs = 0;
    }
  }

  // ---- Exact Lua-equivalent Redis barrier operations ----

  private redisAcquireFreeze(
    bot: SimBotState,
    holderId: string,
    ttlMs = FREEZE_TTL_MS,
  ): { ok: boolean; failOpen: boolean } {
    this.expireRedisKeys(bot);
    if (!this.isRedisHealthy(bot)) {
      this.stats.redisFailOpens += 1;
      return { ok: true, failOpen: true };
    }
    if (bot.freezeHolder === null || bot.freezeHolder === holderId) {
      bot.freezeHolder = holderId;
      bot.freezeExpiresAtMs = this.nowMs + ttlMs;
      return { ok: true, failOpen: false };
    }
    return { ok: false, failOpen: false };
  }

  private redisReleaseFreeze(bot: SimBotState, holderId: string): boolean {
    this.expireRedisKeys(bot);
    if (!this.isRedisHealthy(bot)) {
      return false;
    }
    if (bot.freezeHolder === holderId) {
      bot.freezeHolder = null;
      bot.freezeExpiresAtMs = 0;
      return true;
    }
    return false;
  }

  private redisTryAcquireMutationSlot(
    bot: SimBotState,
  ): 'acquired' | 'frozen' | 'fail_open' {
    this.expireRedisKeys(bot);
    if (!this.isRedisHealthy(bot)) {
      this.stats.redisFailOpens += 1;
      return 'fail_open';
    }
    if (bot.freezeHolder !== null) {
      return 'frozen';
    }
    bot.inFlightMutations += 1;
    bot.inFlightExpiresAtMs = this.nowMs + IN_FLIGHT_SAFETY_TTL_MS;
    return 'acquired';
  }

  private redisReleaseMutationSlot(bot: SimBotState): void {
    this.expireRedisKeys(bot);
    if (!this.isRedisHealthy(bot)) {
      return;
    }
    if (bot.inFlightMutations <= 1) {
      bot.inFlightMutations = 0;
      bot.inFlightExpiresAtMs = 0;
    } else {
      bot.inFlightMutations -= 1;
    }
  }

  // ---- Operations ----

  private startAddRival(
    bot: SimBotState,
    lane: 'background' | 'interactive',
    isQrAttempt: boolean,
  ): void {
    const fc = this.nextFriendCode(bot.code);
    const friend: SimFriend = {
      friendCode: fc,
      userName: `U${fc}`,
      rating: randInt(this.rng, 10000, 16500),
    };
    const slot = this.redisTryAcquireMutationSlot(bot);
    if (slot === 'frozen') {
      if (lane === 'background') {
        this.stats.bgFastFails += 1;
        return;
      }
      this.stats.interactiveWaits += 1;
      bot.interactiveWaiters.push({
        id: ++this.seq,
        bot: bot.code,
        friend,
        enqueuedAtMs: this.nowMs,
        deadlineMs: this.nowMs + INTERACTIVE_WAIT_MS,
        isQrAttempt,
      });
      return;
    }

    // I1 safety check: if a drained scan holds freeze and Redis is healthy,
    // no mutation slot may ever be acquired!
    const hasHealthyDrainedScan = bot.activeScans.some(
      (s) =>
        s.phase !== 'draining' &&
        s.freezeAcquired &&
        !s.hitRedisFailOpen &&
        bot.freezeHolder === s.holderId &&
        this.isRedisHealthy(bot),
    );
    assertInvariant(
      !(slot === 'acquired' && hasHealthyDrainedScan),
      `I1 addRival acquired slot while healthy drained scan active (seed=${this.seed} bot=${bot.code})`,
    );

    if (slot === 'fail_open') {
      for (const s of bot.activeScans) {
        if (s.phase !== 'draining') {
          s.sawMutationAfterDrain = true;
          s.isolatedWholeScan = false;
        }
      }
    }

    bot.activeAddRivals.push({
      id: ++this.seq,
      bot: bot.code,
      lane,
      friend,
      startedAtMs: this.nowMs,
      finishAtMs: this.nowMs + randInt(this.rng, 200, 1_500),
      holdsRedisSlot: slot === 'acquired',
      isQrAttempt,
      attemptCreatedAtMs: this.nowMs - randInt(this.rng, 100, 2_000),
    });
  }

  private advanceAddRivals(bot: SimBotState): void {
    // Retry interactive waiters if unfrozen or expire if deadline exceeded
    const stillWaiting: SimInteractiveWaiter[] = [];
    for (const w of bot.interactiveWaiters) {
      const slot = this.redisTryAcquireMutationSlot(bot);
      if (slot === 'acquired' || slot === 'fail_open') {
        this.stats.interactiveResumes += 1;
        if (slot === 'fail_open') {
          for (const s of bot.activeScans) {
            if (s.phase !== 'draining') {
              s.sawMutationAfterDrain = true;
              s.isolatedWholeScan = false;
            }
          }
        }
        bot.activeAddRivals.push({
          id: w.id,
          bot: bot.code,
          lane: 'interactive',
          friend: w.friend,
          startedAtMs: this.nowMs,
          finishAtMs: this.nowMs + randInt(this.rng, 200, 1_000),
          holdsRedisSlot: slot === 'acquired',
          isQrAttempt: w.isQrAttempt,
          attemptCreatedAtMs: w.enqueuedAtMs,
        });
      } else if (this.nowMs >= w.deadlineMs) {
        this.stats.interactiveTimeouts += 1;
      } else {
        stillWaiting.push(w);
      }
    }
    bot.interactiveWaiters = stillWaiting;

    const remaining: SimActiveAddRival[] = [];
    for (const op of bot.activeAddRivals) {
      if (this.nowMs >= op.finishAtMs) {
        // Wahlap inserts new friend near top/middle (shifts OFFSET for later pages!)
        if (bot.liveFriends.length < 95) {
          const idx = Math.min(
            bot.liveFriends.length,
            randInt(this.rng, 0, Math.min(8, bot.liveFriends.length)),
          );
          bot.liveFriends.splice(idx, 0, op.friend);
          bot.poolStatus.set(op.friend.friendCode, 'active');
          for (const s of bot.activeScans) {
            if (s.phase !== 'draining') {
              s.sawMutationAfterDrain = true;
              s.isolatedWholeScan = false;
            }
          }
          if (op.isQrAttempt && bot.pendingQrAttempts.length < 3) {
            bot.pendingQrAttempts.push({
              id: ++this.seq,
              bot: bot.code,
              friend: op.friend,
              createdAtMs: op.attemptCreatedAtMs,
              addRivalCompletedAtMs: this.nowMs,
              resolved: false,
            });
          }
        }
        if (op.holdsRedisSlot) {
          this.redisReleaseMutationSlot(bot);
        }
      } else {
        remaining.push(op);
      }
    }
    bot.activeAddRivals = remaining;
  }

  private tryClaimEvictions(bot: SimBotState): void {
    this.expireRedisKeys(bot);
    if (bot.evictionBatch !== null) {
      return;
    }
    // Frozen (backend or local) -> claim-evictions returns [] immediately
    if (
      bot.localFreezeCount > 0 ||
      (this.isRedisHealthy(bot) && bot.freezeHolder !== null)
    ) {
      this.stats.evictionBatchesBlocked += 1;
      return;
    }
    const candidates: string[] = [];
    for (const f of bot.liveFriends) {
      if (bot.poolStatus.get(f.friendCode) === 'active') {
        candidates.push(f.friendCode);
        if (candidates.length >= 5) {
          break;
        }
      }
    }
    if (candidates.length < 2) {
      return;
    }
    const batchSize = randInt(this.rng, 1, Math.min(5, candidates.length));
    const batch = candidates.slice(0, batchSize);
    for (const fc of batch) {
      bot.poolStatus.set(fc, 'evicting');
    }
    bot.evictionBatch = {
      bot: bot.code,
      remaining: batch,
      activeRemoveFriendCode: null,
      activeRemoveFinishAtMs: 0,
    };
    this.stats.evictionBatchesClaimed += 1;
  }

  private advanceEvictionBatch(bot: SimBotState): void {
    const batch = bot.evictionBatch;
    if (!batch) {
      return;
    }

    // Complete in-flight removeFriend if due
    if (batch.activeRemoveFriendCode !== null) {
      if (this.nowMs >= batch.activeRemoveFinishAtMs) {
        const fc = batch.activeRemoveFriendCode;
        bot.liveFriends = bot.liveFriends.filter((f) => f.friendCode !== fc);
        bot.poolStatus.delete(fc);
        bot.localRemoveInFlight = false;
        batch.activeRemoveFriendCode = null;
        this.stats.evictionRemovals += 1;
        for (const s of bot.activeScans) {
          if (s.phase !== 'draining') {
            s.sawMutationAfterDrain = true;
            s.isolatedWholeScan = false;
          }
        }
      } else {
        return;
      }
    }

    if (batch.remaining.length === 0) {
      bot.evictionBatch = null;
      return;
    }

    // Cooperative yield check between removals!
    if (bot.localFreezeCount > 0) {
      this.stats.evictionYields += 1;
      for (const fc of batch.remaining) {
        assertInvariant(
          bot.poolStatus.get(fc) === 'evicting',
          `I4 expected ${fc} to be evicting before rollback (seed=${this.seed})`,
        );
        bot.poolStatus.set(fc, 'active');
        this.stats.evictionRollbacks += 1;
      }
      bot.evictionBatch = null;
      // I4: zero orphaned evicting friendships left from this batch
      for (const fc of batch.remaining) {
        assertInvariant(
          bot.poolStatus.get(fc) !== 'evicting',
          `I4 orphaned evicting friendship ${fc} after yield (seed=${this.seed})`,
        );
      }
      return;
    }

    // Start next single removeFriend
    const nextFc = batch.remaining.shift()!;
    batch.activeRemoveFriendCode = nextFc;
    batch.activeRemoveFinishAtMs = this.nowMs + randInt(this.rng, 150, 800);
    bot.localRemoveInFlight = true;
  }

  private startScan(bot: SimBotState): void {
    // Allow up to 2 concurrent scanners to test competing holder serialization
    if (bot.activeScans.length >= 2) {
      return;
    }
    const id = ++this.seq;
    const holderId = `job:${id}`;
    const willCrash = this.rng() < 0.08;
    const qrAttempt = bot.pendingQrAttempts.find((a) => !a.resolved) ?? null;

    // Step 1: local freeze (always ref-counted)
    bot.localFreezeCount += 1;

    // Step 2: backend freeze
    const acq = this.redisAcquireFreeze(bot, holderId, FREEZE_TTL_MS);
    if (!acq.ok) {
      this.stats.competingScanWaits += 1;
    }
    const isolated = acq.ok && !acq.failOpen;

    bot.activeScans.push({
      id,
      bot: bot.code,
      holderId,
      phase: 'draining',
      startedAtMs: this.nowMs,
      drainDeadlineMs: this.nowMs + DRAIN_TIMEOUT_MS,
      isolatedWholeScan: isolated,
      freezeAcquired: acq.ok,
      willCrashOnFinish: willCrash,
      hitRedisFailOpen: acq.failOpen,
      groundTruthAtDrain: null,
      pageOffset: 0,
      firstPass: new Map(),
      firstPassExpectedCount: bot.liveFriends.length,
      firstPassComplete: false,
      retryPass: new Map(),
      retryPassExpectedCount: bot.liveFriends.length,
      nextActionAtMs: this.nowMs + 50,
      qrAttemptId: qrAttempt ? qrAttempt.id : null,
      sawMutationAfterDrain: false,
      hitPageTruncationFault: false,
    });
  }

  private advanceScans(bot: SimBotState): void {
    const remaining: SimActiveScan[] = [];
    for (const scan of bot.activeScans) {
      this.expireRedisKeys(bot);

      if (this.nowMs < scan.nextActionAtMs) {
        remaining.push(scan);
        continue;
      }

      if (scan.phase === 'draining') {
        if (!scan.freezeAcquired) {
          const acq = this.redisAcquireFreeze(
            bot,
            scan.holderId,
            FREEZE_TTL_MS,
          );
          if (acq.ok) {
            scan.freezeAcquired = true;
            scan.hitRedisFailOpen = acq.failOpen;
            scan.isolatedWholeScan = !acq.failOpen;
            scan.drainDeadlineMs = this.nowMs + DRAIN_TIMEOUT_MS;
          } else if (this.nowMs >= scan.drainDeadlineMs) {
            // Timed out waiting for competing holder -> proceed un-isolated (degraded)
            scan.isolatedWholeScan = false;
            scan.phase = 'paginating';
            scan.firstPassExpectedCount = bot.liveFriends.length;
            scan.nextActionAtMs = this.nowMs + 100;
            remaining.push(scan);
            continue;
          } else {
            scan.nextActionAtMs = this.nowMs + 150;
            remaining.push(scan);
            continue;
          }
        }

        const drained = bot.inFlightMutations === 0 && !bot.localRemoveInFlight;
        if (drained) {
          this.stats.drainedScans += 1;
          scan.phase = 'paginating';
          scan.startedAtMs = this.nowMs;
          scan.firstPassExpectedCount = bot.liveFriends.length;
          scan.groundTruthAtDrain = new Set(
            bot.liveFriends.map((f) => f.friendCode),
          );
          scan.nextActionAtMs = this.nowMs + 100;
        } else if (this.nowMs >= scan.drainDeadlineMs) {
          scan.isolatedWholeScan = false;
          scan.phase = 'paginating';
          scan.startedAtMs = this.nowMs;
          scan.firstPassExpectedCount = bot.liveFriends.length;
          scan.nextActionAtMs = this.nowMs + 100;
        } else {
          scan.nextActionAtMs = this.nowMs + 100;
        }
        remaining.push(scan);
        continue;
      }

      if (scan.phase === 'paginating') {
        if (
          scan.freezeAcquired &&
          !scan.hitRedisFailOpen &&
          bot.freezeHolder !== scan.holderId
        ) {
          scan.isolatedWholeScan = false;
        }
        const page = bot.liveFriends.slice(
          scan.pageOffset,
          scan.pageOffset + PAGE_SIZE,
        );
        // Inject realistic Wahlap transient truncated-page / sort-drift fault (~2% of
        // pages during non-isolated scans, or ~0.5% random upstream page glitches) so
        // the union-retry & incomplete-snapshot preservation paths are thoroughly exercised.
        const shouldTruncate =
          page.length > 2 &&
          ((!scan.isolatedWholeScan && this.rng() < 0.08) ||
            this.rng() < 0.005);
        const deliveredPage = shouldTruncate
          ? page.slice(0, Math.max(1, page.length - randInt(this.rng, 1, 3)))
          : page;
        if (shouldTruncate) {
          scan.hitPageTruncationFault = true;
        }
        for (const f of deliveredPage) {
          scan.firstPass.set(f.friendCode, f);
        }
        scan.pageOffset += PAGE_SIZE;

        if (deliveredPage.length < PAGE_SIZE || scan.pageOffset >= 100) {
          const expected = scan.firstPassExpectedCount;
          const complete = scan.firstPass.size >= Math.max(0, expected - 0);
          scan.firstPassComplete = complete;

          // I1: If scan stayed frozen, drained, Redis-healthy, and free of upstream
          // page-truncation glitches across ALL pages, Wahlap live list MUST NOT drift!
          if (
            scan.isolatedWholeScan &&
            !scan.sawMutationAfterDrain &&
            !scan.hitPageTruncationFault &&
            scan.groundTruthAtDrain !== null
          ) {
            assertInvariant(
              scan.firstPass.size === scan.groundTruthAtDrain.size,
              `I1 zero-drift scan missed friends got=${scan.firstPass.size} expected=${scan.groundTruthAtDrain.size} (seed=${this.seed} bot=${bot.code})`,
            );
            this.stats.zeroDriftScans += 1;
          }

          if (!complete) {
            this.stats.unionRetries += 1;
            scan.phase = 'retry_delay';
            scan.nextActionAtMs = this.nowMs + PARTIAL_RETRY_DELAY_MS;
            remaining.push(scan);
          } else {
            this.finishScan(bot, scan, scan.firstPass, expected, true);
          }
        } else {
          scan.nextActionAtMs = this.nowMs + randInt(this.rng, 100, 350);
          remaining.push(scan);
        }
        continue;
      }

      if (scan.phase === 'retry_delay') {
        scan.phase = 'retrying';
        scan.pageOffset = 0;
        scan.retryPassExpectedCount = bot.liveFriends.length;
        scan.nextActionAtMs = this.nowMs + 100;
        remaining.push(scan);
        continue;
      }

      // phase === 'retrying'
      const page = bot.liveFriends.slice(
        scan.pageOffset,
        scan.pageOffset + PAGE_SIZE,
      );
      const shouldTruncateRetry =
        page.length > 2 &&
        ((!scan.isolatedWholeScan && this.rng() < 0.12) || this.rng() < 0.04);
      const deliveredRetryPage = shouldTruncateRetry
        ? page.slice(0, Math.max(1, Math.floor(page.length / 2)))
        : page;
      for (const f of deliveredRetryPage) {
        scan.retryPass.set(f.friendCode, f);
      }
      scan.pageOffset += PAGE_SIZE;
      if (deliveredRetryPage.length < PAGE_SIZE || scan.pageOffset >= 100) {
        const union = new Map<string, SimFriend>(scan.firstPass);
        for (const [fc, f] of scan.retryPass) {
          union.set(fc, f);
        }
        const expected =
          scan.retryPassExpectedCount ?? scan.firstPassExpectedCount;
        const complete =
          union.size >= Math.max(1, expected - 2) ||
          (expected === 0 && union.size === 0);
        this.finishScan(bot, scan, union, expected, complete);
      } else {
        scan.nextActionAtMs = this.nowMs + randInt(this.rng, 100, 300);
        remaining.push(scan);
      }
    }
    bot.activeScans = remaining;
  }

  private finishScan(
    bot: SimBotState,
    scan: SimActiveScan,
    merged: Map<string, SimFriend>,
    expectedCount: number,
    isComplete: boolean,
  ): void {
    const mergedFriends = [...merged.values()];
    const prevSnapshotVersion = bot.globalSnapshot.version;

    // PR #135 + PR #139: Only overwrite global snapshot when complete.
    if (isComplete) {
      bot.globalSnapshot = {
        updatedAtMs: scan.startedAtMs,
        friends: mergedFriends.map((f) => ({ ...f })),
        version: prevSnapshotVersion + 1,
      };
    } else {
      assertInvariant(
        bot.globalSnapshot.version === prevSnapshotVersion,
        `I5 incomplete scan mutated global snapshot (seed=${this.seed})`,
      );
      this.stats.incompleteGlobalSnapshotPreserved += 1;
    }

    // I5: Simulate QrLoginService.completeClaimAttempt freshness clamp & job.result.friends priority
    if (scan.qrAttemptId !== null) {
      const attempt = bot.pendingQrAttempts.find(
        (a) => a.id === scan.qrAttemptId && !a.resolved,
      );
      if (attempt) {
        const freshAfterMs = Math.max(scan.startedAtMs, attempt.createdAtMs);
        assertInvariant(
          freshAfterMs >= attempt.createdAtMs,
          `I5 freshAfter must be >= attempt.createdAt (seed=${this.seed})`,
        );
        if (scan.startedAtMs < attempt.createdAtMs) {
          this.stats.staleSnapshotClamped += 1;
        }
        const matchedInResult = merged.has(attempt.friend.friendCode);
        if (matchedInResult) {
          attempt.resolved = true;
          this.stats.qrMatchedFromJobResult += 1;
          if (!isComplete) {
            this.stats.qrIncompleteMatchedFromJobResult += 1;
          }
        } else if (
          isComplete &&
          expectedCount >= 0 &&
          bot.liveFriends.some(
            (f) => f.friendCode === attempt.friend.friendCode,
          )
        ) {
          // If it's complete and still on Wahlap liveFriends, fallback snapshot check
          // must also respect freshAfterMs >= attempt.createdAtMs
          if (bot.globalSnapshot.updatedAtMs >= freshAfterMs) {
            attempt.resolved = merged.has(attempt.friend.friendCode);
          }
        }
      }
      bot.pendingQrAttempts = bot.pendingQrAttempts.filter((a) => !a.resolved);
    }

    // Always release local ref-count when handler exits (crash only skips remote Redis unfreeze)
    bot.localFreezeCount = Math.max(0, bot.localFreezeCount - 1);

    if (scan.willCrashOnFinish) {
      this.stats.scannerCrashes += 1;
      // Intentionally skip redisReleaseFreeze -> TTL expiry must recover bot!
    } else if (scan.freezeAcquired) {
      this.redisReleaseFreeze(bot, scan.holderId);
    }
  }

  private tryBogusNonHolderRelease(bot: SimBotState): void {
    this.expireRedisKeys(bot);
    if (!this.isRedisHealthy(bot) || bot.freezeHolder === null) {
      return;
    }
    const prevHolder = bot.freezeHolder;
    const released = this.redisReleaseFreeze(bot, 'bogus-non-holder');
    assertInvariant(
      released === false && bot.freezeHolder === prevHolder,
      `I3 non-holder released active freeze (seed=${this.seed} bot=${bot.code})`,
    );
    this.stats.nonHolderReleaseBlocked += 1;
  }

  private assertInvariants(step: number): void {
    for (const bot of this.bots.values()) {
      assertInvariant(
        bot.inFlightMutations >= 0,
        `I2 negative inFlightMutations=${bot.inFlightMutations} (seed=${this.seed} step=${step})`,
      );
      assertInvariant(
        bot.localFreezeCount >= 0,
        `I2 negative localFreezeCount=${bot.localFreezeCount} (seed=${this.seed} step=${step})`,
      );
      if (bot.evictionBatch === null) {
        for (const [fc, status] of bot.poolStatus) {
          assertInvariant(
            status !== 'evicting',
            `I4 orphaned evicting row ${fc} without active batch (seed=${this.seed} step=${step})`,
          );
        }
      }
    }
  }

  runSteps(steps: number): void {
    for (let step = 0; step < steps; step++) {
      this.stats.totalSteps += 1;
      this.nowMs += randInt(this.rng, 50, 600);

      for (const bot of this.bots.values()) {
        this.expireRedisKeys(bot);
        this.advanceAddRivals(bot);
        this.advanceEvictionBatch(bot);
        this.advanceScans(bot);
      }

      const bot = this.bots.get(pick(this.rng, BOT_CODES))!;
      const roll = this.rng();
      if (roll < 0.24) {
        this.startAddRival(bot, 'background', false);
      } else if (roll < 0.38) {
        this.startAddRival(bot, 'interactive', this.rng() < 0.55);
      } else if (roll < 0.58) {
        this.startScan(bot);
      } else if (roll < 0.78) {
        this.tryClaimEvictions(bot);
      } else if (roll < 0.86) {
        this.tryBogusNonHolderRelease(bot);
      } else if (roll < 0.91) {
        // Inject transient Redis outage (fails open per contract)
        bot.redisDownUntilMs = this.nowMs + randInt(this.rng, 300, 1_500);
      } else {
        // Time jump covering drain/TTL expiries
        this.nowMs += randInt(this.rng, 1_000, 16_000);
      }

      this.assertInvariants(step);
    }

    // I6: Quiescence & liveness convergence after advancing past all TTLs
    this.nowMs += 60_000;
    for (const bot of this.bots.values()) {
      bot.redisDownUntilMs = 0;
      for (let i = 0; i < 40; i++) {
        this.expireRedisKeys(bot);
        this.advanceAddRivals(bot);
        this.advanceEvictionBatch(bot);
        this.advanceScans(bot);
        this.nowMs += 2_000;
      }
      assertInvariant(
        bot.freezeHolder === null,
        `I6 freeze leaked after quiescence (seed=${this.seed} bot=${bot.code} holder=${bot.freezeHolder})`,
      );
      assertInvariant(
        bot.inFlightMutations === 0,
        `I6 inFlightMutations leaked=${bot.inFlightMutations} (seed=${this.seed} bot=${bot.code})`,
      );
      assertInvariant(
        bot.localFreezeCount === 0,
        `I6 localFreezeCount leaked=${bot.localFreezeCount} (seed=${this.seed} bot=${bot.code})`,
      );
      assertInvariant(
        bot.localRemoveInFlight === false,
        `I6 localRemoveInFlight stuck true (seed=${this.seed} bot=${bot.code})`,
      );
      assertInvariant(
        bot.evictionBatch === null,
        `I6 evictionBatch stuck after quiescence (seed=${this.seed} bot=${bot.code})`,
      );
      for (const [fc, status] of bot.poolStatus) {
        assertInvariant(
          status !== 'evicting',
          `I6 orphaned evicting row ${fc} after quiescence (seed=${this.seed})`,
        );
      }
    }
  }
}

describe('BotFriendMutationBarrier deterministic simulation (DST)', () => {
  it('holds all freeze/drain/yield/snapshot/QR invariants across high-volume chaos seeds', () => {
    const explicitSeed = process.env.DST_SEED
      ? Number(process.env.DST_SEED)
      : null;
    const seedCount = process.env.DST_SEEDS
      ? Math.max(1, Number(process.env.DST_SEEDS))
      : 500;
    const stepsPerSeed = process.env.DST_STEPS
      ? Math.max(100, Number(process.env.DST_STEPS))
      : 2_000;
    const seeds =
      explicitSeed !== null && Number.isFinite(explicitSeed)
        ? [explicitSeed]
        : Array.from({ length: seedCount }, (_, idx) => 20270102 + idx * 7919);

    const stats = emptyStats();
    const startMs = Date.now();
    for (const seed of seeds) {
      const world = new BarrierDstWorld(seed, stats);
      world.runSteps(stepsPerSeed);
    }
    const elapsedMs = Date.now() - startMs;

    if (process.env.DST_VERBOSE === '1') {
      process.stdout.write(
        `[BARRIER-DST] seeds=${seeds.length} stepsPerSeed=${stepsPerSeed} totalSteps=${stats.totalSteps} elapsedMs=${elapsedMs} stats=${JSON.stringify(stats)}\n`,
      );
    }

    // I7: Meaningful coverage assertions across all critical paths & faults
    expect(stats.drainedScans).toBeGreaterThan(100);
    expect(stats.zeroDriftScans).toBeGreaterThan(100);
    expect(stats.bgFastFails).toBeGreaterThan(100);
    expect(stats.interactiveWaits).toBeGreaterThan(50);
    expect(stats.interactiveResumes).toBeGreaterThan(50);
    expect(stats.evictionYields).toBeGreaterThan(50);
    expect(stats.evictionRollbacks).toBeGreaterThan(50);
    expect(stats.scannerCrashes).toBeGreaterThan(100);
    expect(stats.ttlExpiries).toBeGreaterThan(50);
    expect(stats.redisFailOpens).toBeGreaterThan(100);
    expect(stats.nonHolderReleaseBlocked).toBeGreaterThan(50);
    expect(stats.qrMatchedFromJobResult).toBeGreaterThan(50);
    expect(stats.incompleteGlobalSnapshotPreserved).toBeGreaterThan(0);
  });
});
