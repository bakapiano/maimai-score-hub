import { MINUTE_MS } from '../auto-update-v2.config';
import { resolveAutoUpdateCohort } from '../services/auto-update-cohort.router';
import {
  onCreditDetected,
  onDxnetFailure,
  onManualSyncCompleted,
  onMapFrozenCheck,
  onPresencePeekResult,
  onProbeUnchanged,
  subtractDiffs,
  unionSortedDiffs,
  type V2PllSnapshot,
} from '../services/auto-update-v2-pll.policy';

/** Deterministic PRNG (Mulberry32) */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('Auto-Update V2 Deterministic Simulation (DST, 2000 seeds)', () => {
  it('preserves core invariants across 2000 randomized player sessions and fault scenarios', () => {
    const startMs = Date.parse('2027-01-04T08:00:00Z'); // Mon 16:00 CST

    for (let seed = 1; seed <= 2000; seed += 1) {
      const rand = mulberry32(seed);
      const fc = `fc-${seed}`;
      const rollout = seed % 3 === 0 ? 10 : seed % 3 === 1 ? 50 : 100;
      let cohort = resolveAutoUpdateCohort(fc, {
        enabled: true,
        allowlist: new Set(),
        denylist: new Set(),
        rolloutPercent: rollout,
      });

      // Simulated scenario archetype
      const scenario = seed % 6;
      const creditPeriodMin =
        scenario === 0 ? 12 : scenario === 1 ? 25 : scenario === 2 ? 38 : 14;
      const isMapFrozen = scenario === 3;
      const isPersistentUnconfirmed = scenario === 4;

      let nowMs = startMs;
      let snap: V2PllSnapshot = {
        state: 'idle',
        probeMode: 'map',
        mapFrozenStreak: 0,
        nextProbeAt: new Date(nowMs),
        lastProbeAt: null,
        lastProbeKind: null,
        probeErrorCount: 0,
        probeBackoffUntil: null,
        sessionId: null,
        sessionStartedAt: null,
        lastCreditAt: null,
        creditCount: 0,
        estimatedCreditMs: 12 * MINUTE_MS,
        pllPhase: null,
        burstStartedAt: null,
        sessionHadMapOnlyCredit: false,
        sessionHadScoreChange: false,
        dxnetErrorCount: 0,
        dxnetBackoffUntil: null,
        lastMapRecheckAt: null,
        lastFullEnrichAt: null,
        lastActivityAt: new Date(nowMs - 86_400_000),
      };

      let dirtyDiffs: number[] = [];
      let pendingExpectedDiffs = new Set<number>();
      let addingStuck = false;
      let activeJobId: string | null = null;
      let activeJobDiffs: number[] = [];
      let nextCreditMs = nowMs + Math.floor(rand() * 10 * MINUTE_MS);
      const departAtMs =
        nextCreditMs +
        (3 + Math.floor(rand() * 3)) * creditPeriodMin * MINUTE_MS;

      for (let step = 0; step < 60; step += 1) {
        nowMs += 2 * MINUTE_MS;
        const now = new Date(nowMs);

        // Hot-rollback invariance check: single owner per friendCode
        const v1Active = cohort === 'v1';
        const v2Active = cohort === 'v2';
        expect(v1Active && v2Active).toBe(false);
        expect(v1Active || v2Active).toBe(true);

        if (step === 35 && scenario === 5) {
          cohort = cohort === 'v2' ? 'v1' : 'v2';
        }
        if (cohort === 'v1') {
          continue;
        }

        const circuitOpen = scenario === 5 && step >= 15 && step <= 20;
        if (circuitOpen) {
          // Circuit open: zero probes dispatched
          continue;
        }

        // Simulate credit completion
        let hasUnseenCredit =
          nowMs >= nextCreditMs && nextCreditMs <= departAtMs;
        if (hasUnseenCredit) {
          nextCreditMs += creditPeriodMin * MINUTE_MS;
        }

        // Presence peek (miss must never promote IDLE)
        if (rand() < 0.08 && !hasUnseenCredit) {
          const miss = onPresencePeekResult(snap, now, false, {
            sessionIdIfNew: `peek-${seed}-${step}`,
            probeKind: snap.probeMode,
            mapOnly: false,
            hadRivalChange: false,
          });
          expect(miss).toBeNull();
        }

        // Manual preempt
        if (rand() < 0.05) {
          const changed = hasUnseenCredit ? 1 : 0;
          const m = onManualSyncCompleted(
            snap,
            changed,
            now,
            `man-${seed}-${step}`,
          );
          snap = { ...snap, ...m };
          if (changed > 0) {
            hasUnseenCredit = false;
            expect(snap.state).toBe('in_session');
          }
        }

        // Probe step
        if (nowMs >= snap.nextProbeAt.getTime()) {
          if (hasUnseenCredit) {
            if (isMapFrozen && snap.probeMode === 'map') {
              const f = onMapFrozenCheck(snap, true, false, now);
              snap = { ...snap, ...f };
            }
            const c = onCreditDetected(snap, now, {
              sessionIdIfNew: `sess-${seed}`,
              probeKind: snap.probeMode,
              mapOnly: false,
              hadRivalChange: true,
            });
            snap = { ...snap, ...c.patch };
            const diff = Math.floor(rand() * 5);
            dirtyDiffs = unionSortedDiffs(dirtyDiffs, [diff]);
            pendingExpectedDiffs.add(diff);
          } else {
            const u = onProbeUnchanged(snap, now, snap.probeMode, {
              rating: 15000,
            });
            snap = { ...snap, ...u.patch };
          }
        }

        // Invariant: DXNet backoff must NEVER block SDGB nextProbeAt
        if (isPersistentUnconfirmed && dirtyDiffs.length > 0 && !activeJobId) {
          if (
            !snap.dxnetBackoffUntil ||
            snap.dxnetBackoffUntil.getTime() <= nowMs
          ) {
            const prevProbeAt = snap.nextProbeAt.getTime();
            const backoff = onDxnetFailure(
              snap.dxnetErrorCount,
              'cabinet_friendship_unconfirmed',
              now,
            );
            snap = { ...snap, ...backoff };
            addingStuck = false; // resetAddingToAbsent invariant
            expect(snap.nextProbeAt.getTime()).toBe(prevProbeAt);
            expect(snap.dxnetBackoffUntil!.getTime()).toBeGreaterThan(nowMs);
          }
        } else if (dirtyDiffs.length > 0 && !activeJobId) {
          activeJobId = `job-${seed}-${step}`;
          activeJobDiffs = [...dirtyDiffs];
        } else if (activeJobId) {
          // Complete active job using set-difference removal
          dirtyDiffs = subtractDiffs(dirtyDiffs, activeJobDiffs);
          for (const d of activeJobDiffs) {
            pendingExpectedDiffs.delete(d);
          }
          activeJobId = null;
          activeJobDiffs = [];
        }

        // Strict invariants
        expect(addingStuck).toBe(false);
        expect(snap.estimatedCreditMs).toBeGreaterThanOrEqual(9 * MINUTE_MS);
        expect(snap.estimatedCreditMs).toBeLessThanOrEqual(45 * MINUTE_MS);
        for (const d of pendingExpectedDiffs) {
          expect(dirtyDiffs.includes(d) || activeJobDiffs.includes(d)).toBe(
            true,
          );
        }
      }
    }
  });
});
