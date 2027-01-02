import { MINUTE_MS } from '../auto-update-v2.config';
import {
  onCreditDetected,
  onProbeUnchanged,
  subtractDiffs,
  unionSortedDiffs,
  type V2PllSnapshot,
} from '../services/auto-update-v2-pll.policy';

describe('Auto-Update V2 End-to-End Lifecycle Simulation', () => {
  it('runs map hit -> rival diff -> export1 -> enrich -> concurrent diff -> set-diff removal -> cooling settle', () => {
    const t0 = new Date('2027-01-04T09:00:00Z');
    const exportsTriggered: string[] = [];
    const triggerExport = (version: number) => {
      exportsTriggered.push(`v${version}`);
    };

    let state: V2PllSnapshot = {
      state: 'idle',
      probeMode: 'map',
      mapFrozenStreak: 0,
      nextProbeAt: t0,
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
      lastFullEnrichAt: new Date(t0.getTime() - 2 * 86_400_000),
      lastActivityAt: t0,
    };

    // 1. Map hit -> Rival diff (scoreVersion=101, diff=[3])
    const hit1 = onCreditDetected(state, t0, {
      sessionIdIfNew: 'sess-e2e',
      probeKind: 'map',
      mapOnly: false,
      hadRivalChange: true,
    });
    state = { ...state, ...hit1.patch };
    triggerExport(101);
    let dirtyDiffs = unionSortedDiffs([], [3]);
    const inFlightDiffs = [...dirtyDiffs];

    // 2. Concurrent new credit arrives before DXNet completes (diff=[4])
    const t1 = new Date(t0.getTime() + 12 * MINUTE_MS);
    const hit2 = onCreditDetected(state, t1, {
      sessionIdIfNew: 'sess-e2e-2',
      probeKind: 'map',
      mapOnly: true,
      hadRivalChange: false,
    });
    state = { ...state, ...hit2.patch };
    dirtyDiffs = unionSortedDiffs(dirtyDiffs, [4]);

    // 3. First DXNet job completes with requestedDiffs=[3] -> only 3 removed, 4 preserved!
    dirtyDiffs = subtractDiffs(dirtyDiffs, inFlightDiffs);
    triggerExport(102);
    expect(dirtyDiffs).toEqual([4]);

    // 4. Second DXNet job clears [4]
    dirtyDiffs = subtractDiffs(dirtyDiffs, [4]);
    expect(dirtyDiffs).toEqual([]);

    // 5. Session goes idle after cooling timeout -> triggers full enrich because map-only credit occurred
    const tCooling = new Date(t1.getTime() + 45 * MINUTE_MS);
    const settled = onProbeUnchanged(state, tCooling, 'map', { rating: 15500 });
    expect(settled.transitionedToCooling).toBe(true);
    expect(settled.triggerFullEnrich).toBe(true);
    expect(exportsTriggered).toEqual(['v101', 'v102']);
  });
});
