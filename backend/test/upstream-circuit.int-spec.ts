/* eslint-disable max-lines-per-function */
/**
 * Real PostgreSQL + Real Redis End-to-End Integration Test for the Dual-Upstream
 * Circuit Breaker (`dxnet` + `sdgb`), Worker Maintenance Heartbeat, Partial-Scrape
 * Friend Count Reporting, API Fail-Fast Guards, Preparation Short-Circuit, and
 * Auto-Update Maintenance Deferral.
 */
import { randomUUID } from 'node:crypto';
import type { UpstreamStatusResponse } from '@maimai-score-hub/shared';
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import request from 'supertest';
import type { App } from 'supertest/types';

import { MeCabinetScoreJobsController } from '../src/api/me/me-cabinet-score-jobs.controller';
import { MeDxnetJobsController } from '../src/api/me/me-dxnet-jobs.controller';
import { UpstreamStatusController } from '../src/api/public/upstream-status.controller';
import { WorkerBotStatusController } from '../src/api/workers/worker-bots.controller';
import { SharedSecretGuard } from '../src/common/guards/shared-secret.guard';
import { newEntityId } from '../src/common/pg/ids';
import { runPgMigrations } from '../src/common/pg/pg-migrator';
import { PgService } from '../src/common/pg/pg.service';
import {
  autoUpdateProbeStates,
  autoUpdateTasks,
  botStatuses,
  jobs,
  pgSchema,
  users,
} from '../src/common/pg/schema';
import { RedisLeaseService } from '../src/common/redis/redis-lease.service';
import { RedisModule } from '../src/common/redis/redis.module';
import { RedisService } from '../src/common/redis/redis.service';
import { UpstreamCircuitService } from '../src/common/upstream-circuit';
import { AuthGuard } from '../src/modules/auth/guards/auth.guard';
import { AutoUpdateDailyFullUpdateService } from '../src/modules/auto-update/services/auto-update-daily-full-update.service';
import { AutoUpdateSchedulerTimingService } from '../src/modules/auto-update/services/auto-update-scheduler-timing.service';
import { BotFriendSnapshotService } from '../src/modules/bots/services/bot-friend-snapshot.service';
import { BotStatusService } from '../src/modules/bots/services/bot-status.service';
import { CabinetScoreSyncService } from '../src/modules/cabinet-score-sync/cabinet-score-sync.service';
import { DxnetCabinetPreparationService } from '../src/modules/job/services/dxnet-cabinet-preparation.service';
import { JobFriendshipService } from '../src/modules/job/services/job-friendship.service';
import { JobService } from '../src/modules/job/services/job.service';
import { SdgbJobDispatcher } from '../src/modules/sdgb-worker/services/sdgb-job.dispatcher';
import { SdgbNatsRpcService } from '../src/modules/sdgb-worker/services/sdgb-nats-rpc.service';
import { SdgbWorkerHealthMonitorService } from '../src/modules/sdgb-worker/services/sdgb-worker-health-monitor.service';
import { UsersService } from '../src/modules/users/services/users.service';
import {
  assertSafeTestDatabase,
  configureIsolatedE2ePgEnv,
} from './e2e-db-guard';

jest.setTimeout(60_000);

const BOT_CODE = '336560109012350';
const USER_FC = '634142510810999';
const REDIS_PREFIX = `upstream-circuit-e2e:${process.pid}:`;

