/* eslint-disable max-lines-per-function */
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { and, eq, like, sql } from 'drizzle-orm';

import { PgModule } from '../src/common/pg/pg.module';
import { PgService } from '../src/common/pg/pg.service';
import {
  autoUpdateProbeStates,
  autoUpdateRuns,
  autoUpdateTasks,
  scoreChanges,
  users,
} from '../src/common/pg/schema';
import { RedisModule } from '../src/common/redis/redis.module';
import { RedisService } from '../src/common/redis/redis.service';
import {
  AutoUpdateDailyFullUpdateService,
  dailyFullUpdateWindow,
} from '../src/modules/auto-update/services/auto-update-daily-full-update.service';
import { AutoUpdateFcfsWindowService } from '../src/modules/auto-update/services/auto-update-fcfs-window.service';
import { AutoUpdateSchedulerTimingService } from '../src/modules/auto-update/services/auto-update-scheduler-timing.service';
import { BotStatusService } from '../src/modules/bots/services/bot-status.service';
import { JobService } from '../src/modules/job/services/job.service';
import { ObservabilityIngestService } from '../src/modules/observability/services/observability-ingest.service';
import { ScoreChangeHistoryService } from '../src/modules/sync/services/score-change-history.service';
import {
  assertSafeTestDatabase,
  configureIsolatedE2ePgEnv,
} from './e2e-db-guard';

jest.setTimeout(60_000);

const redisPrefix = `auto-update-e2e:${process.pid}:`;
const testNow = new Date('2026-08-18T18:00:00.000Z');

type CreatedJob = {
  friendCode: string;
  musicIds?: string[];
  context?: Record<string, unknown>;
};

function createJobDouble(created: CreatedJob[]) {
  return {
    getActiveUpdateScoreByFriendCode: jest.fn().mockResolvedValue(null),
    getActiveFullUpdateScoreByFriendCode: jest.fn().mockResolvedValue(null),
    findById: jest.fn().mockResolvedValue(null),
    findLatestFcfsUpdate: jest.fn().mockResolvedValue(null),
    findLatestDailyFullUpdate: jest.fn().mockResolvedValue(null),
    countActiveUpdateScoreBySource: jest.fn().mockResolvedValue(0),
    create: jest.fn((input: CreatedJob) => {
      created.push(input);
      return Promise.resolve({ jobId: `job-${created.length}` });
    }),
  };
}

async function compileModule(created: CreatedJob[]): Promise<TestingModule> {
  const jobs = createJobDouble(created);
  const scoreChangesDouble = {
    changedScoreChartsByFriendBetween: jest.fn().mockResolvedValue([]),
  };
  const bots = {
    getHealthyBots: jest.fn().mockResolvedValue(
      Array.from({ length: 4 }, (_, index) => ({
        friendCode: `bot-${index + 1}`,
      })),
    ),
  };

  return Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
      PgModule,
      RedisModule,
    ],
    providers: [
      AutoUpdateSchedulerTimingService,
      AutoUpdateFcfsWindowService,
      AutoUpdateDailyFullUpdateService,
      { provide: JobService, useValue: jobs },
      { provide: ScoreChangeHistoryService, useValue: scoreChangesDouble },
      { provide: BotStatusService, useValue: bots },
      {
        provide: ObservabilityIngestService,
        useValue: {
          recordStructuredLogs: jest.fn(),
          recordJobTimelineEvent: jest.fn(),
        },
      },
    ],
  }).compile();
}

