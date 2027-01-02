import { DAY_MS, HOUR_MS, MINUTE_MS } from '../auto-update-v2.config';
import {
  computeCoolingTimeoutMs,
  onCreditDetected,
  onDxnetFailure,
  onManualSyncCompleted,
  onMapFrozenCheck,
  onPresencePeekResult,
  onProbeUnchanged,
  shouldRecheckMap,
  shouldRunPresencePeek,
  shouldTriggerFullEnrichOnCooling,
  subtractDiffs,
  unionSortedDiffs,
  updateEstimatedCreditMs,
  type V2PllSnapshot,
} from '../services/auto-update-v2-pll.policy';

function makeSnap(overrides: Partial<V2PllSnapshot> = {}): V2PllSnapshot {
  const now = new Date('2027-01-04T09:00:00Z'); // Mon 17:00 CST
  return {
    state: 'idle',
    probeMode: 'map',
    mapFrozenStreak: 0,
    nextProbeAt: now,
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
    lastActivityAt: now,
    ...overrides,
  };
}

describe('AutoUpdateV2PllPolicy', () => {
  it('EMA-updates credit interval within [9m, 45m] and clamps cooling to [40m, 60m]', () => {
    expect(updateEstimatedCreditMs(12 * MINUTE_MS, 22 * MINUTE_MS)).toBe(
      16 * MINUTE_MS,
    );
    expect(updateEstimatedCreditMs(12 * MINUTE_MS, 3 * MINUTE_MS)).toBe(
      12 * MINUTE_MS,
    );
    expect(updateEstimatedCreditMs(12 * MINUTE_MS, 90 * MINUTE_MS)).toBe(
      12 * MINUTE_MS,
    );
    expect(computeCoolingTimeoutMs(12 * MINUTE_MS)).toBe(40 * MINUTE_MS);
    expect(computeCoolingTimeoutMs(25 * MINUTE_MS)).toBe(50 * MINUTE_MS);
    expect(computeCoolingTimeoutMs(40 * MINUTE_MS)).toBe(60 * MINUTE_MS);
  });

  it('transitions idle -> in_session (dead_zone -> syncing -> burst -> queue_backoff -> idle)', () => {
    const t0 = new Date('2027-01-04T09:00:00Z');
    const c1 = onCreditDetected(makeSnap(), t0, {
      sessionIdIfNew: 's1',
      probeKind: 'map',
      mapOnly: false,
      hadRivalChange: true,
    });
    expect(c1.enteredSession).toBe(true);
    expect(c1.patch.pllPhase).toBe('dead_zone');
    expect(c1.patch.nextProbeAt!.getTime() - t0.getTime()).toBe(
      9.5 * MINUTE_MS,
    );

    // After dead_zone on credit 1 -> syncing (45s)
    let snap = makeSnap(c1.patch);
    const t1 = new Date(t0.getTime() + 9.5 * MINUTE_MS);
    const u1 = onProbeUnchanged(snap, t1, 'map', { rating: 15500 });
    expect(u1.patch.pllPhase).toBe('syncing');
    expect(u1.patch.nextProbeAt!.getTime() - t1.getTime()).toBe(45_000);

    // Credit 2 locks T_hat and enables burst (30s for 6m)
    const t2 = new Date(t0.getTime() + 14 * MINUTE_MS);
    const c2 = onCreditDetected(makeSnap({ ...snap, ...u1.patch }), t2, {
      sessionIdIfNew: 's2',
      probeKind: 'map',
      mapOnly: false,
      hadRivalChange: true,
    });
    expect(c2.patch.sessionId).toBe('s1');
    expect(c2.patch.creditCount).toBe(2);

    snap = makeSnap(c2.patch);
    const t3 = new Date(t2.getTime() + 11 * MINUTE_MS);
    const u2 = onProbeUnchanged(snap, t3, 'map', { rating: 15500 });
    expect(u2.patch.pllPhase).toBe('burst');
    expect(u2.patch.nextProbeAt!.getTime() - t3.getTime()).toBe(30_000);

    // After 6m burst window -> queue_backoff (105s)
    const t4 = new Date(t3.getTime() + 6.1 * MINUTE_MS);
    const u3 = onProbeUnchanged(makeSnap({ ...snap, ...u2.patch }), t4, 'map', {
      rating: 15500,
    });
    expect(u3.patch.pllPhase).toBe('queue_backoff');
    expect(u3.patch.nextProbeAt!.getTime() - t4.getTime()).toBe(105_000);

    // After cooling timeout -> idle (no post-session cooldown penalty!)
    const t5 = new Date(t2.getTime() + 45 * MINUTE_MS);
    const u4 = onProbeUnchanged(makeSnap({ ...snap, ...u3.patch }), t5, 'map', {
      rating: 15500,
    });
    expect(u4.transitionedToCooling).toBe(true);
    expect(u4.patch.state).toBe('idle');
    expect(u4.shouldVerifyRivalOnCooling).toBe(true);
    expect(u4.patch.nextProbeAt!.getTime() - t5.getTime()).toBe(10 * MINUTE_MS);
  });

  it('applies conditional full enrich on cooling (map-only, 7d map, 3d rival)', () => {
    const now = new Date('2027-01-04T09:00:00Z');
    expect(
      shouldTriggerFullEnrichOnCooling(
        {
          probeMode: 'map',
          sessionHadMapOnlyCredit: true,
          sessionHadScoreChange: false,
          lastFullEnrichAt: now,
        },
        now,
      ),
    ).toBe(true);
    expect(
      shouldTriggerFullEnrichOnCooling(
        {
          probeMode: 'map',
          sessionHadMapOnlyCredit: false,
          sessionHadScoreChange: true,
          lastFullEnrichAt: new Date(now.getTime() - 2 * DAY_MS),
        },
        now,
      ),
    ).toBe(false);
    expect(
      shouldTriggerFullEnrichOnCooling(
        {
          probeMode: 'map',
          sessionHadMapOnlyCredit: false,
          sessionHadScoreChange: true,
          lastFullEnrichAt: new Date(now.getTime() - 8 * DAY_MS),
        },
        now,
      ),
    ).toBe(true);
    expect(
      shouldTriggerFullEnrichOnCooling(
        {
          probeMode: 'rival',
          sessionHadMapOnlyCredit: false,
          sessionHadScoreChange: true,
          lastFullEnrichAt: new Date(now.getTime() - 4 * DAY_MS),
        },
        now,
      ),
    ).toBe(true);
  });

  it('auto-switches map -> rival after 2 frozen checks and recovers after 7d map growth', () => {
    const now = new Date('2027-01-04T09:00:00Z');
    const s1 = onMapFrozenCheck(makeSnap(), true, false, now);
    expect(s1.probeMode).toBe('map');
    expect(s1.mapFrozenStreak).toBe(1);

    const s2 = onMapFrozenCheck({ ...makeSnap(), ...s1 }, true, false, now);
    expect(s2.probeMode).toBe('rival');
    expect(s2.switchedTo).toBe('rival');

    expect(
      shouldRecheckMap(
        { probeMode: 'rival', lastMapRecheckAt: now },
        new Date(now.getTime() + 6 * DAY_MS),
      ),
    ).toBe(false);
    expect(
      shouldRecheckMap(
        { probeMode: 'rival', lastMapRecheckAt: now },
        new Date(now.getTime() + 8 * DAY_MS),
      ),
    ).toBe(true);

    const recovered = onMapFrozenCheck(
      { ...makeSnap(), ...s2 },
      false,
      true,
      new Date(now.getTime() + 8 * DAY_MS),
    );
    expect(recovered.probeMode).toBe('map');
    expect(recovered.mapFrozenStreak).toBe(0);
    expect(recovered.switchedTo).toBe('map');
  });

  it('handles DXNet exponential backoff independently, Peek-and-Promote, and dirty_diffs set ops', () => {
    const now = new Date('2027-01-04T09:00:00Z');
    const b1 = onDxnetFailure(0, 'cabinet_friendship_unconfirmed', now);
    const b2 = onDxnetFailure(
      b1.dxnetErrorCount,
      'cabinet_friendship_unconfirmed',
      now,
    );
    const b6 = onDxnetFailure(5, 'cabinet_friendship_unconfirmed', now);
    expect(b1.dxnetBackoffUntil!.getTime() - now.getTime()).toBe(1 * HOUR_MS);
    expect(b2.dxnetBackoffUntil!.getTime() - now.getTime()).toBe(2 * HOUR_MS);
    expect(b6.dxnetBackoffUntil!.getTime() - now.getTime()).toBe(24 * HOUR_MS);

    expect(
      onPresencePeekResult(makeSnap(), now, false, {
        sessionIdIfNew: 's-miss',
        probeKind: 'map',
        mapOnly: false,
        hadRivalChange: false,
      }),
    ).toBeNull();

    const freshDeadZone = makeSnap({
      state: 'in_session',
      pllPhase: 'dead_zone',
      lastCreditAt: new Date(now.getTime() - 2 * MINUTE_MS),
    });
    expect(shouldRunPresencePeek(freshDeadZone, now)).toBe(false);

    const manualNoDiff = onManualSyncCompleted(
      makeSnap({ dxnetErrorCount: 3, dxnetBackoffUntil: now }),
      0,
      now,
      's-manual',
    );
    expect(manualNoDiff.dxnetErrorCount).toBe(0);
    expect(manualNoDiff.state).toBeUndefined();

    const union = unionSortedDiffs([3], [4, 3, 2]);
    expect(union).toEqual([2, 3, 4]);
    expect(subtractDiffs(union, [3])).toEqual([2, 4]);
  });
});