describe('Dual-Upstream Circuit Breaker real PG + Redis E2E', () => {
  let pool: Pool;
  let db: ReturnType<typeof drizzle<typeof pgSchema>>;
  let app: INestApplication;
  let upstreamCircuit: UpstreamCircuitService;
  let preparation: DxnetCabinetPreparationService;
  let dailyFullUpdate: AutoUpdateDailyFullUpdateService;
  let sdgbHealthMonitor: SdgbWorkerHealthMonitorService;

  let sdgbAddRivalCalls = 0;
  let dxnetJobCreateCalls = 0;
  let cabinetJobCreateCalls = 0;
  let pingResponses: Record<
    'stable' | 'recoverable',
    { ok: boolean; circuitState: string }
  > = {
    stable: { ok: true, circuitState: 'closed' },
    recoverable: { ok: true, circuitState: 'closed' },
  };
  let mockTrackedJob: Record<string, unknown> | null = null;

  beforeAll(async () => {
    const pgCfg = configureIsolatedE2ePgEnv('maimai_upstream_circuit_e2e');
    pool = new Pool({ connectionString: pgCfg.connectionUrl });
    await assertSafeTestDatabase(pool, pgCfg.expectedDatabase);
    await runPgMigrations(pool);
    db = drizzle(pool, { schema: pgSchema });

    const pgServiceStub = {
      db,
      pool,
      withTransaction: async <T>(fn: (tx: unknown) => Promise<T>) =>
        db.transaction((tx) => fn(tx)),
    };

    const jobServiceDouble = {
      create: jest.fn((input: { friendCode: string }) => {
        dxnetJobCreateCalls++;
        return Promise.resolve({
          jobId: `dxnet-job-${dxnetJobCreateCalls}`,
          ...input,
        });
      }),
      getActiveByFriendCode: jest.fn(() => Promise.resolve(null)),
      countActiveUpdateScoreBySource: jest.fn(() => Promise.resolve(0)),
      findById: jest.fn(() => Promise.resolve(mockTrackedJob)),
      findLatestDailyFullUpdate: jest.fn(() => Promise.resolve(mockTrackedJob)),
    };

    const cabinetScoreSyncDouble = {
      withCreateLock: jest.fn(
        async (_fc: string, _kind: string, fn: () => Promise<unknown>) =>
          await fn(),
      ),
      create: jest.fn((ownerUserId: string, qrCode: string) => {
        cabinetJobCreateCalls++;
        return Promise.resolve({
          id: `cab-job-${cabinetJobCreateCalls}`,
          ownerUserId,
          qrCode,
          status: 'queued',
        });
      }),
    };

    const sdgbDispatcherDouble = {
      enqueueAddRival: jest.fn(() => {
        sdgbAddRivalCalls++;
        return Promise.resolve({ id: `sdgb-add-${sdgbAddRivalCalls}` });
      }),
      waitForTerminal: jest.fn(() =>
        Promise.resolve({
          status: 'completed',
          result: { returnCode1: 1, returnCode2: 1 },
        }),
      ),
    };

    const sdgbNatsRpcDouble = {
      isEnabled: () => true,
      ping: jest.fn((opts: { workerClass: 'stable' | 'recoverable' }) =>
        Promise.resolve({
          ok: pingResponses[opts.workerClass].ok,
          circuitState: pingResponses[opts.workerClass].circuitState,
          workerMeta: { workerId: `sdgb-${opts.workerClass}` },
        }),
      ),
    };

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              REDIS_URL: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
              REDIS_KEY_PREFIX: REDIS_PREFIX,
              UPSTREAM_CIRCUIT_DXNET_SOFT_WINDOW_ENABLED: 'false',
              UPSTREAM_CIRCUIT_HALF_OPEN_PROBE_GAP_MS: '50',
              UPSTREAM_CIRCUIT_RECOVERY_PHASE1_MS: '60000',
              UPSTREAM_CIRCUIT_RECOVERY_DURATION_MS: '180000',
              SDGB_HEALTH_MONITOR_DISABLED: 'true',
            }),
          ],
        }),
        RedisModule,
      ],
      controllers: [
        UpstreamStatusController,
        WorkerBotStatusController,
        MeDxnetJobsController,
        MeCabinetScoreJobsController,
      ],
      providers: [
        UpstreamCircuitService,
        { provide: PgService, useValue: pgServiceStub },
        BotStatusService,
        BotFriendSnapshotService,
        DxnetCabinetPreparationService,
        AutoUpdateSchedulerTimingService,
        AutoUpdateDailyFullUpdateService,
        SdgbWorkerHealthMonitorService,
        {
          provide: UsersService,
          useValue: {
            patchProfilesFromFriendList: jest.fn(() => Promise.resolve()),
          },
        },
        {
          provide: JobFriendshipService,
          useValue: {
            getFriendshipStatus: jest.fn(() =>
              Promise.resolve({ isFriend: true }),
            ),
            getTargetCabinetUserId: jest.fn(() => Promise.resolve(12345678)),
          },
        },
        { provide: JobService, useValue: jobServiceDouble },
        { provide: CabinetScoreSyncService, useValue: cabinetScoreSyncDouble },
        { provide: SdgbJobDispatcher, useValue: sdgbDispatcherDouble },
        { provide: SdgbNatsRpcService, useValue: sdgbNatsRpcDouble },
        {
          provide: RedisLeaseService,
          useValue: {
            run: async <T>(
              _opts: unknown,
              fn: (ctx: { signal: AbortSignal }) => Promise<T>,
            ) => ({
              acquired: true,
              value: await fn({ signal: new AbortController().signal }),
            }),
          },
        },
      ],
    })
      .overrideGuard(SharedSecretGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(AuthGuard)
      .useValue({
        canActivate: (ctx: {
          switchToHttp: () => { getRequest: () => Record<string, unknown> };
        }) => {
          ctx.switchToHttp().getRequest().user = {
            sub: 'user-e2e-1',
            friendCode: USER_FC,
          };
          return true;
        },
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    await app.init();

    upstreamCircuit = moduleRef.get(UpstreamCircuitService);
    preparation = moduleRef.get(DxnetCabinetPreparationService);
    dailyFullUpdate = moduleRef.get(AutoUpdateDailyFullUpdateService);
    sdgbHealthMonitor = moduleRef.get(SdgbWorkerHealthMonitorService);
  });

  beforeEach(async () => {
    sdgbAddRivalCalls = 0;
    dxnetJobCreateCalls = 0;
    cabinetJobCreateCalls = 0;
    mockTrackedJob = null;
    pingResponses = {
      stable: { ok: true, circuitState: 'closed' },
      recoverable: { ok: true, circuitState: 'closed' },
    };
    await upstreamCircuit.resetChannelForTests('dxnet');
    await upstreamCircuit.resetChannelForTests('sdgb');
    await db.delete(autoUpdateTasks);
    await db.delete(autoUpdateProbeStates);
    await db.delete(jobs);
    await db.delete(botStatuses);
    await db.delete(users);
  });

  afterAll(async () => {
    if (upstreamCircuit) {
      await upstreamCircuit.resetChannelForTests('dxnet');
      await upstreamCircuit.resetChannelForTests('sdgb');
    }
    const redis = app?.get(RedisService, { strict: false });
    if (redis) {
      await redis.onModuleDestroy().catch(() => {});
    }
    await app?.close();
    await pool?.end();
  });

  it('1. End-to-end DXNet maintenance trip -> HTTP 503 fail-fast -> SDGB isolated -> 2-probe recovery & ramp-up', async () => {
    const httpServer = app.getHttpServer() as App;

    // Healthy baseline
    const baseRes = await request(httpServer)
      .get('/api/v1/system/upstream-status')
      .expect(200);
    const baseBody = baseRes.body as UpstreamStatusResponse;
    expect(baseBody.dxnet.state).toBe('closed');
    expect(baseBody.sdgb.state).toBe('closed');

    // Worker reports DXNet HTTP 503 maintenance via heartbeat
    await request(httpServer)
      .post('/api/v1/workers/bots/status')
      .send({
        bots: [
          {
            friendCode: BOT_CODE,
            available: true,
            friendCount: 45,
            upstreamHealth: {
              state: 'maintenance',
              reason: 'dxnet_http_503_maintenance',
              observedAt: new Date().toISOString(),
            },
          },
        ],
      })
      .expect(201);

    // Public status reflects dxnet=open, sdgb=closed
    const maintRes = await request(httpServer)
      .get('/api/v1/system/upstream-status')
      .expect(200);
    const maintBody = maintRes.body as UpstreamStatusResponse;
    expect(maintBody.dxnet.state).toBe('open');
    expect(maintBody.dxnet.maintenance).toBe(true);
    expect(maintBody.dxnet.allowInteractive).toBe(false);
    expect(maintBody.sdgb.state).toBe('closed');
    expect(maintBody.sdgb.allowInteractive).toBe(true);

    // Interactive DXNet write fail-fasts with HTTP 503 UPSTREAM_MAINTENANCE
    const blockedDxnet = await request(httpServer)
      .post('/api/v1/me/dxnet-jobs')
      .send({ jobType: 'update_score' })
      .expect(503);
    const blockedDxnetBody = blockedDxnet.body as {
      code: string;
      channel: string;
    };
    expect(blockedDxnetBody.code).toBe('UPSTREAM_MAINTENANCE');
    expect(blockedDxnetBody.channel).toBe('dxnet');
    expect(dxnetJobCreateCalls).toBe(0);

    // Read-only DXNet endpoint still succeeds (HTTP 200)
    await request(httpServer).get('/api/v1/me/dxnet-jobs/active').expect(200);

    // SDGB interactive endpoint stays 100% available (channel isolation!)
    await request(httpServer)
      .post('/api/v1/me/cabinet-score-jobs')
      .send({ qrCode: 'SGWCMAID2701020900001234567890' })
      .expect(202);
    expect(cabinetJobCreateCalls).toBe(1);

    // First healthy worker probe -> HALF_OPEN (anti-flap: still blocks DXNet writes)
    await request(httpServer)
      .post('/api/v1/workers/bots/status')
      .send({
        bots: [
          {
            friendCode: BOT_CODE,
            available: true,
            upstreamHealth: {
              state: 'ok',
              observedAt: new Date().toISOString(),
            },
          },
        ],
      })
      .expect(201);

    const halfOpenRes = await request(httpServer)
      .get('/api/v1/system/upstream-status')
      .expect(200);
    expect((halfOpenRes.body as UpstreamStatusResponse).dxnet.state).toBe(
      'half_open',
    );
    await request(httpServer)
      .post('/api/v1/me/dxnet-jobs')
      .send({ jobType: 'update_score' })
      .expect(503);

    // Wait past minHalfOpenProbeGapMs (50ms) and send second healthy probe -> RECOVERING
    await new Promise((r) => setTimeout(r, 80));
    await request(httpServer)
      .post('/api/v1/workers/bots/status')
      .send({
        bots: [
          {
            friendCode: BOT_CODE,
            available: true,
            upstreamHealth: {
              state: 'ok',
              observedAt: new Date().toISOString(),
            },
          },
        ],
      })
      .expect(201);

    const recRes = await request(httpServer)
      .get('/api/v1/system/upstream-status')
      .expect(200);
    const recBody = recRes.body as UpstreamStatusResponse;
    expect(recBody.dxnet.state).toBe('recovering');
    expect(recBody.dxnet.allowInteractive).toBe(true);
    expect(recBody.dxnet.backgroundScale).toBe(0.25);
    expect(recBody.dxnet.heavyScale).toBe(0);

    // Interactive DXNet write immediately succeeds on RECOVERING!
    await request(httpServer)
      .post('/api/v1/me/dxnet-jobs')
      .send({ jobType: 'update_score' })
      .expect(201);
    expect(dxnetJobCreateCalls).toBe(1);
  });

  it('2. Short-circuits DxnetCabinetPreparationService and defers AutoUpdateDailyFullUpdate without friend-limit cooldown', async () => {
    const now = new Date();
    const jobId = randomUUID();
    const taskId = newEntityId();

    await db.insert(botStatuses).values({
      friendCode: BOT_CODE,
      available: true,
      lastReportedAt: now,
      friendCount: 55,
      cabinetUserId: 999999,
    });
    await db.insert(jobs).values({
      id: jobId,
      friendCode: USER_FC,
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
    await db.insert(autoUpdateProbeStates).values({
      friendCode: USER_FC,
      cabinetUserId: 12345678,
      enabled: true,
      tier: 'warm',
      dxnetFriendBlockedUntil: null,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(autoUpdateTasks).values({
      id: taskId,
      type: 'daily_full_update',
      friendCode: USER_FC,
      cabinetUserId: 12345678,
      status: 'processing',
      attempts: 1,
      metrics: { jobId },
      createdAt: now,
      updatedAt: now,
    });
    const queuedTaskId = newEntityId();
    await db.insert(autoUpdateTasks).values({
      id: queuedTaskId,
      type: 'daily_full_update',
      friendCode: '111111111111111',
      cabinetUserId: 87654321,
      status: 'queued',
      attempts: 0,
      runAt: new Date(now.getTime() - 1000),
      metrics: {},
      createdAt: now,
      updatedAt: now,
    });

    // Open DXNet circuit
    await upstreamCircuit.recordDxnetMaintenance('e2e', 'dxnet_http_503');

    // Prepare MUST short-circuit without touching SDGB addRival
    const prepResult = await preparation.prepare(jobId, {
      execution: {
        deliveryEpoch: 1,
        attemptsStarted: 1,
        workerId: 'worker-e2e',
      },
    });
    expect(prepResult.status).toBe('failed');
    expect(sdgbAddRivalCalls).toBe(0);

    const [failedJob] = await db
      .select()
      .from(jobs)
      .where(eq(jobs.id, jobId))
      .limit(1);
    expect(failedJob.status).toBe('failed');
    expect(failedJob.errorCode).toBe('upstream_maintenance');

    // Reconcile in-flight daily_full_update task while DXNet is OPEN
    mockTrackedJob = {
      id: jobId,
      friendCode: USER_FC,
      jobType: 'update_score',
      status: 'failed',
      stage: 'update_score',
      errorCode: 'upstream_maintenance',
      error: failedJob.error,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };

    const drainSummary = await dailyFullUpdate.runDrainOnce(now);
    expect(drainSummary).not.toBeNull();
    expect(drainSummary!.reconciled).toBe(1);
    // Queued task MUST NOT be dispatched while DXNet is OPEN
    expect(drainSummary!.dispatched).toBe(0);
    expect(drainSummary!.dispatchLimit).toBe(0);

    // In-flight task MUST be requeued with deferred runAt, attempt refunded (1 -> 0), and NO 3-day friend block!
    const [deferredTask] = await db
      .select()
      .from(autoUpdateTasks)
      .where(eq(autoUpdateTasks.id, taskId))
      .limit(1);
    expect(deferredTask.status).toBe('queued');
    expect(deferredTask.attempts).toBe(0);
    expect(deferredTask.runAt).not.toBeNull();
    expect(deferredTask.runAt!.getTime()).toBeGreaterThan(
      now.getTime() + 9 * 60_000,
    );

    const [probeState] = await db
      .select()
      .from(autoUpdateProbeStates)
      .where(eq(autoUpdateProbeStates.friendCode, USER_FC))
      .limit(1);
    expect(probeState.dxnetFriendBlockedUntil).toBeNull();
  });

  it('3. SDGB multi-worker consensus isolates single-node failure and trips on dual-node outage', async () => {
    const httpServer = app.getHttpServer() as App;

    // Single-node outage: recoverable (101) open, stable (Azure) healthy -> global SDGB stays CLOSED
    pingResponses = {
      stable: { ok: true, circuitState: 'closed' },
      recoverable: { ok: false, circuitState: 'open' },
    };
    await sdgbHealthMonitor.pollAll();

    const singleNodeRes = await request(httpServer)
      .get('/api/v1/system/upstream-status')
      .expect(200);
    expect((singleNodeRes.body as UpstreamStatusResponse).sdgb.state).toBe(
      'closed',
    );
    await request(httpServer)
      .post('/api/v1/me/cabinet-score-jobs')
      .send({ qrCode: 'SGWCMAID2701020900001234567891' })
      .expect(202);
    expect(cabinetJobCreateCalls).toBe(1);

    // Dual-node outage: stable ALSO opens -> global SDGB trips OPEN!
    pingResponses = {
      stable: { ok: false, circuitState: 'open' },
      recoverable: { ok: false, circuitState: 'open' },
    };
    await sdgbHealthMonitor.pollAll();

    const dualNodeRes = await request(httpServer)
      .get('/api/v1/system/upstream-status')
      .expect(200);
    const dualNodeBody = dualNodeRes.body as UpstreamStatusResponse;
    expect(dualNodeBody.sdgb.state).toBe('open');
    expect(dualNodeBody.sdgb.allowInteractive).toBe(false);

    // SDGB interactive write now fail-fasts with HTTP 503 UPSTREAM_MAINTENANCE
    const blockedSdgb = await request(httpServer)
      .post('/api/v1/me/cabinet-score-jobs')
      .send({ qrCode: 'SGWCMAID2701020900001234567892' })
      .expect(503);
    const blockedSdgbBody = blockedSdgb.body as {
      code: string;
      channel: string;
    };
    expect(blockedSdgbBody.code).toBe('UPSTREAM_MAINTENANCE');
    expect(blockedSdgbBody.channel).toBe('sdgb');
    expect(cabinetJobCreateCalls).toBe(1);

    // First recovery poll (both workers healthy in same tick) -> HALF_OPEN (must not skip!)
    pingResponses = {
      stable: { ok: true, circuitState: 'closed' },
      recoverable: { ok: true, circuitState: 'closed' },
    };
    await sdgbHealthMonitor.pollAll();
    const halfOpenSdgb = await request(httpServer)
      .get('/api/v1/system/upstream-status')
      .expect(200);
    expect((halfOpenSdgb.body as UpstreamStatusResponse).sdgb.state).toBe(
      'half_open',
    );

    // Second distinct recovery poll -> RECOVERING -> interactive writes immediately allowed!
    await new Promise((r) => setTimeout(r, 80));
    await sdgbHealthMonitor.pollAll();
    const recSdgb = await request(httpServer)
      .get('/api/v1/system/upstream-status')
      .expect(200);
    const recSdgbBody = recSdgb.body as UpstreamStatusResponse;
    expect(recSdgbBody.sdgb.state).toBe('recovering');
    expect(recSdgbBody.sdgb.allowInteractive).toBe(true);

    await request(httpServer)
      .post('/api/v1/me/cabinet-score-jobs')
      .send({ qrCode: 'SGWCMAID2701020900001234567893' })
      .expect(202);
    expect(cabinetJobCreateCalls).toBe(2);
  });

  it('4. Partial-scrape friendCount heartbeat updates bot_statuses.friend_count without wiping friends snapshot', async () => {
    const httpServer = app.getHttpServer() as App;
    const t1 = new Date('2027-01-02T01:00:00.000Z').toISOString();
    const t2 = new Date('2027-01-02T01:05:00.000Z').toISOString();

    // Full snapshot with 2 friends
    await request(httpServer)
      .post('/api/v1/workers/bots/status')
      .send({
        bots: [
          {
            friendCode: BOT_CODE,
            available: true,
            friendCount: 2,
            friendsUpdatedAt: t1,
            friends: [
              { friendCode: '100000000000001', userName: 'Alice' },
              { friendCode: '100000000000002', userName: 'Bob' },
            ],
          },
        ],
      })
      .expect(201);

    // Partial scrape: worker reports observed friendCount=82 WITHOUT friends array
    await request(httpServer)
      .post('/api/v1/workers/bots/status')
      .send({
        bots: [
          {
            friendCode: BOT_CODE,
            available: true,
            friendCount: 82,
            friendsUpdatedAt: t2,
          },
        ],
      })
      .expect(201);

    const [row] = await db
      .select()
      .from(botStatuses)
      .where(eq(botStatuses.friendCode, BOT_CODE))
      .limit(1);
    expect(row.friendCount).toBe(82);
    expect(Array.isArray(row.friends)).toBe(true);
    expect(row.friends).toHaveLength(2);
  });
});
