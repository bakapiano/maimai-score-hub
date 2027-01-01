/* eslint-disable max-lines, max-lines-per-function */
/**
 * Real PostgreSQL integration & concurrency E2E test for the Bot Friendship
 * Lease Pool (`0015_bot_friendships.sql` + `BotFriendshipPoolService` +
 * `DxnetCabinetPreparationService` + `JobService`).
 *
 * Verifies:
 *  1. Forward-only PG migration `0015_bot_friendships.sql` + CHECK constraints.
 *  2. `syncSnapshot` SQL (`CASE WHEN`, `GREATEST`, `COALESCE`, eviction fence
 *     preservation, stale `evicting` >2m recovery, missing -> `absent`).
 *  3. Real concurrent mutual exclusion (`FOR UPDATE SKIP LOCKED`) between
 *     `tryAcquireActiveBot` and `claimEvictions` across 20 parallel races.
 *  4. Two-phase eviction (`claimEvictions` -> `completeEviction(true/false)`),
 *     soft-limit LRU reclaiming `cabinet_temp` before `manual`, expired lease
 *     cleanup, and `protectedRivalNames` protection.
 *  5. End-to-end `JobService` + `DxnetCabinetPreparationService` (`force: true`
 *     self-heal, warm 4m `cabinet_temp` reuse, `evicting` bypass).
 */
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import request from 'supertest';
import type { App } from 'supertest/types';

import { WorkerBotStatusController } from '../src/api/workers/worker-bots.controller';
import { WorkerDxnetJobsController } from '../src/api/workers/worker-dxnet-jobs.controller';
import { SharedSecretGuard } from '../src/common/guards/shared-secret.guard';
import { newEntityId } from '../src/common/pg/ids';
import { runPgMigrations } from '../src/common/pg/pg-migrator';
import {
  botFriendshipLeases,
  botFriendships,
  botStatuses,
  jobs,
  pgSchema,
  users,
} from '../src/common/pg/schema';
import { QrLoginService } from '../src/modules/auth/services/qr-login.service';
import { BotFriendSnapshotService } from '../src/modules/bots/services/bot-friend-snapshot.service';
import {
  BotFriendshipPoolService,
  CABINET_TEMP_IDLE_TTL_MS,
  EVICTING_STALE_MS,
  MANUAL_IDLE_TTL_MS,
} from '../src/modules/bots/services/bot-friendship-pool.service';
import { BotStatusService } from '../src/modules/bots/services/bot-status.service';
import { DxnetCabinetPreparationService } from '../src/modules/job/services/dxnet-cabinet-preparation.service';
import { JobService } from '../src/modules/job/services/job.service';
import { UsersService } from '../src/modules/users/services/users.service';
import {
  assertSafeTestDatabase,
  configureIsolatedE2ePgEnv,
} from './e2e-db-guard';

jest.setTimeout(60_000);

const BOT_A = '336560109012350';
const BOT_B = '634142510810999';

