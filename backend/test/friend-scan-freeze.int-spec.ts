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
import { CabinetIdentityMatcherService } from '../src/modules/auth/services/cabinet-identity-matcher.service';
import { QrLoginService } from '../src/modules/auth/services/qr-login.service';
import { BotFriendMutationBarrierService } from '../src/modules/bots/services/bot-friend-mutation-barrier.service';
import { BotFriendSnapshotService } from '../src/modules/bots/services/bot-friend-snapshot.service';
import { BotFriendshipPoolService } from '../src/modules/bots/services/bot-friendship-pool.service';
import { BotStatusService } from '../src/modules/bots/services/bot-status.service';
import { DxnetBotAssignmentBusyFilter } from '../src/modules/job/dxnet-job.exceptions';
import { DxnetCabinetPreparationService } from '../src/modules/job/services/dxnet-cabinet-preparation.service';
import { DxnetRoutingControlService } from '../src/modules/job/services/dxnet-routing-control.service';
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
  let snapshotService: BotFriendSnapshotService;
  let identityMatcher: CabinetIdentityMatcherService;
  let sdgbAddRivalCalls = 0;
  let waitHook: (() => Promise<void>) | null = null;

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
        BotFriendSnapshotService,
        CabinetIdentityMatcherService,
        { provide: PgService, useValue: { db, pool } },
        BotStatusService,
        BotFriendshipPoolService,
        DxnetCabinetPreparationService,
        {
          provide: DxnetRoutingControlService,
          useValue: {
            get: jest.fn(() => Promise.resolve({ botAllowlist: null })),
            isClaimFlowEnabled: jest.fn(() => true),
          },
        },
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
              if (waitHook) {
                await waitHook();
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
    snapshotService = moduleRef.get(BotFriendSnapshotService);
    identityMatcher = moduleRef.get(CabinetIdentityMatcherService);
  });

  beforeEach(async () => {
    sdgbAddRivalCalls = 0;
    waitHook = null;
    await barrier.releaseScanFreeze(BOT_CODE, 'holder-1');
    await barrier.releaseScanFreeze(BOT_CODE, 'holder-2');
    await barrier.releaseScanFreeze(BOT_CODE, 'holder-drain');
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

  it('waits for an in-flight addRival to drain before returning scan-freeze drained=true while rejecting new background prepares', async () => {
    const httpServer = app.getHttpServer() as App;
    const now = new Date();
    const slowJobId = randomUUID();
    const secondBgJobId = randomUUID();

    await db.insert(botStatuses).values({
      friendCode: BOT_CODE,
      available: true,
      lastReportedAt: now,
      friendCount: 30,
      cabinetUserId: 999999,
    });
    for (const [id, fc] of [
      [slowJobId, '100000000000011'],
      [secondBgJobId, '100000000000012'],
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
          lane: 'background',
          deliveryEpoch: 1,
          queueName: `dxnet.background.${BOT_CODE}`,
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

    let resumeAddRival!: () => void;
    let enteredWait!: () => void;
    const enteredPromise = new Promise<void>((r) => {
      enteredWait = r;
    });
    const gatePromise = new Promise<void>((r) => {
      resumeAddRival = r;
    });
    waitHook = async () => {
      enteredWait();
      await gatePromise;
    };

    const slowPreparePromise = request(httpServer)
      .post(
        `/api/v1/workers/dxnet/jobs/${slowJobId}/prepare-cabinet-friendship`,
      )
      .send({
        execution: {
          deliveryEpoch: 1,
          attemptsStarted: 1,
          workerId: 'worker-e2e',
        },
      })
      .then((res) => res);

    await enteredPromise;
    expect(await barrier.getInFlightMutations(BOT_CODE)).toBe(1);

    // Start scan-freeze while addRival is still in-flight; it must block until drained.
    let freezeDone = false;
    const freezePromise = request(httpServer)
      .post(`/api/v1/workers/dxnet/bots/${BOT_CODE}/friendships/scan-freeze`)
      .send({ holderId: 'holder-drain', ttlMs: 10_000, drainTimeoutMs: 5_000 })
      .then((res) => {
        freezeDone = true;
        return res;
      });

    await new Promise((r) => setTimeout(r, 120));
    expect(freezeDone).toBe(false);

    // New background prepare during drain must fail fast with bot_assignment_busy.
    const secondBgRes = await request(httpServer)
      .post(
        `/api/v1/workers/dxnet/jobs/${secondBgJobId}/prepare-cabinet-friendship`,
      )
      .send({
        execution: {
          deliveryEpoch: 1,
          attemptsStarted: 1,
          workerId: 'worker-e2e',
        },
      });
    expect([409, 503]).toContain(secondBgRes.status);
    expect((secondBgRes.body as { code?: string }).code).toBe(
      'bot_assignment_busy',
    );
    expect(sdgbAddRivalCalls).toBe(1);

    // Release in-flight addRival; scan-freeze should now drain and return cleanly.
    resumeAddRival();
    const [slowRes, freezeRes] = await Promise.all([
      slowPreparePromise,
      freezePromise,
    ]);
    expect(slowRes.status).toBe(200);
    expect(slowRes.body).toEqual({ status: 'ready' });
    expect(freezeRes.status).toBe(200);
    expect(freezeRes.body).toEqual({
      acquired: true,
      drained: true,
      inFlightRemaining: 0,
    });

    await request(httpServer)
      .post(`/api/v1/workers/dxnet/bots/${BOT_CODE}/friendships/scan-unfreeze`)
      .send({ holderId: 'holder-drain' })
      .expect(200);
    expect(await barrier.getInFlightMutations(BOT_CODE)).toBe(0);
    expect(await barrier.isScanFrozen(BOT_CODE)).toBe(false);
  });

  it('survives a 20-way concurrent race on real Redis + PG with zero 500s, serial freeze ownership, and zero leaked counters', async () => {
    const httpServer = app.getHttpServer() as App;
    const now = new Date();
    const bgIds: string[] = [];
    const fgIds: string[] = [];

    await db.insert(botStatuses).values({
      friendCode: BOT_CODE,
      available: true,
      lastReportedAt: now,
      friendCount: 30,
      cabinetUserId: 999999,
    });

    for (let i = 0; i < 6; i++) {
      const bgId = randomUUID();
      const fgId = randomUUID();
      bgIds.push(bgId);
      fgIds.push(fgId);
      for (const [id, lane, fc] of [
        [bgId, 'background', `10000000000010${i}`],
        [fgId, 'interactive', `10000000000020${i}`],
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
    }

    // Small delay inside addRival so concurrent prepares overlap with freeze contenders.
    waitHook = () => new Promise((r) => setTimeout(r, 25));

    const timeline: string[] = [];
    const holder1Promise = request(httpServer)
      .post(`/api/v1/workers/dxnet/bots/${BOT_CODE}/friendships/scan-freeze`)
      .send({ holderId: 'holder-1', ttlMs: 2_000, waitTimeoutMs: 5_000 })
      .then((res) => {
        timeline.push(
          `h1-acq:${res.status}:${(res.body as { acquired?: boolean }).acquired}`,
        );
        return res;
      });
    const holder2Promise = request(httpServer)
      .post(`/api/v1/workers/dxnet/bots/${BOT_CODE}/friendships/scan-freeze`)
      .send({ holderId: 'holder-2', ttlMs: 2_000, waitTimeoutMs: 5_000 })
      .then((res) => {
        timeline.push(
          `h2-acq:${res.status}:${(res.body as { acquired?: boolean }).acquired}`,
        );
        return res;
      });

    // Release holder-1 after 150ms, then holder-2 after another 150ms.
    const releaseTimer1 = setTimeout(() => {
      void barrier.releaseScanFreeze(BOT_CODE, 'holder-1');
    }, 150);
    const releaseTimer2 = setTimeout(() => {
      void barrier.releaseScanFreeze(BOT_CODE, 'holder-2');
    }, 300);

    const bgPromises = bgIds.map((id) =>
      request(httpServer)
        .post(`/api/v1/workers/dxnet/jobs/${id}/prepare-cabinet-friendship`)
        .send({
          execution: {
            deliveryEpoch: 1,
            attemptsStarted: 1,
            workerId: 'worker-e2e',
          },
        }),
    );
    const fgPromises = fgIds.map((id) =>
      request(httpServer)
        .post(`/api/v1/workers/dxnet/jobs/${id}/prepare-cabinet-friendship`)
        .send({
          execution: {
            deliveryEpoch: 1,
            attemptsStarted: 1,
            workerId: 'worker-e2e',
          },
        }),
    );
    const evictPromises = Array.from({ length: 6 }, (_, i) =>
      request(httpServer)
        .post(
          `/api/v1/workers/dxnet/bots/${BOT_CODE}/friendships/claim-evictions`,
        )
        .send({
          observedFriends: [
            { friendCode: `20000000000030${i}`, userName: `Evict${i}` },
          ],
        }),
    );

    const [h1Res, h2Res, bgResults, fgResults, evictResults] =
      await Promise.all([
        holder1Promise,
        holder2Promise,
        Promise.all(bgPromises),
        Promise.all(fgPromises),
        Promise.all(evictPromises),
      ]);
    clearTimeout(releaseTimer1);
    clearTimeout(releaseTimer2);

    expect(h1Res.status).toBe(200);
    expect(h2Res.status).toBe(200);
    expect((h1Res.body as { acquired?: boolean }).acquired).toBe(true);
    expect((h2Res.body as { acquired?: boolean }).acquired).toBe(true);
    expect(timeline).toHaveLength(2);

    for (const res of [...bgResults, ...fgResults]) {
      expect([200, 409, 503]).toContain(res.status);
      if (res.status !== 200) {
        expect((res.body as { code?: string }).code).toBe(
          'bot_assignment_busy',
        );
      }
    }
    for (const res of evictResults) {
      expect(res.status).toBe(200);
      expect(
        Array.isArray(
          (res.body as { evictFriendCodes?: unknown }).evictFriendCodes,
        ),
      ).toBe(true);
    }

    // Ensure final cleanup leaves zero leaked Redis counters or locks.
    await barrier.releaseScanFreeze(BOT_CODE, 'holder-1');
    await barrier.releaseScanFreeze(BOT_CODE, 'holder-2');
    expect(await barrier.getInFlightMutations(BOT_CODE)).toBe(0);
    expect(await barrier.isScanFrozen(BOT_CODE)).toBe(false);
  });

  it('ignores stale pre-scan bot_statuses snapshot and matches QR user from incomplete job.result.friends', async () => {
    const attemptCreatedAt = new Date('2027-01-02T10:00:00.000Z');
    const staleSnapshotAt = new Date(attemptCreatedAt.getTime() - 60_000);

    // Real PG snapshot written 60s before the QR attempt, missing NewPlayer.
    await snapshotService.report(
      BOT_CODE,
      [
        {
          friendCode: '300000000000001',
          userName: 'ExistingPlayer',
          rating: 14000,
          awakeningCount: 10,
        },
      ],
      staleSnapshotAt,
    );

    const attempt = {
      id: randomUUID(),
      purpose: 'login' as const,
      ownerUserId: null,
      expectedFriendCode: null,
      status: 'waiting_snapshot' as const,
      cabinetUserId: 88888888,
      rivalName: 'NewPlayer',
      computedRating: 15234,
      expectedAwakeningCount: 42,
      ratingSource: 'preview' as const,
      beforeFriendCodes: null,
      botUserFriendCode: BOT_CODE,
      dxnetJobId: randomUUID(),
      resolvedFriendCode: null,
      token: null,
      refreshToken: null,
      error: null,
      createdAt: attemptCreatedAt,
      updatedAt: attemptCreatedAt,
    };

    // Freshness clamp (freshAfter = attemptCreatedAt) rejects the stale snapshot safely.
    const snapRes = await identityMatcher.resolveAttemptSnapshot(
      attempt,
      attemptCreatedAt,
    );
    expect(snapRes).toEqual({ kind: 'waiting' });

    // Direct match against incomplete job.result.friends containing NewPlayer succeeds cleanly.
    const directRes = await identityMatcher.resolveAttemptFromFriends(attempt, [
      {
        friendCode: '300000000000001',
        userName: 'ExistingPlayer',
        rating: 14000,
        awakeningCount: 10,
      },
      {
        friendCode: '300000000000999',
        userName: 'NewPlayer',
        rating: 15234,
        awakeningCount: 42,
      },
    ]);
    expect(directRes).toEqual({
      kind: 'found',
      friendCode: '300000000000999',
      botFriendCode: BOT_CODE,
    });

    // Global snapshot in PG was NOT polluted.
    const stored = await snapshotService.get(BOT_CODE);
    expect(stored?.friends).toHaveLength(1);
    expect(stored?.updatedAt?.getTime()).toBe(staleSnapshotAt.getTime());
  });
});
