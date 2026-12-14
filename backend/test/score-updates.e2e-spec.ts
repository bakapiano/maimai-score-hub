/* eslint-disable max-lines-per-function */
import type { INestApplication } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  ManualScoreUpdateResponseSchema,
  ScoreChangeHistoryResponseSchema,
  ScoreHistoryCalendarResponseSchema,
  ScoreHistoryFeedResponseSchema,
} from '@maimai-score-hub/shared';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import type { App } from 'supertest/types';

import { AppModule } from '../src/app.module';
import { newEntityId } from '../src/common/pg/ids';
import { PgService } from '../src/common/pg/pg.service';
import {
  musics,
  proberExportJobs,
  proberExportStates,
  scoreChanges,
  syncSourceReceipts,
  syncStates,
  users,
  userScores,
} from '../src/common/pg/schema';
import { RedisService } from '../src/common/redis/redis.service';
import { AuthSessionService } from '../src/modules/auth/services/auth-session.service';
import { ProberExportService } from '../src/modules/prober-export/services/prober-export.service';
import { SyncService } from '../src/modules/sync/services/sync.service';
import { AccountDeletionService } from '../src/modules/users/services/account-deletion.service';
import {
  assertSafeTestDatabase,
  configureIsolatedE2ePgEnv,
} from './e2e-db-guard';

jest.setTimeout(120_000);

const redisPrefix = `score-pg-e2e:${process.pid}:`;
const fcA = '710000000000001';
const fcB = '710000000000002';

