import {
  DEFAULT_PLL_CONFIG,
  HOUR_MS,
  type AutoUpdateV2PllConfig,
} from '../auto-update-v2.config';
import {
  computeIdleProbeIntervalMs,
  type IdleIntervalInput,
} from './auto-update-v2-schedule.policy';

export type V2SessionState = 'idle' | 'in_session' | 'cooling';
export type V2ProbeMode = 'map' | 'rival';
export type V2PllPhase = 'dead_zone' | 'syncing' | 'burst' | 'queue_backoff';

export interface V2PllSnapshot {
  state: V2SessionState;
  probeMode: V2ProbeMode;
  mapFrozenStreak: number;
  nextProbeAt: Date;
  lastProbeAt: Date | null;
  lastProbeKind: V2ProbeMode | null;
  probeErrorCount: number;
  probeBackoffUntil: Date | null;
  sessionId: string | null;
  sessionStartedAt: Date | null;
  lastCreditAt: Date | null;
  creditCount: number;
  estimatedCreditMs: number;
  pllPhase: V2PllPhase | null;
  burstStartedAt: Date | null;
  sessionHadMapOnlyCredit: boolean;
  sessionHadScoreChange: boolean;
  dxnetErrorCount: number;
  dxnetBackoffUntil: Date | null;
  lastMapRecheckAt: Date | null;
  lastFullEnrichAt: Date | null;
  lastActivityAt: Date | null;
}

export interface V2IdleScheduleCtx {
  rating?: number | null;
  boostDayActive?: boolean;
  surgeLockedActive?: boolean;
  holidays?: Readonly<Record<string, boolean>>;
}

export const FULL_ENRICH_DIFFS: readonly number[] = [0, 1, 2, 3, 4, 10];

export function computeCoolingTimeoutMs(
  estimatedCreditMs: number,
  cfg: AutoUpdateV2PllConfig = DEFAULT_PLL_CONFIG,
): number {
  return Math.min(
    cfg.coolingMaxMs,
    Math.max(cfg.coolingMinMs, 2 * estimatedCreditMs),
  );
}

export function computeDeadZoneMs(
  estimatedCreditMs: number,
  cfg: AutoUpdateV2PllConfig = DEFAULT_PLL_CONFIG,
): number {
  return Math.max(cfg.deadZoneFloorMs, estimatedCreditMs - cfg.deadZoneLeadMs);
}

export function updateEstimatedCreditMs(
  prevMs: number,
  deltaMs: number,
  cfg: AutoUpdateV2PllConfig = DEFAULT_PLL_CONFIG,
): number {
  if (deltaMs < cfg.minCreditMs || deltaMs > cfg.maxCreditMs) {
    return Math.min(cfg.maxCreditMs, Math.max(cfg.minCreditMs, prevMs));
  }
  const next = Math.round(0.6 * prevMs + 0.4 * deltaMs);
  return Math.min(cfg.maxCreditMs, Math.max(cfg.minCreditMs, next));
}

export function unionSortedDiffs(
  existing: readonly number[],
  incoming: readonly number[],
): number[] {
  if (incoming.length === 0) {
    return [...new Set(existing)].sort((a, b) => a - b);
  }
  const set = new Set<number>(existing);
  for (const d of incoming) {
    if (Number.isInteger(d)) {
      set.add(d);
    }
  }
  return [...set].sort((a, b) => a - b);
}

export function subtractDiffs(
  existing: readonly number[],
  removed: readonly number[],
): number[] {
  if (removed.length === 0) {
    return [...existing];
  }
  const removeSet = new Set<number>(removed);
  return existing.filter((d) => !removeSet.has(d));
}

export function shouldTriggerFullEnrichOnCooling(
  snapshot: Pick<
    V2PllSnapshot,
    | 'probeMode'
    | 'sessionHadMapOnlyCredit'
    | 'sessionHadScoreChange'
    | 'lastFullEnrichAt'
  >,
  now: Date,
  cfg: AutoUpdateV2PllConfig = DEFAULT_PLL_CONFIG,
): boolean {
  if (snapshot.sessionHadMapOnlyCredit) {
    return true;
  }
  if (!snapshot.sessionHadScoreChange) {
    return false;
  }
  const maxAgeMs =
    snapshot.probeMode === 'map'
      ? cfg.fullEnrichMapIntervalMs
      : cfg.fullEnrichRivalIntervalMs;
  if (!snapshot.lastFullEnrichAt) {
    return true;
  }
  return now.getTime() - snapshot.lastFullEnrichAt.getTime() >= maxAgeMs;
}

export interface CreditDetectedResult {
  patch: Partial<V2PllSnapshot>;
  enteredSession: boolean;
  creditIntervalMs: number | null;
}

