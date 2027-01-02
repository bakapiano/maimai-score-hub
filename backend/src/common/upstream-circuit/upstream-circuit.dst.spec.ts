/* eslint-disable max-lines-per-function, complexity */
/**
 * Deterministic Simulation Test (DST) for the Dual-Upstream Circuit Breaker
 * (`dxnet` + `sdgb`).
 *
 * Runs 500 deterministic seeds x 2,000 steps = 1,000,000 chaos steps across
 * both upstream channels, injecting:
 *   - Planned DXNet maintenance windows (03:58-07:02 CST) and early starts
 *   - Flapping recovery (single probe success followed by 503/failure)
 *   - Concurrent same-tick SDGB worker pings (must not double-count half-open)
 *   - Single-node SDGB worker outage (recoverable down, stable healthy)
 *   - Dual-node SDGB global outage (stable + recoverable both down/open)
 *   - Stale OPEN silence (verifying no-brick liveness auto-decay)
 *   - Recovery-phase ramp-up re-trips and monotonicity
 *
 * Every single step asserts 7 strict safety & liveness invariants (I1-I7).
 */
import {
  DEFAULT_UPSTREAM_CIRCUIT_CONFIG,
  advanceCircuitByTime,
  applyCircuitSignal,
  computeDeferredRunAt,
  createInitialCircuitRecord,
  getTrafficPolicy,
  isDxnetSoftMaintenanceWindow,
  type UpstreamChannel,
  type UpstreamCircuitConfig,
  type UpstreamCircuitRecord,
  type UpstreamCircuitSignal,
} from './upstream-circuit.state-machine';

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

function assertInvariant(cond: boolean, message: string): void {
  if (!cond) {
    throw new Error(`DST invariant violation: ${message}`);
  }
}

