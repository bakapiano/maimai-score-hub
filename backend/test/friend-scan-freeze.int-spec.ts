/* eslint-disable max-lines-per-function */
/**
 * Real PostgreSQL + Real Redis End-to-End Test for the Per-Bot Friend Scan
 * Freeze + Drain Barrier (`WorkerDxnetJobsController` +
 * `BotFriendMutationBarrierService` + `DxnetCabinetPreparationService`).
 */
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import request from 'supertest';
import type { App } from 'supertest/types';

import { WorkerDxnetJobsController } from '../src/api/workers/worker-dxnet-jobs.controller';
import { SharedSecretGuard } from '../src/common/guards/shared-secret.guard';
import { runPgMigrations } from '../src/common/pg/pg-migrator';
import { PgService } from '../src/common/pg/pg.service';
import {
  botFriendships,
  botStatuses,
  jobs,
  pgSchema,
} from '../src/common/pg/schema';
import { RedisModule } from '../src/common/redis/redis.module';
import { RedisService } from '../src/common/redis/redis.service';
import { QrLoginService } from '../src/modules/auth/services/qr-login.service';
import { BotFriendMutationBarrierService } from '../src/modules/bots/services/bot-friend-mutation-barrier.service';
import { BotFriendshipPoolService } from '../src/modules/bots/services/bot-friendship-pool.service';
import { BotStatusService } from '../src/modules/bots/services/bot-status.service';
import { DxnetBotAssignmentBusyFilter } from '../src/modules/job/dxnet-job.exceptions';
import { DxnetCabinetPreparationService } from '../src/modules/job/services/dxnet-cabinet-preparation.service';
import { JobFriendshipService } from '../src/modules/job/services/job-friendship.service';
import { JobService } from '../src/modules/job/services/job.service';
import { SdgbJobDispatcher } from '../src/modules/sdgb-worker/services/sdgb-job.dispatcher';
import {
  assertSafeTestDatabase,
  configureIsolatedE2ePgEnv,
} from './e2e-db-guard';

jest.setTimeout(60_000);

const BOT_CODE = '336560109012350';
const REDIS_PREFIX = `friend-scan-freeze-e2e:${process.pid}:`;