export function onCreditDetected(
  snapshot: V2PllSnapshot,
  now: Date,
  opts: {
    sessionIdIfNew: string;
    probeKind: V2ProbeMode;
    mapOnly: boolean;
    hadRivalChange: boolean;
  },
  cfg: AutoUpdateV2PllConfig = DEFAULT_PLL_CONFIG,
): CreditDetectedResult {
  const wasActive =
    snapshot.state === 'in_session' || snapshot.state === 'cooling';
  const enteredSession = !wasActive;
  let estimatedCreditMs = snapshot.estimatedCreditMs || cfg.defaultCreditMs;
  let creditIntervalMs: number | null = null;
  if (wasActive && snapshot.lastCreditAt) {
    creditIntervalMs = now.getTime() - snapshot.lastCreditAt.getTime();
    estimatedCreditMs = updateEstimatedCreditMs(
      estimatedCreditMs,
      creditIntervalMs,
      cfg,
    );
  }
  const deadZoneMs = computeDeadZoneMs(estimatedCreditMs, cfg);
  return {
    enteredSession,
    creditIntervalMs,
    patch: {
      state: 'in_session',
      sessionId:
        wasActive && snapshot.sessionId
          ? snapshot.sessionId
          : opts.sessionIdIfNew,
      sessionStartedAt:
        wasActive && snapshot.sessionStartedAt
          ? snapshot.sessionStartedAt
          : now,
      lastCreditAt: now,
      creditCount: wasActive ? snapshot.creditCount + 1 : 1,
      estimatedCreditMs,
      pllPhase: 'dead_zone',
      burstStartedAt: null,
      nextProbeAt: new Date(now.getTime() + deadZoneMs),
      lastProbeAt: now,
      lastProbeKind: opts.probeKind,
      probeErrorCount: 0,
      probeBackoffUntil: null,
      sessionHadMapOnlyCredit: wasActive
        ? snapshot.sessionHadMapOnlyCredit || opts.mapOnly
        : opts.mapOnly,
      sessionHadScoreChange: wasActive
        ? snapshot.sessionHadScoreChange || opts.hadRivalChange
        : opts.hadRivalChange,
      lastActivityAt: now,
    },
  };
}

export interface UnchangedProbeResult {
  patch: Partial<V2PllSnapshot>;
  transitionedToCooling: boolean;
  transitionedToIdle: boolean;
  triggerFullEnrich: boolean;
  shouldVerifyRivalOnCooling: boolean;
}

function buildIdleInput(
  snapshot: V2PllSnapshot,
  now: Date,
  ctx: V2IdleScheduleCtx,
  overrideMode?: V2ProbeMode,
): IdleIntervalInput {
  return {
    now,
    probeMode: overrideMode ?? snapshot.probeMode,
    lastActivityAt: snapshot.lastActivityAt,
    rating: ctx.rating,
    boostDayActive: ctx.boostDayActive,
    surgeLockedActive: ctx.surgeLockedActive,
    holidays: ctx.holidays,
  };
}