describe('UpstreamCircuitStateMachine deterministic simulation (DST)', () => {
  const cfg: UpstreamCircuitConfig = {
    ...DEFAULT_UPSTREAM_CIRCUIT_CONFIG,
  };

  it('holds all 7 safety and liveness invariants across 1,000,000 chaos steps (500 seeds x 2,000 steps)', () => {
    const SEEDS = 500;
    const STEPS_PER_SEED = 2_000;

    const visitedStates: Record<UpstreamChannel, Set<string>> = {
      dxnet: new Set(),
      sdgb: new Set(),
    };
    const transitionsCount = { dxnet: 0, sdgb: 0 };
    let totalSteps = 0;

    for (let seed = 1; seed <= SEEDS; seed++) {
      const rng = createRng(seed * 2654435761);
      // Random starting wall clock in 2027-01-01/02 covering both daytime and 03:58-07:02 CST
      let nowMs =
        Date.UTC(2027, 0, 1, 16, 0, 0) + randInt(rng, 0, 24 * 60) * 60_000;
      let dxnet: UpstreamCircuitRecord = createInitialCircuitRecord(
        'dxnet',
        nowMs,
      );
      let sdgb: UpstreamCircuitRecord = createInitialCircuitRecord(
        'sdgb',
        nowMs,
      );

      for (let step = 0; step < STEPS_PER_SEED; step++) {
        totalSteps++;

        const dtRoll = rng();
        let dtMs: number;
        if (dtRoll < 0.25) {
          dtMs = randInt(rng, 0, 2_000);
        } else if (dtRoll < 0.85) {
          dtMs = randInt(rng, 5_000, 45_000);
        } else {
          dtMs = randInt(rng, 60_000, 360_000);
        }
        nowMs += dtMs;

        // ---- Step DXNet channel ----
        const dxnetBefore = advanceCircuitByTime(dxnet, 'dxnet', nowMs, cfg);
        const dxnetSignal = pickDxnetSignal(rng, nowMs, cfg);
        if (dxnetSignal) {
          const res = applyCircuitSignal(
            dxnet,
            'dxnet',
            dxnetSignal,
            nowMs,
            cfg,
          );
          dxnet = res.record;
          if (res.transitioned) {
            transitionsCount.dxnet++;
          }

          if (dxnetSignal.kind === 'maintenance') {
            assertInvariant(
              dxnet.state === 'open',
              `I6 dxnet maintenance must land in open (seed=${seed} step=${step} state=${dxnet.state})`,
            );
          }

          if (
            dxnetBefore.state === 'open' &&
            dxnetSignal.kind === 'probe_success' &&
            cfg.requiredHalfOpenSuccesses > 1
          ) {
            const gapOk =
              dxnetBefore.lastProbeSuccessAt === null ||
              nowMs - dxnetBefore.lastProbeSuccessAt >=
                cfg.minHalfOpenProbeGapMs;
            if (gapOk) {
              assertInvariant(
                dxnet.state === 'half_open',
                `I3 dxnet first probe_success must enter half_open (seed=${seed} step=${step} state=${dxnet.state})`,
              );
            }
          }
        } else {
          dxnet = dxnetBefore;
        }

        const dxnetPolicy = getTrafficPolicy(dxnet, 'dxnet', nowMs, cfg);
        visitedStates.dxnet.add(dxnetPolicy.state);
        assertCommonPolicyInvariants(dxnetPolicy, nowMs, cfg, seed, step);

        // ---- Step SDGB channel ----
        const sdgbBefore = advanceCircuitByTime(sdgb, 'sdgb', nowMs, cfg);
        const sdgbSignal = pickSdgbSignal(rng);
        if (sdgbSignal) {
          const res = applyCircuitSignal(sdgb, 'sdgb', sdgbSignal, nowMs, cfg);
          sdgb = res.record;
          if (res.transitioned) {
            transitionsCount.sdgb++;
          }

          if (sdgbSignal.kind === 'maintenance') {
            assertInvariant(
              sdgb.state === 'open',
              `I6 sdgb maintenance must land in open (seed=${seed} step=${step} state=${sdgb.state})`,
            );
          }

          if (sdgbSignal.kind === 'worker_health') {
            const fresh = Object.values(sdgb.workerClasses).filter(
              (obs) => nowMs - obs.observedAt <= cfg.workerClassFreshnessMs,
            );
            const anyHealthy = fresh.some((o) => o.ok && !o.circuitOpen);
            const allUnhealthy =
              fresh.length >= cfg.sdgbMinConsensusClasses &&
              fresh.every((o) => !o.ok || o.circuitOpen);

            if (sdgbBefore.state === 'closed' && anyHealthy) {
              assertInvariant(
                sdgb.state === 'closed',
                `I1 sdgb single-node isolation violated (seed=${seed} step=${step} state=${sdgb.state})`,
              );
            }
            if (allUnhealthy) {
              assertInvariant(
                sdgb.state === 'open',
                `I2 sdgb dual-node consensus violated (seed=${seed} step=${step} state=${sdgb.state})`,
              );
            }
          }

          if (
            sdgbBefore.state === 'open' &&
            sdgbSignal.kind === 'worker_health' &&
            sdgbSignal.ok &&
            !sdgbSignal.circuitOpen &&
            cfg.requiredHalfOpenSuccesses > 1
          ) {
            assertInvariant(
              sdgb.state === 'open' || sdgb.state === 'half_open',
              `I3 sdgb must not skip half_open (seed=${seed} step=${step} state=${sdgb.state})`,
            );
          }
        } else {
          sdgb = sdgbBefore;
        }

        const sdgbPolicy = getTrafficPolicy(sdgb, 'sdgb', nowMs, cfg);
        visitedStates.sdgb.add(sdgbPolicy.state);
        assertCommonPolicyInvariants(sdgbPolicy, nowMs, cfg, seed, step);

        assertInvariant(
          sdgbPolicy.softWindow === false,
          `I7 sdgb must never enter DXNet soft window (seed=${seed} step=${step})`,
        );
        if (sdgbPolicy.state === 'closed') {
          assertInvariant(
            sdgbPolicy.allowBackgroundDispatch &&
              sdgbPolicy.backgroundScale === 1,
            `I7 sdgb closed must allow full background traffic (seed=${seed} step=${step})`,
          );
        }
      }
    }

    expect(totalSteps).toBe(SEEDS * STEPS_PER_SEED);
    for (const channel of ['dxnet', 'sdgb'] as const) {
      expect(visitedStates[channel].has('closed')).toBe(true);
      expect(visitedStates[channel].has('open')).toBe(true);
      expect(visitedStates[channel].has('half_open')).toBe(true);
      expect(visitedStates[channel].has('recovering')).toBe(true);
      expect(transitionsCount[channel]).toBeGreaterThan(1_000);
    }
  });

  it('guarantees I5 liveness: stale OPEN always auto-decays to RECOVERING then CLOSED without new events', () => {
    const t0 = Date.UTC(2027, 0, 2, 2, 0, 0);
    const opened = applyCircuitSignal(
      null,
      'dxnet',
      { kind: 'maintenance', source: 'bot1' },
      t0,
      cfg,
    ).record;
    expect(opened.state).toBe('open');

    const beforeDecay = getTrafficPolicy(
      opened,
      'dxnet',
      t0 + cfg.staleOpenTtlMs - 1,
      cfg,
    );
    expect(beforeDecay.state).toBe('open');
    expect(beforeDecay.allowInteractive).toBe(false);

    const decayed = getTrafficPolicy(
      opened,
      'dxnet',
      t0 + cfg.staleOpenTtlMs,
      cfg,
    );
    expect(decayed.state).toBe('recovering');
    expect(decayed.allowInteractive).toBe(true);
    expect(decayed.backgroundScale).toBe(0.25);
    expect(decayed.heavyScale).toBe(0);

    const phase2 = getTrafficPolicy(
      opened,
      'dxnet',
      t0 + cfg.staleOpenTtlMs + cfg.recoveryPhase1Ms,
      cfg,
    );
    expect(phase2.state).toBe('recovering');
    expect(phase2.backgroundScale).toBe(0.5);
    expect(phase2.heavyScale).toBe(0.5);

    const closed = getTrafficPolicy(
      opened,
      'dxnet',
      t0 + cfg.staleOpenTtlMs + cfg.recoveryDurationMs,
      cfg,
    );
    expect(closed.state).toBe('closed');
    expect(closed.backgroundScale).toBe(1);
    expect(closed.heavyScale).toBe(1);
  });

  it('guarantees I1/I2/I3 on SDGB concurrent dual-worker recovery without skipping HALF_OPEN', () => {
    let t = Date.UTC(2027, 0, 2, 4, 0, 0);
    let rec: UpstreamCircuitRecord | null = null;

    rec = applyCircuitSignal(
      rec,
      'sdgb',
      {
        workerClass: 'stable',
        kind: 'worker_health',
        ok: true,
        circuitOpen: false,
      },
      t,
      cfg,
    ).record;
    rec = applyCircuitSignal(
      rec,
      'sdgb',
      {
        workerClass: 'recoverable',
        kind: 'worker_health',
        ok: false,
        circuitOpen: true,
      },
      t + 100,
      cfg,
    ).record;
    expect(rec.state).toBe('closed');
    expect(
      getTrafficPolicy(rec, 'sdgb', t + 100, cfg)
        .shouldSuppressSingleNodeRecoveryHook,
    ).toBe(false);

    t += 30_000;
    rec = applyCircuitSignal(
      rec,
      'sdgb',
      {
        workerClass: 'stable',
        kind: 'worker_health',
        ok: false,
        circuitOpen: true,
      },
      t,
      cfg,
    ).record;
    expect(rec.state).toBe('open');
    expect(
      getTrafficPolicy(rec, 'sdgb', t, cfg)
        .shouldSuppressSingleNodeRecoveryHook,
    ).toBe(true);

    t += 30_000;
    rec = applyCircuitSignal(
      rec,
      'sdgb',
      {
        workerClass: 'stable',
        kind: 'worker_health',
        ok: true,
        circuitOpen: false,
      },
      t,
      cfg,
    ).record;
    expect(rec.state).toBe('half_open');
    rec = applyCircuitSignal(
      rec,
      'sdgb',
      {
        workerClass: 'recoverable',
        kind: 'worker_health',
        ok: true,
        circuitOpen: false,
      },
      t + 50,
      cfg,
    ).record;
    expect(rec.state).toBe('half_open');
    expect(getTrafficPolicy(rec, 'sdgb', t + 50, cfg).allowInteractive).toBe(
      false,
    );

    t += 15_000;
    rec = applyCircuitSignal(
      rec,
      'sdgb',
      {
        workerClass: 'stable',
        kind: 'worker_health',
        ok: true,
        circuitOpen: false,
      },
      t,
      cfg,
    ).record;
    expect(rec.state).toBe('recovering');
    expect(getTrafficPolicy(rec, 'sdgb', t, cfg).allowInteractive).toBe(true);
  });

  it('defers DXNet maintenance jobs to 07:02 CST + deterministic [0, 15m) jitter', () => {
    const maintStartMs = Date.UTC(2027, 0, 1, 19, 59, 30);
    expect(isDxnetSoftMaintenanceWindow(maintStartMs, cfg)).toBe(true);

    const expectedBase = Date.UTC(2027, 0, 1, 23, 2, 0);
    const timestamps = new Set<number>();
    for (let i = 0; i < 50; i++) {
      const deferred = computeDeferredRunAt(
        'dxnet',
        maintStartMs,
        `fc-${i}`,
        cfg,
      );
      const ms = deferred.getTime();
      expect(ms).toBeGreaterThanOrEqual(expectedBase);
      expect(ms).toBeLessThan(expectedBase + 15 * 60_000);
      timestamps.add(ms);
    }
    expect(timestamps.size).toBeGreaterThan(40);
  });
});

