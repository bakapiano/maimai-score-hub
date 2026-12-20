import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import type { SdgbWorkerUserMapEntry } from '@maimai-score-hub/shared';

import { AUTO_UPDATE_BACKOFF_POLICY } from '../auto-update-backoff';
import type {
  AutoUpdateProbeStateRow,
  AutoUpdateTier,
} from '../../../common/pg/schema';

export const MINUTE = 60 * 1000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

function getPositiveInt(config: ConfigService, key: string, fallback: number) {
  const raw = config.get<string | number>(key);
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function getPositiveNumber(
  config: ConfigService,
  key: string,
  fallback: number,
) {
  const raw = config.get<string | number>(key);
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function getHour(config: ConfigService, key: string, fallback: number): number {
  const raw = config.get<string | number>(key);
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 23
    ? parsed
    : fallback;
}

function getBoolean(config: ConfigService, key: string, fallback: boolean) {
  const raw = config.get<string | boolean>(key);
  if (raw === undefined || raw === null || raw === '') {
    return fallback;
  }
  return raw === true || raw === 'true';
}

function getSettledFullUpdateLimits(config: ConfigService) {
  return {
    batchLimit: getPositiveInt(
      config,
      'AUTO_UPDATE_SETTLED_FULL_UPDATE_BATCH_LIMIT',
      12,
    ),
    maxActive: getPositiveInt(
      config,
      'AUTO_UPDATE_SETTLED_FULL_UPDATE_MAX_ACTIVE',
      12,
    ),
    diffScopedEnabled: getBoolean(
      config,
      'AUTO_UPDATE_SETTLED_DIFF_SCOPED_ENABLED',
      true,
    ),
    maxRetries: getPositiveInt(config, 'AUTO_UPDATE_SETTLED_MAX_RETRIES', 3),
  };
}

function getFastFcfsConfig(config: ConfigService) {
  return {
    enabled: getBoolean(config, 'AUTO_UPDATE_FAST_FCFS_ENABLED', false),
    ratePerMinute: getPositiveInt(
      config,
      'AUTO_UPDATE_FAST_FCFS_RATE_PER_MINUTE',
      35,
    ),
    maxRatePerMinute: getPositiveInt(
      config,
      'AUTO_UPDATE_FAST_FCFS_MAX_RATE_PER_MINUTE',
      100,
    ),
    l1BgJobsPerBot: getPositiveInt(
      config,
      'AUTO_UPDATE_FAST_FCFS_L1_BG_JOBS_PER_BOT',
      16,
    ),
    l2BgJobsPerBot: getPositiveInt(
      config,
      'AUTO_UPDATE_FAST_FCFS_L2_BG_JOBS_PER_BOT',
      32,
    ),
    retryDelayMs: getPositiveInt(
      config,
      'AUTO_UPDATE_FAST_FCFS_RETRY_DELAY_MS',
      MINUTE,
    ),
  };
}

function getDailyFullUpdateConfig(config: ConfigService) {
  return {
    hour: getHour(config, 'AUTO_UPDATE_DAILY_FULL_UPDATE_HOUR', 1),
    batchLimit: getPositiveInt(
      config,
      'AUTO_UPDATE_DAILY_FULL_UPDATE_BATCH_LIMIT',
      8,
    ),
    maxActive: getPositiveInt(
      config,
      'AUTO_UPDATE_DAILY_FULL_UPDATE_MAX_ACTIVE',
      8,
    ),
    retryMs: getPositiveInt(
      config,
      'AUTO_UPDATE_DAILY_FULL_UPDATE_RETRY_MS',
      10 * MINUTE,
    ),
    maxAttempts: getPositiveInt(
      config,
      'AUTO_UPDATE_DAILY_FULL_UPDATE_MAX_ATTEMPTS',
      3,
    ),
    claimTimeoutMs: getPositiveInt(
      config,
      'AUTO_UPDATE_DAILY_FULL_UPDATE_CLAIM_TIMEOUT_MS',
      5 * MINUTE,
    ),
  };
}

function maxDate(...dates: Array<Date | null | undefined>): Date | null {
  const valid = dates.filter((d): d is Date => d instanceof Date);
  if (!valid.length) {
    return null;
  }
  return new Date(Math.max(...valid.map((d) => d.getTime())));
}

export function countRivalDetails(
  music: Array<{ userRivalMusicDetailList?: unknown[] }>,
) {
  return music.reduce(
    (sum, item) => sum + (item.userRivalMusicDetailList?.length ?? 0),
    0,
  );
}

function deterministicOffsetMs(key: string, moduloMs: number): number {
  const digest = createHash('sha256').update(key).digest();
  const value = digest.readUInt32BE(0);
  return value % Math.max(1, moduloMs);
}

@Injectable()
export class AutoUpdateSchedulerTimingService {
  readonly cronExpr: string;
  readonly hotIntervalMs: number;
  readonly warmIntervalMs: number;
  readonly coldIntervalMs: number;
  readonly hotSessionMs: number;
  readonly warmMaxIdleMs: number;
  readonly rivalBatchLimit: number;
  readonly mapBatchLimit: number;
  readonly settledFullUpdateBatchLimit: number;
  readonly settledFullUpdateMaxActive: number;
  readonly concurrency: number;
  readonly mapConcurrency: number;
  readonly rivalTimeoutMs: number;
  readonly mapTimeoutMs: number;
  readonly fcfsCooldownMs: number;
  readonly fcfsClaimTimeoutMs: number;
  readonly fcfsEnabled: boolean;
  readonly fastFcfsEnabled: boolean;
  readonly fastFcfsRatePerMinute: number;
  readonly fastFcfsMaxRatePerMinute: number;
  readonly fastFcfsL1BgJobsPerBot: number;
  readonly fastFcfsL2BgJobsPerBot: number;
  readonly fastFcfsRetryDelayMs: number;
  readonly fcfsRatePerMinute: number;
  readonly fcfsBurst: number;
  readonly fcfsDrainIntervalMs: number;
  readonly fcfsDrainScanLimit: number;
  readonly fcfsMaxMusicIdsPerJob: number;
  readonly fcfsContinuationDelayMs: number;
  readonly fcfsRequestsPerBotMinute: number;
  readonly fcfsReservedRequestsPerMinute: number;
  readonly fcfsP95RequestsPerJob: number;
  readonly fcfsCapacityUtilization: number;
  readonly settledFullUpdateDelayMs: number;
  readonly settledFullUpdateRetryMs: number;
  readonly settledFullUpdateClaimTimeoutMs: number;
  readonly settledDiffScopedEnabled: boolean;
  readonly settledMaxRetries: number;
  readonly dailyFullUpdateHour: number;
  readonly dailyFullUpdateDrainIntervalMs: number;
  readonly dailyFullUpdateBatchLimit: number;
  readonly dailyFullUpdateMaxActive: number;
  readonly dailyFullUpdateRetryMs: number;
  readonly dailyFullUpdateMaxAttempts: number;
  readonly dailyFullUpdateClaimTimeoutMs: number;
  readonly mapHotIntervalMs: number;
  readonly mapWarmIntervalMs: number;
  readonly mapColdIntervalMs: number;
  readonly leaseTtlMs: number;
  readonly leaseRenewEveryMs: number;
  readonly sweepHardTimeoutMs: number;
  readonly sweepAbortGraceMs: number;

  // eslint-disable-next-line max-lines-per-function
  constructor(config: ConfigService) {
    this.cronExpr = config.get<string>('AUTO_UPDATE_CRON', '*/1 * * * *');
    this.hotIntervalMs = getPositiveInt(
      config,
      'AUTO_UPDATE_HOT_INTERVAL_MS',
      15 * MINUTE,
    );
    this.warmIntervalMs = getPositiveInt(
      config,
      'AUTO_UPDATE_WARM_INTERVAL_MS',
      30 * MINUTE,
    );
    this.coldIntervalMs = getPositiveInt(
      config,
      'AUTO_UPDATE_COLD_INTERVAL_MS',
      HOUR,
    );
    this.hotSessionMs = getPositiveInt(
      config,
      'AUTO_UPDATE_HOT_SESSION_MS',
      90 * MINUTE,
    );
    this.warmMaxIdleMs = getPositiveInt(
      config,
      'AUTO_UPDATE_WARM_MAX_IDLE_MS',
      7 * DAY,
    );
    this.rivalBatchLimit = getPositiveInt(
      config,
      'AUTO_UPDATE_RIVAL_BATCH_LIMIT',
      480,
    );
    this.mapBatchLimit = getPositiveInt(
      config,
      'AUTO_UPDATE_MAP_BATCH_LIMIT',
      120,
    );
    const settledFullUpdateLimits = getSettledFullUpdateLimits(config);
    this.settledFullUpdateBatchLimit = settledFullUpdateLimits.batchLimit;
    this.settledFullUpdateMaxActive = settledFullUpdateLimits.maxActive;
    this.settledDiffScopedEnabled = settledFullUpdateLimits.diffScopedEnabled;
    this.settledMaxRetries = settledFullUpdateLimits.maxRetries;
    const fastFcfs = getFastFcfsConfig(config);
    this.fastFcfsEnabled = fastFcfs.enabled;
    this.fastFcfsRatePerMinute = fastFcfs.ratePerMinute;
    this.fastFcfsMaxRatePerMinute = fastFcfs.maxRatePerMinute;
    this.fastFcfsL1BgJobsPerBot = fastFcfs.l1BgJobsPerBot;
    this.fastFcfsL2BgJobsPerBot = fastFcfs.l2BgJobsPerBot;
    this.fastFcfsRetryDelayMs = fastFcfs.retryDelayMs;
    this.concurrency = getPositiveInt(
      config,
      'AUTO_UPDATE_RIVAL_CONCURRENCY',
      4,
    );
    this.mapConcurrency = getPositiveInt(
      config,
      'AUTO_UPDATE_MAP_CONCURRENCY',
      2,
    );
    this.rivalTimeoutMs = getPositiveInt(
      config,
      'AUTO_UPDATE_RIVAL_TIMEOUT_MS',
      120_000,
    );
    this.mapTimeoutMs = getPositiveInt(
      config,
      'AUTO_UPDATE_MAP_TIMEOUT_MS',
      60_000,
    );
    this.fcfsEnabled = getBoolean(
      config,
      'AUTO_UPDATE_TARGETED_FCFS_ENABLED',
      false,
    );
    this.fcfsCooldownMs = getPositiveInt(
      config,
      'AUTO_UPDATE_FCFS_COOLDOWN_MS',
      30 * MINUTE,
    );
    this.fcfsClaimTimeoutMs = getPositiveInt(
      config,
      'AUTO_UPDATE_FCFS_CLAIM_TIMEOUT_MS',
      5 * MINUTE,
    );
    this.fcfsRatePerMinute = getPositiveInt(
      config,
      'AUTO_UPDATE_FCFS_RATE_PER_MINUTE',
      8,
    );
    this.fcfsBurst = getPositiveInt(config, 'AUTO_UPDATE_FCFS_BURST', 2);
    this.fcfsDrainIntervalMs = getPositiveInt(
      config,
      'AUTO_UPDATE_FCFS_DRAIN_INTERVAL_MS',
      5_000,
    );
    this.fcfsDrainScanLimit = getPositiveInt(
      config,
      'AUTO_UPDATE_FCFS_DRAIN_SCAN_LIMIT',
      32,
    );
    this.fcfsMaxMusicIdsPerJob = getPositiveInt(
      config,
      'AUTO_UPDATE_FCFS_MAX_MUSIC_IDS_PER_JOB',
      32,
    );
    this.fcfsContinuationDelayMs = getPositiveInt(
      config,
      'AUTO_UPDATE_FCFS_CONTINUATION_DELAY_MS',
      5 * MINUTE,
    );
    this.fcfsRequestsPerBotMinute = getPositiveNumber(
      config,
      'AUTO_UPDATE_FCFS_REQUESTS_PER_BOT_MINUTE',
      24,
    );
    this.fcfsReservedRequestsPerMinute = getPositiveNumber(
      config,
      'AUTO_UPDATE_FCFS_RESERVED_REQUESTS_PER_MINUTE',
      12,
    );
    this.fcfsP95RequestsPerJob = getPositiveNumber(
      config,
      'AUTO_UPDATE_FCFS_P95_REQUESTS_PER_JOB',
      7.8,
    );
    const utilizationPercent = getPositiveNumber(
      config,
      'AUTO_UPDATE_FCFS_CAPACITY_UTILIZATION_PERCENT',
      80,
    );
    this.fcfsCapacityUtilization = Math.min(1, utilizationPercent / 100);
    this.settledFullUpdateDelayMs = getPositiveInt(
      config,
      'AUTO_UPDATE_SETTLED_FULL_UPDATE_DELAY_MS',
      45 * MINUTE,
    );
    this.settledFullUpdateRetryMs = getPositiveInt(
      config,
      'AUTO_UPDATE_SETTLED_FULL_UPDATE_RETRY_MS',
      10 * MINUTE,
    );
    this.settledFullUpdateClaimTimeoutMs = getPositiveInt(
      config,
      'AUTO_UPDATE_SETTLED_FULL_UPDATE_CLAIM_TIMEOUT_MS',
      5 * MINUTE,
    );
    const dailyFullUpdate = getDailyFullUpdateConfig(config);
    this.dailyFullUpdateHour = dailyFullUpdate.hour;
    this.dailyFullUpdateDrainIntervalMs = getPositiveInt(
      config,
      'AUTO_UPDATE_DAILY_FULL_UPDATE_DRAIN_INTERVAL_MS',
      5_000,
    );
    this.dailyFullUpdateBatchLimit = dailyFullUpdate.batchLimit;
    this.dailyFullUpdateMaxActive = dailyFullUpdate.maxActive;
    this.dailyFullUpdateRetryMs = dailyFullUpdate.retryMs;
    this.dailyFullUpdateMaxAttempts = dailyFullUpdate.maxAttempts;
    this.dailyFullUpdateClaimTimeoutMs = dailyFullUpdate.claimTimeoutMs;
    this.mapHotIntervalMs = getPositiveInt(
      config,
      'AUTO_UPDATE_MAP_HOT_INTERVAL_MS',
      30 * MINUTE,
    );
    this.mapWarmIntervalMs = getPositiveInt(
      config,
      'AUTO_UPDATE_MAP_WARM_INTERVAL_MS',
      HOUR,
    );
    this.mapColdIntervalMs = getPositiveInt(
      config,
      'AUTO_UPDATE_MAP_COLD_INTERVAL_MS',
      HOUR,
    );
    this.leaseTtlMs = getPositiveInt(
      config,
      'AUTO_UPDATE_SWEEP_LEASE_TTL_MS',
      90_000,
    );
    this.leaseRenewEveryMs = getPositiveInt(
      config,
      'AUTO_UPDATE_SWEEP_LEASE_RENEW_INTERVAL_MS',
      30_000,
    );
    this.sweepHardTimeoutMs = getPositiveInt(
      config,
      'AUTO_UPDATE_SWEEP_HARD_TIMEOUT_MS',
      10 * MINUTE,
    );
    this.sweepAbortGraceMs = getPositiveInt(
      config,
      'AUTO_UPDATE_SWEEP_ABORT_GRACE_MS',
      3 * MINUTE,
    );
  }

  settledFullUpdateDispatchLimit(activeCount: number): number {
    const active = Number.isFinite(activeCount)
      ? Math.max(0, Math.floor(activeCount))
      : this.settledFullUpdateMaxActive;
    return Math.min(
      this.settledFullUpdateBatchLimit,
      Math.max(0, this.settledFullUpdateMaxActive - active),
    );
  }

  dailyFullUpdateDispatchLimit(activeCount: number): number {
    const active = Number.isFinite(activeCount)
      ? Math.max(0, Math.floor(activeCount))
      : this.dailyFullUpdateMaxActive;
    return Math.min(
      this.dailyFullUpdateBatchLimit,
      Math.max(0, this.dailyFullUpdateMaxActive - active),
    );
  }

  fcfsRateForHealthyBots(healthyBotCount: number): number {
    const bots = Number.isFinite(healthyBotCount)
      ? Math.max(0, Math.floor(healthyBotCount))
      : 0;
    const requestBudget =
      bots * this.fcfsRequestsPerBotMinute * this.fcfsCapacityUtilization -
      this.fcfsReservedRequestsPerMinute;
    const capacityRate = Math.max(
      0,
      Math.floor(requestBudget / this.fcfsP95RequestsPerJob),
    );
    return Math.min(this.fcfsRatePerMinute, capacityRate);
  }

  fastFcfsRateForHealthyBots(healthyBotCount: number): number {
    const bots = Number.isFinite(healthyBotCount)
      ? Math.max(0, Math.floor(healthyBotCount))
      : 0;
    if (bots <= 0) {
      return 0;
    }
    return Math.min(
      this.fastFcfsMaxRatePerMinute,
      bots * this.fastFcfsRatePerMinute,
    );
  }

  settledFullUpdateRetryDelayMs(errorCount: number): number {
    const count = Number.isFinite(errorCount)
      ? Math.max(1, Math.floor(errorCount))
      : 1;
    if (count === 1) {
      return this.settledFullUpdateRetryMs;
    }
    if (count === 2) {
      return Math.max(this.settledFullUpdateRetryMs, 30 * MINUTE);
    }
    return Math.max(this.settledFullUpdateRetryMs, 2 * HOUR);
  }

  initialRivalProbeAt(friendCode: string, now: Date): Date {
    return new Date(
      now.getTime() + deterministicOffsetMs(friendCode, this.coldIntervalMs),
    );
  }

  initialMapProbeAt(friendCode: string, now: Date): Date {
    return new Date(
      now.getTime() +
        deterministicOffsetMs(`map:${friendCode}`, this.mapColdIntervalMs),
    );
  }

  priorityForTier(tier: AutoUpdateTier): number {
    if (tier === 'hot') {
      return 30;
    }
    if (tier === 'warm') {
      return 10;
    }
    return 0;
  }

  intervalForTier(tier: AutoUpdateTier): number {
    if (tier === 'hot') {
      return this.hotIntervalMs;
    }
    if (tier === 'warm') {
      return this.warmIntervalMs;
    }
    return this.coldIntervalMs;
  }

  mapIntervalForTier(tier: AutoUpdateTier): number {
    if (tier === 'hot') {
      return this.mapHotIntervalMs;
    }
    if (tier === 'warm') {
      return this.mapWarmIntervalMs;
    }
    return this.mapColdIntervalMs;
  }

  nextProbeAt(
    tier: AutoUpdateTier,
    now: Date,
    state: AutoUpdateProbeStateRow,
  ): Date {
    const base = this.intervalForTier(tier);
    const habitMultiplier = Number.isFinite(state.habitMultiplier)
      ? state.habitMultiplier
      : 1;
    const loadMultiplier = Number.isFinite(state.loadMultiplier)
      ? state.loadMultiplier
      : 1;
    const ms = Math.max(
      MINUTE,
      Math.floor(base * habitMultiplier * loadMultiplier),
    );
    return new Date(now.getTime() + ms);
  }

  nextMapProbeAt(
    tier: AutoUpdateTier,
    now: Date,
    state: AutoUpdateProbeStateRow,
  ): Date {
    const base = this.mapIntervalForTier(tier);
    const loadMultiplier = Number.isFinite(state.loadMultiplier)
      ? state.loadMultiplier
      : 1;
    return new Date(
      now.getTime() + Math.max(MINUTE, Math.floor(base * loadMultiplier)),
    );
  }

  shouldProbeRivalNow(state: AutoUpdateProbeStateRow, now: Date): boolean {
    if (!state.lastRivalProbeAt) {
      return true;
    }
    return (
      now.getTime() - state.lastRivalProbeAt.getTime() >=
      this.intervalForTier(state.tier)
    );
  }

  mapFingerprint(maps: SdgbWorkerUserMapEntry[]): {
    mapFingerprint: string;
    mapDistanceSum: number;
    rowCount: number;
  } {
    const pairs = maps
      .filter((m) => Number.isFinite(m.mapId) && Number.isFinite(m.distance))
      .map((m) => [m.mapId, m.distance] as const)
      .sort((a, b) => a[0] - b[0]);
    const stable = pairs
      .map(([mapId, distance]) => `${mapId}:${distance}`)
      .join('|');
    return {
      mapFingerprint: createHash('sha256').update(stable).digest('hex'),
      mapDistanceSum: pairs.reduce((sum, [, distance]) => sum + distance, 0),
      rowCount: pairs.length,
    };
  }

  decayTier(state: AutoUpdateProbeStateRow, now: Date): AutoUpdateTier {
    const lastSignal = maxDate(state.lastScoreChangedAt, state.lastMapDeltaAt);
    if (!lastSignal) {
      return 'cold';
    }
    const idleMs = now.getTime() - lastSignal.getTime();
    if (state.tier === 'hot' && idleMs <= this.hotSessionMs) {
      return 'hot';
    }
    if (idleMs <= this.warmMaxIdleMs) {
      return 'warm';
    }
    return 'cold';
  }

  rivalBackoffDelayMs(failureCount: number): number {
    return Math.min(
      AUTO_UPDATE_BACKOFF_POLICY.capMs,
      Math.floor(
        AUTO_UPDATE_BACKOFF_POLICY.baseMs *
          Math.pow(AUTO_UPDATE_BACKOFF_POLICY.factor, failureCount - 1),
      ),
    );
  }

  mapBackoffDelayMs(failureCount: number): number {
    return Math.min(HOUR, 5 * MINUTE * failureCount);
  }

  fcfsRetryDelayMs(failureCount: number): number {
    return Math.min(6 * HOUR, 30 * MINUTE * failureCount);
  }
}