export function onProbeUnchanged(
  snapshot: V2PllSnapshot,
  now: Date,
  probeKind: V2ProbeMode,
  scheduleCtx: V2IdleScheduleCtx,
  cfg: AutoUpdateV2PllConfig = DEFAULT_PLL_CONFIG,
): UnchangedProbeResult {
  const base: Partial<V2PllSnapshot> = {
    lastProbeAt: now,
    lastProbeKind: probeKind,
    probeErrorCount: 0,
    probeBackoffUntil: null,
  };

  if (snapshot.state === 'idle') {
    const idleMs = computeIdleProbeIntervalMs(
      buildIdleInput(snapshot, now, scheduleCtx),
    );
    return {
      patch: { ...base, nextProbeAt: new Date(now.getTime() + idleMs) },
      transitionedToCooling: false,
      transitionedToIdle: false,
      triggerFullEnrich: false,
      shouldVerifyRivalOnCooling: false,
    };
  }

  if (snapshot.state === 'cooling') {
    const triggerFullEnrich = shouldTriggerFullEnrichOnCooling(
      snapshot,
      now,
      cfg,
    );
    const idleMs = computeIdleProbeIntervalMs(
      buildIdleInput(snapshot, now, scheduleCtx),
    );
    return {
      patch: {
        ...base,
        state: 'idle',
        pllPhase: null,
        burstStartedAt: null,
        sessionId: null,
        sessionStartedAt: null,
        creditCount: 0,
        sessionHadMapOnlyCredit: false,
        sessionHadScoreChange: false,
        nextProbeAt: new Date(now.getTime() + idleMs),
      },
      transitionedToCooling: false,
      transitionedToIdle: true,
      triggerFullEnrich,
      shouldVerifyRivalOnCooling: false,
    };
  }

  // state === 'in_session'
  const lastCreditMs = snapshot.lastCreditAt?.getTime() ?? now.getTime();
  const elapsedMs = now.getTime() - lastCreditMs;
  const coolingTimeoutMs = computeCoolingTimeoutMs(
    snapshot.estimatedCreditMs,
    cfg,
  );

  if (elapsedMs >= coolingTimeoutMs) {
    const triggerFullEnrich = shouldTriggerFullEnrichOnCooling(
      snapshot,
      now,
      cfg,
    );
    const idleMs = computeIdleProbeIntervalMs(
      buildIdleInput(snapshot, now, scheduleCtx),
    );
    return {
      patch: {
        ...base,
        state: 'idle',
        pllPhase: null,
        burstStartedAt: null,
        sessionId: null,
        sessionStartedAt: null,
        creditCount: 0,
        sessionHadMapOnlyCredit: false,
        sessionHadScoreChange: false,
        nextProbeAt: new Date(now.getTime() + idleMs),
      },
      transitionedToCooling: true,
      transitionedToIdle: true,
      triggerFullEnrich,
      shouldVerifyRivalOnCooling: snapshot.probeMode === 'map',
    };
  }

  // Phase progression inside in_session
  if (snapshot.creditCount <= 1) {
    return {
      patch: {
        ...base,
        pllPhase: 'syncing',
        burstStartedAt: null,
        nextProbeAt: new Date(now.getTime() + cfg.syncingIntervalMs),
      },
      transitionedToCooling: false,
      transitionedToIdle: false,
      triggerFullEnrich: false,
      shouldVerifyRivalOnCooling: false,
    };
  }

  const deadZoneMs = computeDeadZoneMs(snapshot.estimatedCreditMs, cfg);
  if (snapshot.pllPhase === 'dead_zone' && elapsedMs < deadZoneMs) {
    return {
      patch: { ...base, nextProbeAt: new Date(lastCreditMs + deadZoneMs) },
      transitionedToCooling: false,
      transitionedToIdle: false,
      triggerFullEnrich: false,
      shouldVerifyRivalOnCooling: false,
    };
  }

  const burstStartedAt =
    snapshot.pllPhase === 'burst' && snapshot.burstStartedAt
      ? snapshot.burstStartedAt
      : snapshot.pllPhase === 'queue_backoff'
        ? null
        : now;

  if (
    burstStartedAt &&
    now.getTime() - burstStartedAt.getTime() < cfg.burstWindowMs
  ) {
    return {
      patch: {
        ...base,
        pllPhase: 'burst',
        burstStartedAt,
        nextProbeAt: new Date(now.getTime() + cfg.burstIntervalMs),
      },
      transitionedToCooling: false,
      transitionedToIdle: false,
      triggerFullEnrich: false,
      shouldVerifyRivalOnCooling: false,
    };
  }

  return {
    patch: {
      ...base,
      pllPhase: 'queue_backoff',
      burstStartedAt: null,
      nextProbeAt: new Date(now.getTime() + cfg.queueBackoffIntervalMs),
    },
    transitionedToCooling: false,
    transitionedToIdle: false,
    triggerFullEnrich: false,
    shouldVerifyRivalOnCooling: false,
  };
}

export function onMapFrozenCheck(
  snapshot: Pick<
    V2PllSnapshot,
    'probeMode' | 'mapFrozenStreak' | 'lastMapRecheckAt'
  >,
  hadRivalChange: boolean,
  hadMapChange: boolean,
  now: Date,
  cfg: AutoUpdateV2PllConfig = DEFAULT_PLL_CONFIG,
): {
  probeMode: V2ProbeMode;
  mapFrozenStreak: number;
  lastMapRecheckAt: Date | null;
  switchedTo: V2ProbeMode | null;
} {
  if (snapshot.probeMode === 'map') {
    if (hadRivalChange && !hadMapChange) {
      const streak = snapshot.mapFrozenStreak + 1;
      if (streak >= cfg.mapFrozenStreakThreshold) {
        return {
          probeMode: 'rival',
          mapFrozenStreak: streak,
          lastMapRecheckAt: now,
          switchedTo: 'rival',
        };
      }
      return {
        probeMode: 'map',
        mapFrozenStreak: streak,
        lastMapRecheckAt: snapshot.lastMapRecheckAt,
        switchedTo: null,
      };
    }
    if (hadMapChange && snapshot.mapFrozenStreak > 0) {
      return {
        probeMode: 'map',
        mapFrozenStreak: 0,
        lastMapRecheckAt: snapshot.lastMapRecheckAt,
        switchedTo: null,
      };
    }
    return {
      probeMode: 'map',
      mapFrozenStreak: snapshot.mapFrozenStreak,
      lastMapRecheckAt: snapshot.lastMapRecheckAt,
      switchedTo: null,
    };
  }

  // probeMode === 'rival' -> recover back to 'map' if recheck saw growth
  if (hadMapChange) {
    return {
      probeMode: 'map',
      mapFrozenStreak: 0,
      lastMapRecheckAt: now,
      switchedTo: 'map',
    };
  }
  return {
    probeMode: 'rival',
    mapFrozenStreak: snapshot.mapFrozenStreak,
    lastMapRecheckAt: now,
    switchedTo: null,
  };
}