describe('score update concurrency, history, export and deletion (PG 17 + Redis e2e)', () => {
  let moduleRef: TestingModule;
  let app: INestApplication<App>;
  let pg: PgService;
  let syncService: SyncService;
  let proberExportService: ProberExportService;
  let authSessionService: AuthSessionService;
  let deletionService: AccountDeletionService;
  let expectedTestDatabase: string;
  const originalFetch = global.fetch;

  beforeAll(async () => {
    const pgConfig = configureIsolatedE2ePgEnv('maimai_test');
    expectedTestDatabase = pgConfig.expectedDatabase;
    Object.assign(process.env, {
      PG_RETENTION_ENABLED: 'false',
      REDIS_HOST: '127.0.0.1',
      REDIS_PORT: '6379',
      REDIS_DB: '0',
      REDIS_PASSWORD: '',
      REDIS_KEY_PREFIX: redisPrefix,
      NATS_URL: process.env.NATS_URL ?? 'nats://127.0.0.1:4222',
      NATS_TLS_ENABLED: 'false',
      AUTH_JWT_SECRET: 'pg-score-updates-e2e-secret',
      ALIAS_SYNC_ON_STARTUP: 'false',
      MUSIC_SYNC_CRON: '0 0 1 1 *',
      ALIAS_SYNC_CRON: '0 0 1 1 *',
      AUTO_UPDATE_CRON: '0 0 1 1 *',
      AUTO_UPDATE_FCFS_DRAIN_INTERVAL_MS: '3600000',
      AUTO_UPDATE_DAILY_FULL_UPDATE_DRAIN_INTERVAL_MS: '3600000',
      DXNET_DISPATCH_SWEEP_INTERVAL_MS: '3600000',
      PROBER_EXPORT_CONCURRENCY: '0',
      OBSERVABILITY_VLG_ENABLED: 'false',
    });

    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    pg = moduleRef.get(PgService);
    // Verify live database safety BEFORE app.init() so PgService.onModuleInit()
    // migrations never run against a non-test or certified database (B-R4-01).
    await assertSafeTestDatabase(pg.pool, expectedTestDatabase);

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    await app.init();

    syncService = moduleRef.get(SyncService);
    proberExportService = moduleRef.get(ProberExportService);
    authSessionService = moduleRef.get(AuthSessionService);
    deletionService = moduleRef.get(AccountDeletionService);
  });

  afterAll(async () => {
    global.fetch = originalFetch;
    try {
      if (pg) {
        await assertSafeTestDatabase(pg.pool, expectedTestDatabase);
        await pg.pool.query(
          'TRUNCATE TABLE users, sync_states, sync_source_receipts, user_scores, score_changes, musics, prober_export_jobs, prober_export_states, jobs, auth_sessions CASCADE',
        );
      }
      if (moduleRef) {
        const redis = moduleRef.get(RedisService);
        const keys = await redis.keys(`${redisPrefix}*`);
        await Promise.all(keys.map((k) => redis.del(k)));
      }
    } finally {
      if (app) {
        await app.close();
      } else if (moduleRef) {
        await moduleRef.close();
      }
    }
  });

  beforeEach(async () => {
    global.fetch = originalFetch;
    await assertSafeTestDatabase(pg.pool, expectedTestDatabase);
    await pg.pool.query(
      'TRUNCATE TABLE users, sync_states, sync_source_receipts, user_scores, score_changes, musics, prober_export_jobs, prober_export_states, jobs, auth_sessions CASCADE',
    );
    await pg.db.insert(musics).values([
      {
        id: '17',
        title: 'Test Song 17',
        type: 'standard',
        artist: 'Artist',
        category: 'maimai',
        version: 'maimai',
        isNew: false,
        charts: [
          { cid: '17_0', level: '5', detailLevel: 5.0 },
          { cid: '17_1', level: '8', detailLevel: 8.0 },
          { cid: '17_2', level: '11', detailLevel: 11.0 },
          { cid: '17_3', level: '13+', detailLevel: 13.7 },
        ],
      },
      {
        id: '18',
        title: 'Test Song 18',
        type: 'dx',
        artist: 'Artist',
        category: 'maimai',
        version: 'PRiSM',
        isNew: true,
        charts: [
          { cid: '18_0', level: '6', detailLevel: 6.0 },
          { cid: '18_1', level: '9', detailLevel: 9.0 },
          { cid: '18_2', level: '12', detailLevel: 12.0 },
          { cid: '18_3', level: '14', detailLevel: 14.2 },
        ],
      },
    ]);
  });

  it('serializes concurrent SyncService merges in PG transactions and serves cached latest + history APIs', async () => {
    const userId = newEntityId();
    await pg.db.insert(users).values({
      id: userId,
      friendCode: fcA,
      username: 'concurrent_player',
      profile: {
        username: 'Concurrent Player',
        rating: 0,
        avatarUrl: null,
        title: null,
        titleColor: null,
        ratingBgUrl: null,
        courseRankUrl: null,
        classRankUrl: null,
        awakeningCount: null,
      },
    });

    // Run 2 concurrent merges touching different charts of the same player.
    const [m1, m2] = await Promise.all([
      syncService.createFromUserMusic({
        friendCode: fcA,
        ownerUserId: userId,
        sourceId: 'job-concurrent-1',
        musicDetails: [
          {
            musicId: 17,
            level: 3,
            playCount: 1,
            achievement: 1002500,
            comboStatus: 1,
            syncStatus: 0,
            deluxscoreMax: 2100,
            scoreRank: 12,
          },
        ],
      }),
      syncService.createFromUserMusic({
        friendCode: fcA,
        ownerUserId: userId,
        sourceId: 'job-concurrent-2',
        musicDetails: [
          {
            musicId: 18,
            level: 3,
            playCount: 1,
            achievement: 1006000,
            comboStatus: 3,
            syncStatus: 1,
            deluxscoreMax: 2200,
            scoreRank: 13,
          },
        ],
      }),
    ]);

    expect(m1?.friendCode).toBe(fcA);
    expect(m2?.friendCode).toBe(fcA);

    const rows = await pg.db
      .select()
      .from(userScores)
      .where(eq(userScores.friendCode, fcA));
    expect(rows).toHaveLength(2);

    const [state] = await pg.db
      .select()
      .from(syncStates)
      .where(eq(syncStates.friendCode, fcA));
    expect(state.scoreVersion).toBe(1);

    const issued = await authSessionService.createSession(userId, fcA, {
      userAgent: 'score-e2e',
    });
    const token = issued.token;

    // Manual score update endpoint
    const manualRes = await request(app.getHttpServer())
      .post('/api/v1/me/sync/scores')
      .set('Authorization', `Bearer ${token}`)
      .send({
        scores: [
          {
            musicId: '17',
            chartIndex: 3,
            achievement: 100.75,
            dxScore: 2150,
            fc: 'fcp',
            fs: 'fs',
          },
        ],
      })
      .expect((res) => {
        if (res.status !== 200 && res.status !== 201) {
          throw new Error(
            `Manual score update failed ${res.status}: ${JSON.stringify(res.body)}`,
          );
        }
      });
    const manualParsed = ManualScoreUpdateResponseSchema.parse(manualRes.body);
    expect(manualParsed.changedChartCount).toBe(1);

    // Score history, calendar, and score-changes endpoints
    const rangeStart = Date.now() - 86_400_000;
    const rangeEnd = Date.now() + 86_400_000;
    const historyRes = await request(app.getHttpServer())
      .get(`/api/v1/me/score-history?start=${rangeStart}&end=${rangeEnd}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    const feed = ScoreHistoryFeedResponseSchema.parse(historyRes.body);
    expect(feed.items.length).toBeGreaterThanOrEqual(1);

    const calRes = await request(app.getHttpServer())
      .get(
        `/api/v1/me/score-history/calendar?from=${rangeStart}&to=${rangeEnd}&timeZone=Asia/Shanghai&dayStartHour=6`,
      )
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    const cal = ScoreHistoryCalendarResponseSchema.parse(calRes.body);
    expect(cal.days.length).toBeGreaterThanOrEqual(1);

    const changesRes = await request(app.getHttpServer())
      .get('/api/v1/me/score-changes?musicId=17&chartIndex=3&type=standard')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    const changes = ScoreChangeHistoryResponseSchema.parse(changesRes.body);
    expect(changes.items.length).toBeGreaterThanOrEqual(2);
  });

  it('tracks prober export watermark and cascades account deletion cleanly in PG', async () => {
    const userId = newEntityId();
    await pg.db.insert(users).values({
      id: userId,
      friendCode: fcB,
      divingFishImportToken: 'df-test-token',
    });

    await syncService.createFromUserMusic({
      friendCode: fcB,
      ownerUserId: userId,
      sourceId: 'manual-export-1',
      musicDetails: [
        {
          musicId: 17,
          level: 3,
          playCount: 1,
          achievement: 1005000,
          comboStatus: 1,
          syncStatus: 0,
          deluxscoreMax: 2100,
          scoreRank: 13,
        },
      ],
    });

    await proberExportService.updateProviderConfiguration({
      friendCode: fcB,
      ownerUserId: userId,
    });
    const syncedState = await proberExportService.getStateForUser(fcB);
    expect(syncedState?.providers.divingFish.enabled).toBe(true);

    // Account deletion removes user + sync_states + user_scores + score_changes + prober_export_states
    const delResult = await deletionService.deleteAccount(userId);
    expect(delResult.ok).toBe(true);
    expect(delResult.deleted.user).toBe(1);

    expect(
      await pg.db.select().from(users).where(eq(users.id, userId)),
    ).toHaveLength(0);
    expect(
      await pg.db
        .select()
        .from(syncStates)
        .where(eq(syncStates.friendCode, fcB)),
    ).toHaveLength(0);
    expect(
      await pg.db
        .select()
        .from(syncSourceReceipts)
        .where(eq(syncSourceReceipts.friendCode, fcB)),
    ).toHaveLength(0);
    expect(
      await pg.db
        .select()
        .from(userScores)
        .where(eq(userScores.friendCode, fcB)),
    ).toHaveLength(0);
    expect(
      await pg.db
        .select()
        .from(scoreChanges)
        .where(eq(scoreChanges.friendCode, fcB)),
    ).toHaveLength(0);
    expect(
      await pg.db
        .select()
        .from(proberExportStates)
        .where(eq(proberExportStates.friendCode, fcB)),
    ).toHaveLength(0);
    expect(
      await pg.db
        .select()
        .from(proberExportJobs)
        .where(eq(proberExportJobs.friendCode, fcB)),
    ).toHaveLength(0);
  });
});
