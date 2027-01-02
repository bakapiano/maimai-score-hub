export const AUTO_UPDATE_V2_SCHEDULER_VERSION = 'v2-delegated';
export const AUTO_UPDATE_V1_SCHEDULER_VERSION = 'rival-first-v1';

export const AUTO_UPDATE_V2_EVENTS_SUBJECTS = {
  presence: 'au.v2.presence',
  jobTerminal: 'au.v2.job_terminal',
  rosterSync: 'au.v2.roster_sync',
  boostDay: 'au.v2.boost_day',
} as const;

export const AUTO_UPDATE_V2_BOOST_DAY_REDIS_KEY = 'au2:boost_day_until';
export const AUTO_UPDATE_V2_SURGE_LOCK_REDIS_KEY = 'au2:surge_holiday_until';

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

export interface AutoUpdateV2PllConfig {
  defaultCreditMs: number;
  minCreditMs: number;
  maxCreditMs: number;
  deadZoneFloorMs: number;
  deadZoneLeadMs: number;
  syncingIntervalMs: number;
  burstIntervalMs: number;
  burstWindowMs: number;
  queueBackoffIntervalMs: number;
  coolingMinMs: number;
  coolingMaxMs: number;
  mapFrozenStreakThreshold: number;
  mapRecheckIntervalMs: number;
  fullEnrichMapIntervalMs: number;
  fullEnrichRivalIntervalMs: number;
}

export interface AutoUpdateV2Config {
  enabled: boolean;
  schedulerProcess: boolean;
  allowlist: ReadonlySet<string>;
  denylist: ReadonlySet<string>;
  rolloutPercent: number;
  maxSdgbQps: number;
  peekReservedQps: number;
  surgeInSessionThreshold: number;
  probeTickIntervalMs: number;
  enrichFallbackIntervalMs: number;
  orphanSweepIntervalMs: number;
  orphanLockTimeoutMs: number;
  rosterReconcileIntervalMs: number;
  metricsRefreshIntervalMs: number;
  passivePresenceDebounceSeconds: number;
  activePeekDebounceSeconds: number;
  activePeekBudgetMs: number;
  pll: AutoUpdateV2PllConfig;
}

function parseBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

function parseNumber(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, n));
}

function parseList(raw: string | undefined): Set<string> {
  if (!raw) {
    return new Set();
  }
  return new Set(
    raw
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  );
}

/** Finalized V2 Sweet-Spot PLL defaults (docs/specs/auto-update-v2/README.md §5.3). */
export const DEFAULT_PLL_CONFIG: AutoUpdateV2PllConfig = {
  defaultCreditMs: 12 * MINUTE_MS,
  minCreditMs: 9 * MINUTE_MS,
  maxCreditMs: 45 * MINUTE_MS,
  deadZoneFloorMs: 8 * MINUTE_MS,
  deadZoneLeadMs: 2.5 * MINUTE_MS,
  syncingIntervalMs: 45_000,
  burstIntervalMs: 30_000,
  burstWindowMs: 6 * MINUTE_MS,
  queueBackoffIntervalMs: 105_000,
  coolingMinMs: 40 * MINUTE_MS,
  coolingMaxMs: 60 * MINUTE_MS,
  mapFrozenStreakThreshold: 2,
  mapRecheckIntervalMs: 7 * DAY_MS,
  fullEnrichMapIntervalMs: 7 * DAY_MS,
  fullEnrichRivalIntervalMs: 3 * DAY_MS,
};

export function loadAutoUpdateV2Config(
  env: Readonly<Record<string, string | undefined>> = process.env,
): AutoUpdateV2Config {
  return {
    enabled: parseBoolean(env.AUTO_UPDATE_V2_ENABLED, false),
    schedulerProcess: parseBoolean(env.AUTO_UPDATE_V2_SCHEDULER_PROCESS, false),
    allowlist: parseList(env.AUTO_UPDATE_V2_ALLOWLIST),
    denylist: parseList(env.AUTO_UPDATE_V2_DENYLIST),
    rolloutPercent: Math.floor(
      parseNumber(env.AUTO_UPDATE_V2_ROLLOUT_PERCENT, 0, 0, 100),
    ),
    maxSdgbQps: parseNumber(env.AUTO_UPDATE_V2_MAX_SDGB_QPS, 8, 0, 50),
    peekReservedQps: parseNumber(env.AUTO_UPDATE_V2_PEEK_RESERVED_QPS, 1, 0, 5),
    surgeInSessionThreshold: Math.floor(
      parseNumber(env.AUTO_UPDATE_V2_SURGE_IN_SESSION_THRESHOLD, 180, 10, 5000),
    ),
    probeTickIntervalMs: Math.floor(
      parseNumber(env.AUTO_UPDATE_V2_PROBE_TICK_MS, 10_000, 1_000, 60_000),
    ),
    enrichFallbackIntervalMs: Math.floor(
      parseNumber(env.AUTO_UPDATE_V2_ENRICH_TICK_MS, 5_000, 1_000, 60_000),
    ),
    orphanSweepIntervalMs: 30_000,
    orphanLockTimeoutMs: 5 * MINUTE_MS,
    rosterReconcileIntervalMs: 5 * MINUTE_MS,
    metricsRefreshIntervalMs: 15_000,
    passivePresenceDebounceSeconds: 60,
    activePeekDebounceSeconds: 30,
    activePeekBudgetMs: 500,
    pll: { ...DEFAULT_PLL_CONFIG },
  };
}
