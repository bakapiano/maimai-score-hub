import { ConfigService } from '@nestjs/config';

import { AutoUpdateSchedulerTimingService } from './auto-update-scheduler-timing.service';

describe('AutoUpdateSchedulerTimingService', () => {
  it('accepts an explicit production probe capacity profile without changing deadlines', () => {
    const timing = new AutoUpdateSchedulerTimingService(
      new ConfigService({
        AUTO_UPDATE_RIVAL_CONCURRENCY: '16',
        AUTO_UPDATE_MAP_CONCURRENCY: '8',
        AUTO_UPDATE_RIVAL_BATCH_LIMIT: '480',
        AUTO_UPDATE_MAP_BATCH_LIMIT: '240',
      }),
    );

    expect(timing.concurrency).toBe(16);
    expect(timing.mapConcurrency).toBe(8);
    expect(timing.rivalBatchLimit).toBe(480);
    expect(timing.mapBatchLimit).toBe(240);
    expect(timing.sweepHardTimeoutMs).toBe(600_000);
    expect(timing.rivalTimeoutMs).toBe(120_000);
    expect(timing.mapTimeoutMs).toBe(60_000);
  });

  it('defaults settled full update dispatch to a twelve-job waterline', () => {
    const timing = new AutoUpdateSchedulerTimingService(new ConfigService());

    expect(timing.rivalBatchLimit).toBe(480);
    expect(timing.mapBatchLimit).toBe(120);
    expect(timing.concurrency).toBe(4);
    expect(timing.mapConcurrency).toBe(2);
    expect(timing.settledFullUpdateBatchLimit).toBe(12);
    expect(timing.settledFullUpdateMaxActive).toBe(12);
    expect(timing.settledFullUpdateDispatchLimit(0)).toBe(12);
    expect(timing.settledFullUpdateDispatchLimit(5)).toBe(7);
    expect(timing.settledFullUpdateDispatchLimit(12)).toBe(0);
    expect(timing.settledFullUpdateDispatchLimit(20)).toBe(0);
    expect(timing.dailyFullUpdateHour).toBe(1);
    expect(timing.fcfsEnabled).toBe(false);
    expect(timing.fastFcfsEnabled).toBe(false);
    expect(timing.fastFcfsRatePerMinute).toBe(35);
    expect(timing.fastFcfsMaxRatePerMinute).toBe(100);
    expect(timing.fastFcfsRateForHealthyBots(0)).toBe(0);
    expect(timing.fastFcfsRateForHealthyBots(1)).toBe(35);
    expect(timing.fastFcfsRateForHealthyBots(2)).toBe(70);
    expect(timing.fastFcfsRateForHealthyBots(3)).toBe(100);
    expect(timing.fastFcfsL1BgJobsPerBot).toBe(16);
    expect(timing.fastFcfsL2BgJobsPerBot).toBe(32);
    expect(timing.settledDiffScopedEnabled).toBe(true);
    expect(timing.settledMaxRetries).toBe(3);
    expect(timing.settledFullUpdateRetryDelayMs(1)).toBe(10 * 60_000);
    expect(timing.settledFullUpdateRetryDelayMs(2)).toBe(30 * 60_000);
    expect(timing.settledFullUpdateRetryDelayMs(3)).toBe(2 * 60 * 60_000);
    expect(timing.fcfsClaimTimeoutMs).toBe(5 * 60_000);
    expect(timing.fcfsRatePerMinute).toBe(8);
    expect(timing.fcfsBurst).toBe(2);
    expect(timing.fcfsMaxMusicIdsPerJob).toBe(32);
    expect(timing.fcfsRateForHealthyBots(4)).toBe(8);
    expect(timing.fcfsRateForHealthyBots(3)).toBe(5);
    expect(timing.fcfsRateForHealthyBots(2)).toBe(3);
    expect(timing.fcfsRateForHealthyBots(1)).toBe(0);
    expect(timing.settledFullUpdateClaimTimeoutMs).toBe(5 * 60_000);
    expect(timing.dailyFullUpdateDrainIntervalMs).toBe(5_000);
    expect(timing.dailyFullUpdateBatchLimit).toBe(8);
    expect(timing.dailyFullUpdateMaxActive).toBe(8);
    expect(timing.dailyFullUpdateDispatchLimit(0)).toBe(8);
    expect(timing.dailyFullUpdateDispatchLimit(6)).toBe(2);
    expect(timing.dailyFullUpdateDispatchLimit(8)).toBe(0);
  });

  it('reads an independent settled full update batch limit', () => {
    const timing = new AutoUpdateSchedulerTimingService(
      new ConfigService({
        AUTO_UPDATE_MAP_BATCH_LIMIT: 30,
        AUTO_UPDATE_SETTLED_FULL_UPDATE_BATCH_LIMIT: 7,
        AUTO_UPDATE_SETTLED_FULL_UPDATE_MAX_ACTIVE: 10,
        AUTO_UPDATE_DAILY_FULL_UPDATE_HOUR: 3,
        AUTO_UPDATE_DAILY_FULL_UPDATE_BATCH_LIMIT: 5,
        AUTO_UPDATE_DAILY_FULL_UPDATE_MAX_ACTIVE: 6,
        AUTO_UPDATE_TARGETED_FCFS_ENABLED: 'true',
        AUTO_UPDATE_FAST_FCFS_ENABLED: 'true',
        AUTO_UPDATE_FAST_FCFS_RATE_PER_MINUTE: 40,
        AUTO_UPDATE_FAST_FCFS_MAX_RATE_PER_MINUTE: 90,
        AUTO_UPDATE_FAST_FCFS_L1_BG_JOBS_PER_BOT: 12,
        AUTO_UPDATE_FAST_FCFS_L2_BG_JOBS_PER_BOT: 24,
        AUTO_UPDATE_SETTLED_DIFF_SCOPED_ENABLED: 'false',
        AUTO_UPDATE_SETTLED_MAX_RETRIES: 5,
        AUTO_UPDATE_FCFS_CLAIM_TIMEOUT_MS: 123_000,
        AUTO_UPDATE_FCFS_RATE_PER_MINUTE: 6,
        AUTO_UPDATE_FCFS_BURST: 3,
        AUTO_UPDATE_FCFS_MAX_MUSIC_IDS_PER_JOB: 24,
        AUTO_UPDATE_SETTLED_FULL_UPDATE_CLAIM_TIMEOUT_MS: 234_000,
      }),
    );

    expect(timing.mapBatchLimit).toBe(30);
    expect(timing.settledFullUpdateBatchLimit).toBe(7);
    expect(timing.settledFullUpdateMaxActive).toBe(10);
    expect(timing.settledFullUpdateDispatchLimit(2)).toBe(7);
    expect(timing.settledFullUpdateDispatchLimit(8)).toBe(2);
    expect(timing.dailyFullUpdateHour).toBe(3);
    expect(timing.fcfsEnabled).toBe(true);
    expect(timing.fastFcfsEnabled).toBe(true);
    expect(timing.fastFcfsRatePerMinute).toBe(40);
    expect(timing.fastFcfsMaxRatePerMinute).toBe(90);
    expect(timing.fastFcfsRateForHealthyBots(2)).toBe(80);
    expect(timing.fastFcfsRateForHealthyBots(3)).toBe(90);
    expect(timing.fastFcfsL1BgJobsPerBot).toBe(12);
    expect(timing.fastFcfsL2BgJobsPerBot).toBe(24);
    expect(timing.settledDiffScopedEnabled).toBe(false);
    expect(timing.settledMaxRetries).toBe(5);
    expect(timing.fcfsClaimTimeoutMs).toBe(123_000);
    expect(timing.fcfsRatePerMinute).toBe(6);
    expect(timing.fcfsBurst).toBe(3);
    expect(timing.fcfsMaxMusicIdsPerJob).toBe(24);
    expect(timing.fcfsRateForHealthyBots(4)).toBe(6);
    expect(timing.settledFullUpdateClaimTimeoutMs).toBe(234_000);
    expect(timing.dailyFullUpdateDispatchLimit(0)).toBe(5);
    expect(timing.dailyFullUpdateDispatchLimit(4)).toBe(2);
  });
});