describe('Friend Scan Freeze real PG + Redis E2E', () => {
  let pool: Pool;
  let db: ReturnType<typeof drizzle<typeof pgSchema>>;
  let app: INestApplication;
  let barrier: BotFriendMutationBarrierService;
  let sdgbAddRivalCalls = 0;
  let releaseAddRival: (() => void) | null = null;

  beforeAll(async () => {
    const pgCfg = configureIsolatedE2ePgEnv('maimai_friend_scan_freeze_e2e');
    pool = new Pool({ connectionString: pgCfg.connectionUrl });
    await assertSafeTestDatabase(pool, pgCfg.expectedDatabase);
    await runPgMigrations(pool);
    db = drizzle(pool, { schema: pgSchema });

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              REDIS_URL: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
              REDIS_KEY_PREFIX: REDIS_PREFIX,
            }),
          ],
        }),
        RedisModule,
      ],
      controllers: [WorkerDxnetJobsController],
      providers: [
        BotFriendMutationBarrierService,
        { provide: PgService, useValue: { db, pool } },
        BotStatusService,
        BotFriendshipPoolService,
        DxnetCabinetPreparationService,
        {
          provide: JobService,
          useValue: {
            getActiveFriendCodesByBot: jest.fn(() => Promise.resolve([])),
          },
        },
        {
          provide: QrLoginService,
          useValue: {
            getRunningRivalNames: jest.fn(() => Promise.resolve([])),
          },
        },
        {
          provide: JobFriendshipService,
          useValue: {
            getTargetCabinetUserId: jest.fn(() => Promise.resolve(12345678)),
          },
        },
        {
          provide: SdgbJobDispatcher,
          useValue: {
            enqueueAddRival: jest.fn(() => {
              sdgbAddRivalCalls += 1;
              return Promise.resolve({ id: `sdgb-${sdgbAddRivalCalls}` });
            }),
            waitForTerminal: jest.fn(async () => {
              if (releaseAddRival) {
                await new Promise<void>((resolve) => {
                  const finish = releaseAddRival;
                  releaseAddRival = resolve;
                  void finish;
                });
              }
              return {
                status: 'completed',
                result: { returnCode1: 1, returnCode2: 1 },
              };
            }),
          },
        },
      ],
    })
      .overrideGuard(SharedSecretGuard)
      .useValue({ canActivate: () => true })
      .compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalFilters(new DxnetBotAssignmentBusyFilter());
    await app.init();
    barrier = moduleRef.get(BotFriendMutationBarrierService);
  });

  beforeEach(async () => {
    sdgbAddRivalCalls = 0;
    releaseAddRival = null;
    await barrier.releaseScanFreeze(BOT_CODE, 'holder-1');
    await barrier.releaseScanFreeze(BOT_CODE, 'holder-2');
    await db.delete(botFriendships);
    await db.delete(jobs);
    await db.delete(botStatuses);
  });

  afterAll(async () => {
    const redis = app?.get(RedisService, { strict: false });
    if (redis) {
      await redis.onModuleDestroy().catch(() => {});
    }
    await app?.close();
    await pool?.end();
  });

  it('freezes claim-evictions and background prepare, while interactive prepare waits and succeeds after unfreeze', async () => {
    const httpServer = app.getHttpServer() as App;
    const now = new Date();
    const bgJobId = randomUUID();
    const fgJobId = randomUUID();

    await db.insert(botStatuses).values({
      friendCode: BOT_CODE,
      available: true,
      lastReportedAt: now,
      friendCount: 30,
      cabinetUserId: 999999,
    });
    for (const [id, lane, fc] of [
      [bgJobId, 'background', '100000000000001'],
      [fgJobId, 'interactive', '100000000000002'],
    ] as const) {
      await db.insert(jobs).values({
        id,
        friendCode: fc,
        jobType: 'update_score',
        status: 'processing',
        stage: 'update_score',
        botUserFriendCode: BOT_CODE,
        routing: {
          version: 2,
          lane,
          deliveryEpoch: 1,
          queueName: `dxnet.${lane}.${BOT_CODE}`,
          assignmentMode: 'pinned',
          routedAt: now.toISOString(),
        } as never,
        execution: {
          deliveryEpoch: 1,
          attemptsStarted: 1,
          workerId: 'worker-e2e',
          startedAt: now.toISOString(),
        },
        cabinetFriendship: {
          status: 'pending',
          botFriendCode: BOT_CODE,
          deliveryEpoch: 1,
          attemptsStarted: 1,
          sdgbJobId: null,
          lastError: null,
        },
        createdAt: now,
        updatedAt: now,
      });
    }

    // 1. Acquire scan freeze via real worker HTTP endpoint
    const freezeRes = await request(httpServer)
      .post(`/api/v1/workers/dxnet/bots/${BOT_CODE}/friendships/scan-freeze`)
      .send({ holderId: 'holder-1', ttlMs: 10_000 })
      .expect(200);
    expect(freezeRes.body).toEqual({
      acquired: true,
      drained: true,
      inFlightRemaining: 0,
    });

    // 2. claim-evictions immediately yields empty array while frozen
    const evictRes = await request(httpServer)
      .post(
        `/api/v1/workers/dxnet/bots/${BOT_CODE}/friendships/claim-evictions`,
      )
      .send({
        observedFriends: [{ friendCode: '200000000000001', userName: 'Old' }],
      })
      .expect(200);
    expect(evictRes.body).toEqual({ evictFriendCodes: [] });

    // 3. Background prepare fails fast with 409/503 bot_assignment_busy without calling SDGB addRival
    const bgRes = await request(httpServer)
      .post(`/api/v1/workers/dxnet/jobs/${bgJobId}/prepare-cabinet-friendship`)
      .send({
        execution: {
          deliveryEpoch: 1,
          attemptsStarted: 1,
          workerId: 'worker-e2e',
        },
      });
    expect([409, 503]).toContain(bgRes.status);
    expect((bgRes.body as { code?: string }).code).toBe('bot_assignment_busy');
    expect(sdgbAddRivalCalls).toBe(0);

    // 4. Interactive prepare waits briefly and completes cleanly once unfreeze arrives
    let fgDone = false;
    const fgPromise = request(httpServer)
      .post(`/api/v1/workers/dxnet/jobs/${fgJobId}/prepare-cabinet-friendship`)
      .send({
        execution: {
          deliveryEpoch: 1,
          attemptsStarted: 1,
          workerId: 'worker-e2e',
        },
      })
      .then((res) => {
        fgDone = true;
        return res;
      });

    await new Promise((r) => setTimeout(r, 120));
    expect(fgDone).toBe(false);

    const unfreezeRes = await request(httpServer)
      .post(`/api/v1/workers/dxnet/bots/${BOT_CODE}/friendships/scan-unfreeze`)
      .send({ holderId: 'holder-1' })
      .expect(200);
    expect(unfreezeRes.body).toEqual({ released: true });

    const fgRes = await fgPromise;
    expect(fgRes.status).toBe(200);
    expect(fgRes.body).toEqual({ status: 'ready' });
    expect(sdgbAddRivalCalls).toBe(1);
  });
});