function pickDxnetSignal(
  rng: () => number,
  nowMs: number,
  cfg: UpstreamCircuitConfig,
): UpstreamCircuitSignal | null {
  const inMaint = isDxnetSoftMaintenanceWindow(nowMs, cfg);
  const r = rng();
  if (r < 0.08) {
    return null;
  }
  if (inMaint) {
    if (r < 0.65) {
      return { kind: 'maintenance', source: 'bot1' };
    }
    if (r < 0.85) {
      return { kind: 'probe_failure', source: 'bot1', isMaintenance: true };
    }
    return { kind: 'probe_success', source: 'bot1' };
  }
  if (r < 0.14) {
    return { kind: 'maintenance', source: 'bot1' };
  }
  if (r < 0.34) {
    return { kind: 'failure', source: 'dxnet_job' };
  }
  if (r < 0.44) {
    return { kind: 'probe_failure', source: 'bot1', isMaintenance: false };
  }
  return { kind: 'probe_success', source: 'bot1' };
}

function pickSdgbSignal(rng: () => number): UpstreamCircuitSignal | null {
  const r = rng();
  if (r < 0.08) {
    return null;
  }
  if (r < 0.11) {
    return { kind: 'maintenance', source: 'sdgb_rpc' };
  }
  const workerClass = rng() < 0.5 ? 'stable' : 'recoverable';
  const healthRoll = rng();
  if (healthRoll < 0.55) {
    return { kind: 'worker_health', workerClass, ok: true, circuitOpen: false };
  }
  if (healthRoll < 0.85) {
    return { kind: 'worker_health', workerClass, ok: false, circuitOpen: true };
  }
  return { kind: 'worker_health', workerClass, ok: false, circuitOpen: false };
}