export function shouldRecheckMap(
  snapshot: Pick<V2PllSnapshot, 'probeMode' | 'lastMapRecheckAt'>,
  now: Date,
  cfg: AutoUpdateV2PllConfig = DEFAULT_PLL_CONFIG,
): boolean {
  if (snapshot.probeMode !== 'rival') {
    return false;
  }
  if (!snapshot.lastMapRecheckAt) {
    return true;
  }
  return (
    now.getTime() - snapshot.lastMapRecheckAt.getTime() >=
    cfg.mapRecheckIntervalMs
  );
}

export function computeProbeErrorBackoffMs(errorCount: number): number {
  const step = Math.min(6, Math.max(0, errorCount - 1));
  return Math.min(15 * 60_000, 30_000 * 2 ** step);
}

/**
 * Independent DXNet exponential backoff for `cabinet_friendship_unconfirmed`:
 * 1h -> 2h -> 4h -> 8h -> 16h -> 24h cap. Never affects SDGB probing.
 */
export function onDxnetFailure(
  dxnetErrorCount: number,
  errorCode: string | null | undefined,
  now: Date,
): { dxnetErrorCount: number; dxnetBackoffUntil: Date | null } {
  const nextCount = Math.max(0, dxnetErrorCount) + 1;
  if (errorCode === 'cabinet_friendship_unconfirmed') {
    const exp = Math.min(5, Math.max(0, nextCount - 1));
    const delayMs = Math.min(24 * HOUR_MS, HOUR_MS * 2 ** exp);
    return {
      dxnetErrorCount: nextCount,
      dxnetBackoffUntil: new Date(now.getTime() + delayMs),
    };
  }
  const shortDelayMs = Math.min(
    30 * 60_000,
    60_000 * 2 ** Math.min(5, nextCount - 1),
  );
  return {
    dxnetErrorCount: nextCount,
    dxnetBackoffUntil: new Date(now.getTime() + shortDelayMs),
  };
}

export function onManualSyncCompleted(
  snapshot: V2PllSnapshot,
  changedChartCount: number,
  now: Date,
  sessionIdIfNew: string,
  cfg: AutoUpdateV2PllConfig = DEFAULT_PLL_CONFIG,
): Partial<V2PllSnapshot> {
  const clearedDxnet: Partial<V2PllSnapshot> = {
    dxnetErrorCount: 0,
    dxnetBackoffUntil: null,
  };
  if (changedChartCount <= 0) {
    return clearedDxnet;
  }
  const credit = onCreditDetected(
    snapshot,
    now,
    {
      sessionIdIfNew,
      probeKind: snapshot.probeMode,
      mapOnly: false,
      hadRivalChange: true,
    },
    cfg,
  );
  return {
    ...credit.patch,
    ...clearedDxnet,
  };
}

export function onPresencePeekResult(
  snapshot: V2PllSnapshot,
  now: Date,
  hit: boolean,
  opts: {
    sessionIdIfNew: string;
    probeKind: V2ProbeMode;
    mapOnly: boolean;
    hadRivalChange: boolean;
  },
  cfg: AutoUpdateV2PllConfig = DEFAULT_PLL_CONFIG,
): Partial<V2PllSnapshot> | null {
  if (hit) {
    return onCreditDetected(snapshot, now, opts, cfg).patch;
  }
  // Strict Peek-and-Promote: miss never promotes IDLE -> IN_SESSION and never refreshes lastCreditAt
  return null;
}

export function shouldRunPresencePeek(
  snapshot: Pick<
    V2PllSnapshot,
    'state' | 'pllPhase' | 'lastCreditAt' | 'probeBackoffUntil'
  >,
  now: Date,
  cfg: AutoUpdateV2PllConfig = DEFAULT_PLL_CONFIG,
): boolean {
  if (
    snapshot.probeBackoffUntil &&
    snapshot.probeBackoffUntil.getTime() > now.getTime()
  ) {
    return false;
  }
  if (
    snapshot.state === 'in_session' &&
    snapshot.pllPhase === 'dead_zone' &&
    snapshot.lastCreditAt &&
    now.getTime() - snapshot.lastCreditAt.getTime() < 5 * 60_000
  ) {
    // Allow ignoring very fresh dead_zone (<5m)
    void cfg;
    return false;
  }
  return true;
}