describe('BotFriendshipPoolService real PostgreSQL concurrency & lifecycle E2E', () => {
  let pool: Pool;
  let db: ReturnType<typeof drizzle<typeof pgSchema>>;
  let friendshipPool: BotFriendshipPoolService;

  beforeAll(async () => {
    const cfg = configureIsolatedE2ePgEnv('maimai_friendship_pool_e2e');
    pool = new Pool({ connectionString: cfg.connectionUrl, max: 10 });
    await assertSafeTestDatabase(pool, cfg.expectedDatabase);
    await runPgMigrations(pool);
    db = drizzle(pool, { schema: pgSchema });
    friendshipPool = new BotFriendshipPoolService({ db } as never);
  });

  afterAll(async () => {
    await pool?.end();
  });

  beforeEach(async () => {
    await pool.query(
      'TRUNCATE bot_friendship_leases, bot_friendships, jobs, bot_statuses, users CASCADE',
    );
  });

  async function seedUser(input: {
    friendCode: string;
    cabinetUserId: number | null;
    lastActiveAt?: Date | null;
  }) {
    await db.insert(users).values({
      id: newEntityId(),
      friendCode: input.friendCode,
      cabinetUserId: input.cabinetUserId,
      lastActiveAt: input.lastActiveAt ?? new Date(),
    });
  }

  async function getRow(botFriendCode: string, userFriendCode: string) {
    const [row] = await db
      .select()
      .from(botFriendships)
      .where(
        and(
          eq(botFriendships.botFriendCode, botFriendCode),
          eq(botFriendships.userFriendCode, userFriendCode),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  it('1. enforces 0015_bot_friendships CHECK constraints on kind and state', async () => {
    await expect(
      pool.query(
        `INSERT INTO bot_friendships (bot_friend_code, user_friend_code, kind, state)
         VALUES ($1, $2, 'invalid_kind', 'active')`,
        [BOT_A, '100000000000001'],
      ),
    ).rejects.toThrow(/bot_friendships_kind_check/);

    await expect(
      pool.query(
        `INSERT INTO bot_friendships (bot_friend_code, user_friend_code, kind, state)
         VALUES ($1, $2, 'cabinet_temp', 'bogus_state')`,
        [BOT_A, '100000000000001'],
      ),
    ).rejects.toThrow(/bot_friendships_state_check/);
  });

  it('2. syncSnapshot classifies kind, preserves active evicting fences, heals stale evicting >2m, and marks missing absent', async () => {
    const t0 = new Date('2027-01-01T00:00:00.000Z');
    await seedUser({ friendCode: '200000000000001', cabinetUserId: 9001 });
    await seedUser({ friendCode: '200000000000002', cabinetUserId: null });

    await friendshipPool.syncSnapshot(
      BOT_A,
      [{ friendCode: '200000000000001' }, { friendCode: '200000000000002' }],
      t0,
    );

    const cab = await getRow(BOT_A, '200000000000001');
    const man = await getRow(BOT_A, '200000000000002');
    expect(cab?.kind).toBe('cabinet_temp');
    expect(cab?.state).toBe('active');
    expect(cab?.cooldownUntil?.getTime()).toBe(
      t0.getTime() + CABINET_TEMP_IDLE_TTL_MS,
    );
    expect(man?.kind).toBe('manual');
    expect(man?.state).toBe('active');
    expect(man?.cooldownUntil?.getTime()).toBe(
      t0.getTime() + MANUAL_IDLE_TTL_MS,
    );

    // Fence cab as evicting at t1 = t0 + 5m
    const t1 = new Date(t0.getTime() + 5 * 60_000);
    const claimed = await friendshipPool.claimEvictions({
      botFriendCode: BOT_A,
      observedFriends: [
        { friendCode: '200000000000001', userName: 'Cab' },
        { friendCode: '200000000000002', userName: 'Man' },
      ],
      activeJobFriendCodes: [],
      protectedRivalNames: [],
      now: t1,
    });
    expect(claimed.evictFriendCodes).toEqual(['200000000000001']);
    expect((await getRow(BOT_A, '200000000000001'))?.state).toBe('evicting');

    // Snapshot 10s later still containing cab must NOT clobber the evicting fence!
    await friendshipPool.syncSnapshot(
      BOT_A,
      [{ friendCode: '200000000000001' }, { friendCode: '200000000000002' }],
      new Date(t1.getTime() + 10_000),
    );
    expect((await getRow(BOT_A, '200000000000001'))?.state).toBe('evicting');

    // Snapshot >2m later still containing cab (worker crashed mid-remove) heals back to active!
    await friendshipPool.syncSnapshot(
      BOT_A,
      [{ friendCode: '200000000000001' }, { friendCode: '200000000000002' }],
      new Date(t1.getTime() + EVICTING_STALE_MS + 10_000),
    );
    expect((await getRow(BOT_A, '200000000000001'))?.state).toBe('active');

    // Snapshot missing cab transitions it cleanly to absent!
    await friendshipPool.syncSnapshot(
      BOT_A,
      [{ friendCode: '200000000000002' }],
      new Date(t1.getTime() + EVICTING_STALE_MS + 20_000),
    );
    expect((await getRow(BOT_A, '200000000000001'))?.state).toBe('absent');
    expect((await getRow(BOT_A, '200000000000002'))?.state).toBe('active');
  });

  it('3. strictly serializes concurrent tryAcquireActiveBot vs claimEvictions on real PG (20 parallel races, zero collisions)', async () => {
    const fc = '300000000000001';
    await seedUser({ friendCode: fc, cabinetUserId: 3001 });

    let borrowWins = 0;
    let evictWins = 0;

    for (let round = 0; round < 20; round++) {
      const baseMs = Date.now() - 10 * 60_000;
      const expired = new Date(baseMs);
      await db.delete(botFriendshipLeases);
      await db
        .insert(botFriendships)
        .values({
          botFriendCode: BOT_A,
          userFriendCode: fc,
          kind: 'cabinet_temp',
          state: 'active',
          cooldownUntil: expired,
          lastUsedAt: expired,
          lastConfirmedAt: expired,
          evictingSince: null,
        })
        .onConflictDoUpdate({
          target: [botFriendships.botFriendCode, botFriendships.userFriendCode],
          set: {
            state: 'active',
            cooldownUntil: expired,
            evictingSince: null,
          },
        });

      const jobId = `race-job-${round}`;
      const [borrowed, evicted] = await Promise.all([
        friendshipPool.tryAcquireActiveBot({
          jobId,
          userFriendCode: fc,
          candidateBotFriendCodes: [BOT_A],
        }),
        friendshipPool.claimEvictions({
          botFriendCode: BOT_A,
          observedFriends: [{ friendCode: fc, userName: 'Racer' }],
          activeJobFriendCodes: [],
          protectedRivalNames: [],
        }),
      ]);

      const didBorrow = borrowed !== null;
      const didEvict = evicted.evictFriendCodes.includes(fc);

      // Core mutual-exclusion invariant: NEVER both borrowed AND evicted!
      expect(didBorrow && didEvict).toBe(false);
      // At least one of the two MUST succeed!
      expect(didBorrow || didEvict).toBe(true);

      const row = await getRow(BOT_A, fc);
      if (didBorrow) {
        borrowWins++;
        expect(row?.state).toBe('active');
        const leases = await db
          .select()
          .from(botFriendshipLeases)
          .where(eq(botFriendshipLeases.jobId, jobId));
        expect(leases).toHaveLength(1);
      } else {
        evictWins++;
        expect(row?.state).toBe('evicting');
        const leases = await db
          .select()
          .from(botFriendshipLeases)
          .where(eq(botFriendshipLeases.jobId, jobId));
        expect(leases).toHaveLength(0);
      }
    }

    expect(borrowWins + evictWins).toBe(20);
  });

  it('4. enforces soft-limit LRU (cabinet_temp before manual), two-phase rollback, expired lease pruning, and QR name protection', async () => {
    const now = new Date('2027-01-01T01:00:00.000Z');
    const observed: Array<{ friendCode: string; userName: string }> = [];

    // 30 recent manual friends (older lastUsedAt than cabinet_temp)
    for (let i = 0; i < 30; i++) {
      const fc = `4100000000000${String(i).padStart(2, '0')}`;
      const used = new Date(now.getTime() - (30 - i) * 3600_000);
      await seedUser({
        friendCode: fc,
        cabinetUserId: null,
        lastActiveAt: used,
      });
      await db.insert(botFriendships).values({
        botFriendCode: BOT_A,
        userFriendCode: fc,
        kind: 'manual',
        state: 'active',
        cooldownUntil: new Date(now.getTime() + MANUAL_IDLE_TTL_MS),
        lastUsedAt: used,
        lastConfirmedAt: now,
      });
      observed.push({ friendCode: fc, userName: `Man${i}` });
    }

    // 8 warm cabinet_temp friends (within 4m cooldown) -> total 38 > softLimit 35
    for (let i = 0; i < 8; i++) {
      const fc = `4200000000000${String(i).padStart(2, '0')}`;
      const used = new Date(now.getTime() - (8 - i) * 10_000);
      await seedUser({
        friendCode: fc,
        cabinetUserId: 4200 + i,
        lastActiveAt: now,
      });
      await db.insert(botFriendships).values({
        botFriendCode: BOT_A,
        userFriendCode: fc,
        kind: 'cabinet_temp',
        state: 'active',
        cooldownUntil: new Date(now.getTime() + CABINET_TEMP_IDLE_TTL_MS),
        lastUsedAt: used,
        lastConfirmedAt: now,
      });
      observed.push({ friendCode: fc, userName: `Cab${i}` });
    }

    // Add an expired lease on Cab0 (must be auto-pruned) and a valid lease on Cab1 (must protect Cab1!)
    await db.insert(botFriendshipLeases).values([
      {
        jobId: 'expired-lease',
        botFriendCode: BOT_A,
        userFriendCode: '420000000000000',
        leasedAt: new Date(now.getTime() - 20 * 60_000),
        expiresAt: new Date(now.getTime() - 1_000),
      },
      {
        jobId: 'live-lease',
        botFriendCode: BOT_A,
        userFriendCode: '420000000000001',
        leasedAt: now,
        expiresAt: new Date(now.getTime() + 5 * 60_000),
      },
    ]);

    // Also protect Cab2 via active QR login rivalName!
    const claimed = await friendshipPool.claimEvictions({
      botFriendCode: BOT_A,
      observedFriends: observed,
      activeJobFriendCodes: [],
      protectedRivalNames: ['Cab2'],
      softLimit: 35,
      now,
    });

    // Overflow = 38 - 35 = 3; Cab1 (leased) & Cab2 (QR protected) skipped -> Cab0, Cab3, Cab4 evicted!
    expect(claimed.evictFriendCodes).toEqual([
      '420000000000000',
      '420000000000003',
      '420000000000004',
    ]);

    // Complete Cab0 succeeded -> absent; Cab3 failed -> rolls back to active
    await friendshipPool.completeEviction({
      botFriendCode: BOT_A,
      userFriendCode: '420000000000000',
      succeeded: true,
      now,
    });
    await friendshipPool.completeEviction({
      botFriendCode: BOT_A,
      userFriendCode: '420000000000003',
      succeeded: false,
      now,
    });
    expect((await getRow(BOT_A, '420000000000000'))?.state).toBe('absent');
    expect((await getRow(BOT_A, '420000000000003'))?.state).toBe('active');
    expect((await getRow(BOT_A, '420000000000004'))?.state).toBe('evicting');
  });

  it('5. end-to-end JobService + DxnetCabinetPreparationService: warm reuse, evicting bypass, and force=true self-heal on real PG', async () => {
    const fcBound = '500000000000001';
    const fcUnbound = '500000000000002';
    await seedUser({ friendCode: fcBound, cabinetUserId: 50001 });
    await seedUser({ friendCode: fcUnbound, cabinetUserId: null });
    await db.insert(botStatuses).values({
      friendCode: BOT_A,
      available: true,
      cabinetUserId: 12465070,
      friendCount: 20,
      friends: [],
      friendsSnapshotUpdatedAt: new Date(),
      lastReportedAt: new Date(),
    });

    const jobService = new JobService(
      { db } as never,
      {} as never,
      {} as never,
      {} as never,
      { enqueueWorkerJob: jest.fn().mockResolvedValue(undefined) } as never,
      {
        resolveFreshSnapshotBot: jest.fn().mockResolvedValue(null),
        resolveCompletedFriendshipProof: jest.fn().mockResolvedValue(null),
        getTargetCabinetUserId: jest.fn((fc: string) =>
          Promise.resolve(fc === fcBound ? 50001 : null),
        ),
      } as never,
      { recordJobTimelineEvent: jest.fn() } as never,
      {
        getHealthyBots: jest.fn().mockResolvedValue([
          {
            friendCode: BOT_A,
            available: true,
            cabinetUserId: 12465070,
            friendCount: 20,
            friendsUpdatedAt: new Date().toISOString(),
          },
          {
            friendCode: BOT_B,
            available: true,
            cabinetUserId: 12465071,
            friendCount: 25,
            friendsUpdatedAt: new Date().toISOString(),
          },
        ]),
      } as never,
      {
        get: jest.fn().mockResolvedValue({
          epoch: 1,
          botAllowlist: null,
          enabledClaimFlows: ['qr_identity', 'manual_update'],
          claimCanaryByFlow: {},
        }),
        isClaimFlowEnabled: jest.fn().mockReturnValue(true),
      } as never,
      { run: jest.fn() } as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      friendshipPool,
    );

    // A) Mark fcBound active in pool (simulating a just-completed sync within 4m cooldown)
    await friendshipPool.markActive({
      botFriendCode: BOT_A,
      userFriendCode: fcBound,
      kind: 'cabinet_temp',
    });

    // B) New update_score borrows warm active pooled connection directly (pinned + not_required, 0 addRival!)
    const warmJob = await jobService.create({
      friendCode: fcBound,
      jobType: 'update_score',
      source: 'user_sync',
      cancelActiveJobs: false,
    });
    expect(warmJob.job.botUserFriendCode).toBe(BOT_A);
    expect(warmJob.job.cabinetFriendshipStatus).toBe('not_required');

    // Lease row exists in real PG!
    const [warmLease] = await db
      .select()
      .from(botFriendshipLeases)
      .where(eq(botFriendshipLeases.jobId, warmJob.jobId));
    expect(warmLease?.botFriendCode).toBe(BOT_A);

    // C) Simulate bad-connection self-heal (force: true) on warmJob!
    await db
      .update(jobs)
      .set({
        status: 'processing',
        execution: {
          deliveryEpoch: 1,
          attemptsStarted: 1,
          workerId: 'w-e2e',
          startedAt: new Date().toISOString(),
        },
      })
      .where(eq(jobs.id, warmJob.jobId));

    const sdgb = {
      enqueueAddRival: jest.fn().mockResolvedValue({ id: 'sdgb-heal-1' }),
      waitForTerminal: jest.fn().mockResolvedValue({
        id: 'sdgb-heal-1',
        status: 'completed',
        result: { returnCode1: 2, returnCode2: 1 },
        error: null,
      }),
    };
    const prep = new DxnetCabinetPreparationService(
      { db } as never,
      {
        getTargetCabinetUserId: jest.fn((fc: string) =>
          Promise.resolve(fc === fcBound ? 50001 : null),
        ),
      } as never,
      {
        getByFriendCode: jest.fn().mockResolvedValue({
          cabinetUserId: 12465070,
          friendCount: 20,
        }),
      } as never,
      sdgb as never,
      friendshipPool,
    );

    const healRes = await prep.prepare(warmJob.jobId, {
      execution: { deliveryEpoch: 1, attemptsStarted: 1, workerId: 'w-e2e' },
      force: true,
    });
    expect(healRes).toEqual({ status: 'ready' });
    expect(sdgb.enqueueAddRival).toHaveBeenCalledTimes(1);

    // D) Release lease and fence fcBound to `evicting` -> next job MUST NOT borrow BOT_A!
    await friendshipPool.releaseLease(warmJob.jobId, { markConfirmed: true });
    await db
      .update(botFriendships)
      .set({ state: 'evicting', evictingSince: new Date() })
      .where(
        and(
          eq(botFriendships.botFriendCode, BOT_A),
          eq(botFriendships.userFriendCode, fcBound),
        ),
      );

    const afterEvictingJob = await jobService.create({
      friendCode: fcBound,
      jobType: 'update_score',
      source: 'user_sync',
      cancelActiveJobs: false,
    });
    expect(afterEvictingJob.job.botUserFriendCode).toBeNull();
    expect(afterEvictingJob.job.cabinetFriendshipStatus).toBe('pending');

    // E) Verify unbound user force=true returns not_required without calling addRival
    const unboundJobId = randomUUID();
    await db.insert(jobs).values({
      id: unboundJobId,
      friendCode: fcUnbound,
      jobType: 'update_score',
      priority: 2,
      routing: {
        version: 2,
        deliveryEpoch: 1,
        source: 'user_sync',
        lane: 'user_sync',
        assignmentMode: 'pinned',
        deliveryMode: 'pinned',
      },
      execution: {
        deliveryEpoch: 1,
        attemptsStarted: 1,
        workerId: 'w-e2e',
        startedAt: new Date().toISOString(),
      },
      cabinetFriendship: {
        status: 'not_required',
        botFriendCode: BOT_A,
        deliveryEpoch: null,
        attemptsStarted: null,
        sdgbJobId: null,
        lastError: null,
      },
      botUserFriendCode: BOT_A,
      status: 'processing',
      stage: 'update_score',
    });
    const unboundHeal = await prep.prepare(unboundJobId, {
      execution: { deliveryEpoch: 1, attemptsStarted: 1, workerId: 'w-e2e' },
      force: true,
    });
    expect(unboundHeal).toEqual({ status: 'not_required' });
    expect(sdgb.enqueueAddRival).toHaveBeenCalledTimes(1);
  });

  it('6. HTTP worker endpoints + ZodValidationPipe: status sync, claim-evictions (incl. unknown users), complete-eviction, and force=true prepare', async () => {
    const fcUnknown = '600000000000099';
    const fcBound = '600000000000001';
    await seedUser({ friendCode: fcBound, cabinetUserId: 60001 });
    await db.insert(botStatuses).values({
      friendCode: BOT_A,
      available: true,
      cabinetUserId: 12465070,
      friendCount: 2,
      friends: [],
      friendsSnapshotUpdatedAt: new Date(),
      lastReportedAt: new Date(),
    });

    const jobId = randomUUID();
    await db.insert(jobs).values({
      id: jobId,
      friendCode: fcBound,
      jobType: 'update_score',
      priority: 2,
      routing: {
        version: 2,
        deliveryEpoch: 1,
        source: 'user_sync',
        lane: 'user_sync',
        assignmentMode: 'pinned',
        deliveryMode: 'pinned',
      },
      execution: {
        deliveryEpoch: 1,
        attemptsStarted: 1,
        workerId: 'w-http',
        startedAt: new Date().toISOString(),
      },
      cabinetFriendship: {
        status: 'not_required',
        botFriendCode: BOT_A,
        deliveryEpoch: null,
        attemptsStarted: null,
        sdgbJobId: null,
        lastError: null,
      },
      botUserFriendCode: BOT_A,
      status: 'processing',
      stage: 'update_score',
    });

    const snapshotService = new BotFriendSnapshotService({ db } as never);
    const sdgb = {
      enqueueAddRival: jest.fn().mockResolvedValue({ id: 'sdgb-http-heal' }),
      waitForTerminal: jest.fn().mockResolvedValue({
        id: 'sdgb-http-heal',
        status: 'completed',
        result: { returnCode1: 1, returnCode2: 1 },
        error: null,
      }),
    };
    const prepService = new DxnetCabinetPreparationService(
      { db } as never,
      { getTargetCabinetUserId: jest.fn().mockResolvedValue(60001) } as never,
      {
        getByFriendCode: jest.fn().mockResolvedValue({
          cabinetUserId: 12465070,
          friendCount: 2,
        }),
      } as never,
      sdgb as never,
      friendshipPool,
    );

    const mod = await Test.createTestingModule({
      controllers: [WorkerBotStatusController, WorkerDxnetJobsController],
      providers: [
        { provide: BotFriendshipPoolService, useValue: friendshipPool },
        { provide: BotFriendSnapshotService, useValue: snapshotService },
        {
          provide: BotStatusService,
          useValue: { report: jest.fn().mockResolvedValue(undefined) },
        },
        {
          provide: UsersService,
          useValue: {
            patchProfilesFromFriendList: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: JobService,
          useValue: {
            getActiveFriendCodesByBot: jest.fn().mockResolvedValue([]),
          },
        },
        {
          provide: QrLoginService,
          useValue: { getRunningRivalNames: jest.fn().mockResolvedValue([]) },
        },
        { provide: DxnetCabinetPreparationService, useValue: prepService },
      ],
    })
      .overrideGuard(SharedSecretGuard)
      .useValue({ canActivate: () => true })
      .compile();

    const app: INestApplication<App> = mod.createNestApplication();
    await app.init();

    try {
      // 1) POST /workers/bots/status -> syncSnapshot populates bot_friendships
      const statusRes = await request(app.getHttpServer())
        .post('/workers/bots/status')
        .send({
          bots: [
            {
              friendCode: BOT_A,
              available: true,
              friendCount: 2,
              friendsUpdatedAt: new Date().toISOString(),
              friends: [
                { friendCode: fcBound, userName: 'BoundUser', rating: 15000 },
                { friendCode: fcUnknown, userName: 'UnknownUser', rating: 100 },
              ],
            },
          ],
        })
        .expect(201);
      expect(statusRes.body).toEqual({ ok: true });
      expect((await getRow(BOT_A, fcBound))?.state).toBe('active');
      expect((await getRow(BOT_A, fcUnknown))?.state).toBe('active');

      // 2) POST /workers/dxnet/bots/:bot/friendships/claim-evictions
      //    fcBound is warm (<4m), fcUnknown is unregistered -> only fcUnknown fenced!
      const claimRes = await request(app.getHttpServer())
        .post(`/workers/dxnet/bots/${BOT_A}/friendships/claim-evictions`)
        .send({
          observedFriends: [
            { friendCode: fcBound, userName: 'BoundUser' },
            { friendCode: fcUnknown, userName: 'UnknownUser' },
          ],
        })
        .expect(200);
      expect(claimRes.body).toEqual({ evictFriendCodes: [fcUnknown] });
      expect((await getRow(BOT_A, fcUnknown))?.state).toBe('evicting');

      // 3) POST /workers/dxnet/bots/:bot/friendships/complete-eviction
      await request(app.getHttpServer())
        .post(`/workers/dxnet/bots/${BOT_A}/friendships/complete-eviction`)
        .send({ friendCode: fcUnknown, succeeded: true })
        .expect(200);
      expect((await getRow(BOT_A, fcUnknown))?.state).toBe('absent');

      // 4) POST /workers/dxnet/jobs/:jobId/prepare-cabinet-friendship with force=true
      const prepRes = await request(app.getHttpServer())
        .post(`/workers/dxnet/jobs/${jobId}/prepare-cabinet-friendship`)
        .send({
          execution: {
            deliveryEpoch: 1,
            attemptsStarted: 1,
            workerId: 'w-http',
          },
          force: true,
        })
        .expect(200);
      expect(prepRes.body).toEqual({ status: 'ready' });
      expect(sdgb.enqueueAddRival).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it('7. real PG SQL guards for all DST-discovered edge cases (phantom resurrection, eviction fence, snapshot fallback, manual->cabinet TTL clamp, stale evicting missing, markAbsent)', async () => {
    const t0 = new Date('2027-01-01T02:00:00.000Z');
    const fcA = '700000000000001';
    const fcB = '700000000000002';
    const fcC = '700000000000003';
    const fcD = '700000000000004';
    await seedUser({ friendCode: fcA, cabinetUserId: null, lastActiveAt: t0 });
    await seedUser({ friendCode: fcB, cabinetUserId: 70002, lastActiveAt: t0 });
    await seedUser({ friendCode: fcC, cabinetUserId: null, lastActiveAt: t0 });
    await seedUser({ friendCode: fcD, cabinetUserId: 70004, lastActiveAt: t0 });

    // (1) Phantom resurrection guard (`updatedAt >= observedAt` keeps `absent`)
    await friendshipPool.markActive({
      botFriendCode: BOT_A,
      userFriendCode: fcA,
      kind: 'manual',
      now: t0,
    });
    const tEvict = new Date(t0.getTime() + 10_000);
    await db
      .update(botFriendships)
      .set({ state: 'evicting', evictingSince: tEvict, updatedAt: tEvict })
      .where(
        and(
          eq(botFriendships.botFriendCode, BOT_A),
          eq(botFriendships.userFriendCode, fcA),
        ),
      );
    await friendshipPool.completeEviction({
      botFriendCode: BOT_A,
      userFriendCode: fcA,
      succeeded: true,
      now: tEvict,
    });
    expect((await getRow(BOT_A, fcA))?.state).toBe('absent');
    // Stale snapshot at t0 AND exact-same-instant snapshot at tEvict must NOT resurrect fcA!
    await friendshipPool.syncSnapshot(BOT_A, [{ friendCode: fcA }], t0);
    expect((await getRow(BOT_A, fcA))?.state).toBe('absent');
    await friendshipPool.syncSnapshot(BOT_A, [{ friendCode: fcA }], tEvict);
    expect((await getRow(BOT_A, fcA))?.state).toBe('absent');

    // (2) acquireLease refuses to clobber live non-stale `evicting` row
    await db.insert(botFriendships).values({
      botFriendCode: BOT_A,
      userFriendCode: fcB,
      kind: 'cabinet_temp',
      state: 'evicting',
      evictingSince: tEvict,
      updatedAt: tEvict,
    });
    const blocked = await friendshipPool.acquireLease({
      jobId: 'blocked-job',
      botFriendCode: BOT_A,
      userFriendCode: fcB,
      kind: 'cabinet_temp',
      targetState: 'adding',
      now: new Date(tEvict.getTime() + 30_000),
    });
    expect(blocked).toEqual({ acquired: false, blockedByEviction: true });
    expect((await getRow(BOT_A, fcB))?.state).toBe('evicting');

    // (3) tryAcquireSnapshotBot: cold-start inserts active, rejects evicting/absent
    expect(
      await friendshipPool.tryAcquireSnapshotBot({
        jobId: 'snap-cold',
        botFriendCode: BOT_A,
        userFriendCode: fcC,
        kind: 'manual',
        now: tEvict,
      }),
    ).toBe(true);
    expect((await getRow(BOT_A, fcC))?.state).toBe('active');
    expect(
      await friendshipPool.tryAcquireSnapshotBot({
        jobId: 'snap-reject-evicting',
        botFriendCode: BOT_A,
        userFriendCode: fcB,
        kind: 'cabinet_temp',
        now: tEvict,
      }),
    ).toBe(false);
    expect(
      await friendshipPool.tryAcquireSnapshotBot({
        jobId: 'snap-reject-absent',
        botFriendCode: BOT_A,
        userFriendCode: fcA,
        kind: 'manual',
        now: tEvict,
      }),
    ).toBe(false);

    // (4) manual -> cabinet_temp upgrade clamps 7d cooldown down to lastUsedAt + 4m
    await db
      .update(users)
      .set({ cabinetUserId: 70003 })
      .where(eq(users.friendCode, fcC));
    const tLater = new Date(tEvict.getTime() + 10 * 60_000);
    await friendshipPool.syncSnapshot(BOT_A, [{ friendCode: fcC }], tLater);
    const upgraded = await getRow(BOT_A, fcC);
    expect(upgraded?.kind).toBe('cabinet_temp');
    expect(upgraded?.cooldownUntil?.getTime()).toBe(
      tEvict.getTime() + CABINET_TEMP_IDLE_TTL_MS,
    );

    // (5) claimEvictions finalizes stale `evicting` (>2m) missing from observedCodes as `absent`
    await db.insert(botFriendships).values({
      botFriendCode: BOT_A,
      userFriendCode: fcD,
      kind: 'cabinet_temp',
      state: 'evicting',
      evictingSince: tEvict,
      updatedAt: tEvict,
    });
    await friendshipPool.claimEvictions({
      botFriendCode: BOT_A,
      observedFriends: [{ friendCode: fcC, userName: 'UserC' }],
      activeJobFriendCodes: [],
      protectedRivalNames: [],
      now: new Date(tEvict.getTime() + EVICTING_STALE_MS + 30_000),
    });
    expect((await getRow(BOT_A, fcD))?.state).toBe('absent');

    // (6) releaseLease({ markAbsent: true }) marks active -> absent on not_friend_with_bot
    await friendshipPool.releaseLease('snap-cold', {
      markAbsent: true,
      now: tLater,
    });
    expect((await getRow(BOT_A, fcC))?.state).toBe('absent');

    // (7) claimEvictions revives a physically-observed friend whose DB row was `absent`
    //     and fences it in Pass 1 (preventing multi-pass eviction lag).
    const pass1 = await friendshipPool.claimEvictions({
      botFriendCode: BOT_A,
      observedFriends: [{ friendCode: fcC, userName: 'UserC' }],
      activeJobFriendCodes: [],
      protectedRivalNames: [],
      now: new Date(tLater.getTime() + 1_000),
    });
    expect(pass1.evictFriendCodes).toEqual([fcC]);
    expect((await getRow(BOT_A, fcC))?.state).toBe('evicting');

    // (8) Lease TTL capped at 10m (6h deadlineAt clamped), immediateEvict sets cooldownUntil=now,
    //     and claimEvictions prunes leases belonging to terminal jobs!
    const tCap = new Date(tLater.getTime() + 5_000);
    await friendshipPool.acquireLease({
      jobId: 'six-hour-bg-job',
      botFriendCode: BOT_A,
      userFriendCode: fcD,
      kind: 'cabinet_temp',
      targetState: 'active',
      leaseExpiresAt: new Date(tCap.getTime() + 6 * 3600_000),
      now: tCap,
    });
    const [cappedLease] = await db
      .select()
      .from(botFriendshipLeases)
      .where(eq(botFriendshipLeases.jobId, 'six-hour-bg-job'));
    expect(cappedLease.expiresAt.getTime() - tCap.getTime()).toBe(10 * 60_000);

    await friendshipPool.releaseLease('six-hour-bg-job', {
      markConfirmed: true,
      immediateEvict: true,
      now: tCap,
    });
    expect((await getRow(BOT_A, fcD))?.cooldownUntil?.getTime()).toBe(
      tCap.getTime(),
    );
    expect(
      await friendshipPool.hasRecentlyConfirmedFriendship(
        BOT_A,
        fcD,
        10 * 60_000,
        new Date(tCap.getTime() + 60_000),
      ),
    ).toBe(true);

    // Terminal failed job lease is auto-pruned by claimEvictions
    const failedJobId = randomUUID();
    await db.insert(jobs).values({
      id: failedJobId,
      friendCode: fcD,
      jobType: 'update_score',
      priority: 1,
      botUserFriendCode: BOT_A,
      status: 'failed',
      stage: 'update_score',
    });
    await db.insert(botFriendshipLeases).values({
      jobId: failedJobId,
      botFriendCode: BOT_A,
      userFriendCode: fcD,
      leasedAt: tCap,
      expiresAt: new Date(tCap.getTime() + 10 * 60_000),
    });
    const afterPrune = await friendshipPool.claimEvictions({
      botFriendCode: BOT_A,
      observedFriends: [{ friendCode: fcD, userName: 'UserD' }],
      activeJobFriendCodes: [],
      protectedRivalNames: [],
      now: new Date(tCap.getTime() + 1_000),
    });
    expect(afterPrune.evictFriendCodes).toEqual([fcD]);
  });

  it('8. prevents PostgreSQL deadlocks when syncSnapshot and claimEvictions race with opposite friendCode orders', async () => {
    const friends = Array.from({ length: 30 }, (_, i) => ({
      friendCode: `8000000000000${String(i).padStart(2, '0')}`,
      userName: `LockUser${i}`,
    }));
    const reversed = [...friends].reverse();
    const baseMs = new Date('2027-01-01T03:00:00.000Z').getTime();

    for (let round = 0; round < 15; round++) {
      const t = new Date(baseMs + round * 1_000);
      await Promise.all([
        friendshipPool.syncSnapshot(BOT_A, reversed, t),
        friendshipPool.claimEvictions({
          botFriendCode: BOT_A,
          observedFriends: friends,
          activeJobFriendCodes: [],
          protectedRivalNames: [],
          now: t,
        }),
      ]);
    }
  });
});