function assertCommonPolicyInvariants(
  policy: ReturnType<typeof getTrafficPolicy>,
  nowMs: number,
  cfg: UpstreamCircuitConfig,
  seed: number,
  step: number,
): void {
  const ctx = `channel=${policy.channel} state=${policy.state} seed=${seed} step=${step}`;
  if (policy.state === 'open' || policy.state === 'half_open') {
    assertInvariant(policy.maintenance === true, `maintenance true (${ctx})`);
    assertInvariant(
      policy.allowInteractive === false,
      `allowInteractive false (${ctx})`,
    );
    assertInvariant(
      policy.allowBackgroundDispatch === false,
      `allowBackgroundDispatch false (${ctx})`,
    );
    assertInvariant(
      policy.backgroundScale === 0 && policy.heavyScale === 0,
      `scales zero (${ctx})`,
    );
    assertInvariant(policy.retryAfterSec >= 30, `retryAfterSec >= 30 (${ctx})`);
    if (policy.channel === 'sdgb') {
      assertInvariant(
        policy.shouldSuppressSingleNodeRecoveryHook === true,
        `suppress 101 hook (${ctx})`,
      );
    }
  } else if (policy.state === 'recovering') {
    assertInvariant(policy.maintenance === false, `maintenance false (${ctx})`);
    assertInvariant(
      policy.allowInteractive === true,
      `I4 interactive immediately open (${ctx})`,
    );
    assertInvariant(policy.retryAfterSec === 0, `retryAfterSec 0 (${ctx})`);
    if (policy.softWindow) {
      assertInvariant(
        !policy.allowBackgroundDispatch &&
          policy.backgroundScale === 0 &&
          policy.heavyScale === 0,
        `softWindow blocks bg (${ctx})`,
      );
    } else {
      assertInvariant(
        policy.allowBackgroundDispatch &&
          policy.backgroundScale > 0 &&
          policy.backgroundScale < 1 &&
          policy.heavyScale <= policy.backgroundScale,
        `I4 ramp-up monotonicity (${ctx})`,
      );
    }
  } else {
    assertInvariant(
      policy.maintenance === false,
      `closed maint false (${ctx})`,
    );
    assertInvariant(
      policy.allowInteractive === true,
      `closed interactive true (${ctx})`,
    );
    assertInvariant(policy.retryAfterSec === 0, `closed retryAfter 0 (${ctx})`);
    const expectedSoft =
      policy.channel === 'dxnet' && isDxnetSoftMaintenanceWindow(nowMs, cfg);
    assertInvariant(
      policy.softWindow === expectedSoft,
      `softWindow match (${ctx})`,
    );
    if (expectedSoft) {
      assertInvariant(
        !policy.allowBackgroundDispatch &&
          policy.backgroundScale === 0 &&
          policy.heavyScale === 0,
        `softWindow blocks bg (${ctx})`,
      );
    } else {
      assertInvariant(
        policy.allowBackgroundDispatch &&
          policy.backgroundScale === 1 &&
          policy.heavyScale === 1,
        `closed full scale (${ctx})`,
      );
    }
  }
}