describe('auto-update FC/FS producer (local PG + Redis e2e)', () => {
  let moduleA: TestingModule | undefined;
  let moduleB: TestingModule | undefined;
  let pg: PgService | undefined;
  let expectedDb: string;
  const createdA: CreatedJob[] = [];
  const createdB: CreatedJob[] = [];

  beforeAll(async () => {
    const isolated = configureIsolatedE2ePgEnv('maimai_test');
    expectedDb = isolated.expectedDatabase;
    Object.assign(process.env, {
      PG_RETENTION_ENABLED: 'false',
      REDIS_HOST: '127.0.0.1',
      REDIS_PORT: '6379',
      REDIS_DB: '0',
      REDIS_PASSWORD: '',
      REDIS_KEY_PREFIX: redisPrefix,
      AUTO_UPDATE_TARGETED_FCFS_ENABLED: 'true',
      AUTO_UPDATE_FCFS_RATE_PER_MINUTE: '8',
      AUTO_UPDATE_FCFS_BURST: '2',
      AUTO_UPDATE_FCFS_DRAIN_INTERVAL_MS: '3600000',
      AUTO_UPDATE_FCFS_DRAIN_SCAN_LIMIT: '32',
      AUTO_UPDATE_FCFS_MAX_MUSIC_IDS_PER_JOB: '32',
      AUTO_UPDATE_FCFS_CONTINUATION_DELAY_MS: '300000',
      AUTO_UPDATE_DAILY_FULL_UPDATE_DRAIN_INTERVAL_MS: '3600000',
      AUTO_UPDATE_DAILY_FULL_UPDATE_BATCH_LIMIT: '8',
    });

    moduleA = await compileModule(createdA);
    const pgService = moduleA.get(PgService);
    pg = pgService;
    // Verify disposable test DB BEFORE Nest onModuleInit runs migrations/retention.
    await assertSafeTestDatabase(pgService.pool, expectedDb);
    await moduleA.init();
    moduleB = await compileModule(createdB);
    await moduleB.init();
  });

  afterAll(async () => {
    try {
      if (pg) {
        await assertSafeTestDatabase(pg.pool, expectedDb);
        await pg.pool.query(
          'TRUNCATE TABLE auto_update_probe_states, auto_update_tasks, auto_update_runs, auto_update_fcfs_staged, score_changes, users CASCADE',
        );
      }
      if (moduleA) {
        const redis = moduleA.get(RedisService);
        const keys = await redis.keys(`${redisPrefix}*`);
        await Promise.all(keys.map((key) => redis.del(key)));
      }
    } finally {
      try {
        if (moduleB) {
          await moduleB.close();
        }
      } finally {
        if (moduleA) {
          await moduleA.close();
        }
      }
    }
  });

  beforeEach(async () => {
    createdA.length = 0;
    createdB.length = 0;
    await assertSafeTestDatabase(pg!.pool, expectedDb);
    await pg!.pool.query(
      'TRUNCATE TABLE auto_update_probe_states, auto_update_tasks, auto_update_runs, auto_update_fcfs_staged, score_changes, users CASCADE',
    );
    const redis = moduleA!.get(RedisService);
    const keys = await redis.keys(`${redisPrefix}*`);
    await Promise.all(keys.map((key) => redis.del(key)));
  });

  async function countTasks(
    where: ReturnType<typeof eq> | ReturnType<typeof and>,
  ) {
    const [row] = await pg!.db
      .select({ count: sql<number>`count(*)::int` })
      .from(autoUpdateTasks)
      .where(where);
    return row?.count ?? 0;
  }

  it('shares an 8/minute burst-2 bucket across backend replicas and chunks CID lists', async () => {
    const musicIds = Array.from({ length: 40 }, (_, index) => `${index}_3`);
    await pg!.db.insert(autoUpdateProbeStates).values(
      ['friend-a', 'friend-b', 'friend-c'].map((friendCode) => ({
        friendCode,
        cabinetUserId: 100,
        enabled: true,
        tier: 'hot' as const,
        nextFcfsUpdateAt: new Date(testNow.getTime() - 60_000),
        pendingFcfsRequestedAt: new Date(testNow.getTime() - 60_000),
        pendingFcfsMusicIds: musicIds,
      })),
    );

    const serviceA = moduleA!.get(AutoUpdateFcfsWindowService);
    const serviceB = moduleB!.get(AutoUpdateFcfsWindowService);
    await expect(serviceA.runDrainOnce(testNow)).resolves.toMatchObject({
      healthyBots: 4,
      ratePerMinute: 8,
      due: 3,
      dispatched: 2,
      rateLimited: 1,
    });
    expect(createdA).toHaveLength(2);
    expect(createdA.every((job) => job.musicIds?.length === 32)).toBe(true);
    expect(await countTasks(eq(autoUpdateTasks.status, 'processing'))).toBe(2);

    await expect(serviceB.runDrainOnce(testNow)).resolves.toMatchObject({
      dispatched: 0,
      rateLimited: 1,
    });
    expect(createdB).toHaveLength(0);

    await new Promise((resolve) => setTimeout(resolve, 7_600));
    await expect(serviceB.runDrainOnce(testNow)).resolves.toMatchObject({
      dispatched: 1,
      rateLimited: 0,
    });
    expect(createdB).toHaveLength(1);
  });

  it('stages daily full-update tasks through the real PG schema', async () => {
    const window = dailyFullUpdateWindow(testNow, 1)!;
    const inWindowTs = new Date(window.start.getTime() + 60_000);
    const outOfWindowTs = new Date(window.start.getTime() - 60_000);

    await pg!.db.insert(autoUpdateProbeStates).values([
      {
        friendCode: 'daily-a',
        cabinetUserId: 200,
        enabled: true,
        tier: 'cold' as const,
      },
      {
        friendCode: 'daily-b',
        cabinetUserId: 201,
        enabled: true,
        tier: 'cold' as const,
      },
      {
        friendCode: 'daily-out-of-window',
        cabinetUserId: 202,
        enabled: true,
        tier: 'cold' as const,
      },
      {
        friendCode: 'daily-disabled',
        cabinetUserId: 203,
        enabled: false,
        tier: 'cold' as const,
      },
    ]);
    await pg!.db.insert(scoreChanges).values([
      {
        id: 'sc-daily-a',
        changeSetId: 'cs-a',
        friendCode: 'daily-a',
        observedAt: inWindowTs,
        sourceType: 'auto_update_rival',
        sourceId: 'src-daily-a',
        syncId: 'sync-a',
        afterScoreVersion: 1,
        musicId: '100',
        chartIndex: 3,
        type: 'dx',
      },
      {
        id: 'sc-daily-b',
        changeSetId: 'cs-b',
        friendCode: 'daily-b',
        observedAt: inWindowTs,
        sourceType: 'auto_update_rival',
        sourceId: 'src-daily-b',
        syncId: 'sync-b',
        afterScoreVersion: 1,
        musicId: '101',
        chartIndex: 3,
        type: 'dx',
      },
      {
        id: 'sc-daily-out',
        changeSetId: 'cs-out',
        friendCode: 'daily-out-of-window',
        observedAt: outOfWindowTs,
        sourceType: 'auto_update_rival',
        sourceId: 'src-daily-out',
        syncId: 'sync-out',
        afterScoreVersion: 1,
        musicId: '102',
        chartIndex: 3,
        type: 'dx',
      },
      {
        id: 'sc-daily-disabled',
        changeSetId: 'cs-dis',
        friendCode: 'daily-disabled',
        observedAt: inWindowTs,
        sourceType: 'auto_update_rival',
        sourceId: 'src-daily-disabled',
        syncId: 'sync-dis',
        afterScoreVersion: 1,
        musicId: '103',
        chartIndex: 3,
        type: 'dx',
      },
    ]);
    const daily = moduleA!.get(AutoUpdateDailyFullUpdateService);

    await expect(daily.run(testNow)).resolves.toMatchObject({ staged: 2 });
    expect(
      await countTasks(eq(autoUpdateTasks.type, 'daily_full_update')),
    ).toBe(2);
    const [runCount] = await pg!.db
      .select({ count: sql<number>`count(*)::int` })
      .from(autoUpdateRuns)
      .where(
        and(
          like(autoUpdateRuns.bucketKey, 'daily-full-update:%'),
          eq(autoUpdateRuns.status, 'completed'),
        ),
      );
    expect(runCount?.count).toBe(1);
  });

  it('fills an independent eight-job daily waterline in one drain tick', async () => {
    const dailyUsers = Array.from({ length: 10 }, (_, index) => ({
      id: `user-daily-${index}`,
      friendCode: `daily-${index}`,
      cabinetUserId: 10_000 + index,
      autoUpdate: true,
    }));
    await pg!.db.insert(users).values(dailyUsers);
    await pg!.db.insert(autoUpdateProbeStates).values(
      dailyUsers.map((u) => ({
        friendCode: u.friendCode,
        cabinetUserId: u.cabinetUserId,
        enabled: true,
        tier: 'cold' as const,
      })),
    );
    await pg!.db.insert(autoUpdateTasks).values(
      Array.from({ length: 10 }, (_, index) => ({
        id: `daily-full-update:2026-08-17:daily-${index}`,
        type: 'daily_full_update' as const,
        friendCode: `daily-${index}`,
        cabinetUserId: 10_000 + index,
        status: 'queued' as const,
        runAt: testNow,
        attempts: 0,
        metrics: { businessDate: '2026-08-17' },
      })),
    );
    const daily = moduleA!.get(AutoUpdateDailyFullUpdateService);

    const result = await daily.runDrainOnce(testNow);

    expect(result).toMatchObject({
      activeDailyUpdateScores: 0,
      dispatchLimit: 8,
      dispatched: 8,
    });
    expect(
      await countTasks(
        and(
          eq(autoUpdateTasks.type, 'daily_full_update'),
          eq(autoUpdateTasks.status, 'processing'),
        ),
      ),
    ).toBe(8);
    expect(
      await countTasks(
        and(
          eq(autoUpdateTasks.type, 'daily_full_update'),
          eq(autoUpdateTasks.status, 'queued'),
        ),
      ),
    ).toBe(2);
  });
});
