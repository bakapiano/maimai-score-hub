/* eslint-disable max-lines-per-function */
/**
 * Comprehensive local E2E test for the MongoDB -> PostgreSQL 17 migration.
 *
 * Boots the real NestJS AppModule HTTP backend against:
 *   - Real local PostgreSQL 17 (`127.0.0.1:55432`, DB `maimai_web`) loaded with
 *     the anonymized Server 5 production sample (45 users, 61,789 user_scores,
 *     15,000 partitioned score_changes, 1,421 musics, 12,954 music_aliases,
 *     3,000 auto_update_tasks, etc.)
 *   - Real local Redis (`127.0.0.1:6379`)
 *   - Real local NATS JetStream (`127.0.0.1:4222`)
 *   - Mocked external components:
 *       1) Mock Diving-Fish & LXNS HTTP prober endpoints (local node:http server)
 *       2) Mock SDGB NATS Core responder (`sdgb.interactive.stable.scan_qr`)
 *       3) Mock DXNet worker (bot-status report + job lifecycle)
 *
 * Also executes `EXPLAIN (ANALYZE, FORMAT JSON)` assertions directly against
 * the loaded sample data to prove partition pruning and partial/index scans.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { sdgbProtoV1 } from '@maimai-score-hub/shared';
import type { INestApplication } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { eq } from 'drizzle-orm';
import { connect, type NatsConnection } from 'nats';
import { Pool } from 'pg';
import request from 'supertest';
import type { App } from 'supertest/types';

import { AppModule } from '../src/app.module';
import { PgService } from '../src/common/pg/pg.service';
import {
  ensureScoreChangePartitions,
  scoreChangePartitionName,
} from '../src/common/pg/score-change-partitions';
import { computePgUserScoresDigest } from '../src/scripts/migrate-mongo-to-pg';
import { StreamingUserScoresDigest } from '../src/scripts/pg-migration/transform';
import {
  botStatuses,
  scoreChanges,
  syncStates,
  users,
  userScores,
} from '../src/common/pg/schema';
import { RedisService } from '../src/common/redis/redis.service';
import { AuthSessionService } from '../src/modules/auth/services/auth-session.service';
import { SyncService } from '../src/modules/sync/services/sync.service';
import {
  assertSafeTestDatabase,
  configureIsolatedE2ePgEnv,
} from './e2e-db-guard';

jest.setTimeout(120_000);

const ADMIN_PASSWORD = 'pg-migration-e2e-admin-pass';
const REDIS_PREFIX = `pg-mig-e2e:${process.pid}:`;

interface PlanNode {
  'Node Type': string;
  'Index Name'?: string;
  'Relation Name'?: string;
  Plans?: PlanNode[];
}

function collectPlanNodes(node: PlanNode, out: PlanNode[] = []): PlanNode[] {
  out.push(node);
  for (const child of node.Plans ?? []) {
    collectPlanNodes(child, out);
  }
  return out;
}

describe('PostgreSQL 17 migration full-stack local E2E (real anonymized Server 5 sample)', () => {
  let moduleRef: TestingModule;
  let app: INestApplication<App>;
  let pg: PgService;
  let redis: RedisService;
  let authSessionService: AuthSessionService;
  let syncService: SyncService;

  // Mocked external components
  let mockProberServer: Server;
  let mockProberBaseUrl = '';
  const proberHits: Array<{ provider: string; count: number; token: string }> =
    [];
  let mockSdgbNats: NatsConnection | null = null;
  const originalFetch = global.fetch;

  // Real sampled user chosen from DB (restored cleanly in afterAll)
  let sampleUserId = '';
  let sampleFriendCode = '';
  let sampleInitialScoreVersion = 0;
  let sampleInitialProfile: unknown = null;
  let sampleInitialDfToken: string | null = null;
  let sampleInitialLxnsToken: string | null = null;
  const syntheticFriendCode = '999999999999888';
  const syntheticBotCode = '899999999999888';
  let expectedTestDatabase = '';

  beforeAll(async () => {
    // 1. Start mock Diving-Fish & LXNS HTTP server
    mockProberServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown = null;
        try {
          parsed = JSON.parse(bodyText);
        } catch {
          parsed = bodyText;
        }
        if (req.url?.startsWith('/diving-fish')) {
          const count = Array.isArray(parsed) ? parsed.length : 0;
          proberHits.push({
            provider: 'divingFish',
            count,
            token: String(req.headers['import-token'] ?? ''),
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: '更新成功', count }));
          return;
        }
        if (req.url?.startsWith('/lxns')) {
          const scores = (parsed as { scores?: unknown[] } | null)?.scores;
          proberHits.push({
            provider: 'lxns',
            count: Array.isArray(scores) ? scores.length : 0,
            token: String(req.headers['x-user-token'] ?? ''),
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, code: 200 }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) =>
      mockProberServer.listen(0, '127.0.0.1', resolve),
    );
    const addr = mockProberServer.address() as AddressInfo;
    mockProberBaseUrl = `http://127.0.0.1:${addr.port}`;

    // Redirect outbound Diving-Fish & LXNS uploads to our local mock HTTP server
    global.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (
        url.includes('diving-fish.com/api/maimaidxprober/player/update_records')
      ) {
        return originalFetch(
          `${mockProberBaseUrl}/diving-fish/update_records`,
          init,
        );
      }
      if (url.includes('maimai.lxns.net/api/v0/user/maimai/player/scores')) {
        return originalFetch(`${mockProberBaseUrl}/lxns/player/scores`, init);
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    // 2. Start mock SDGB NATS Core responder on local NATS
    mockSdgbNats = await connect({
      servers: process.env.NATS_URL ?? 'nats://127.0.0.1:4222',
      name: 'mock-sdgb-worker-e2e',
    });
    const sub = mockSdgbNats.subscribe('sdgb.interactive.stable.scan_qr');
    void (async () => {
      for await (const msg of sub) {
        const req = fromBinary(sdgbProtoV1.ScanQrReqSchema, msg.data);
        const resp = create(sdgbProtoV1.ScanQrRespSchema, {
          cabinetUserId: BigInt(10088899),
          hash: `mock-hash-${req.qrCode.slice(0, 8)}`,
          musicCount: 42,
        });
        msg.respond(toBinary(sdgbProtoV1.ScanQrRespSchema, resp));
      }
    })();

    // 3. Configure isolated disposable E2E PostgreSQL target (A-R3-11):
    //    never inherit ambient DATABASE_URL / PG_URL, reject non-test DB names,
    //    and verify current_database() + disposable marker BEFORE Nest boot.
    const isolatedPg = configureIsolatedE2ePgEnv('maimai_migration_e2e', {
      urlEnvKey: 'PG_MIGRATION_E2E_URL',
      dbEnvKey: 'PG_SAMPLE_DB',
    });
    expectedTestDatabase = isolatedPg.expectedDatabase;
    const preflightPool = new Pool({
      connectionString: isolatedPg.connectionUrl,
      max: 1,
    });
    try {
      await assertSafeTestDatabase(preflightPool, expectedTestDatabase, {
        requireDisposableMarker: true,
      });
    } finally {
      await preflightPool.end();
    }

    Object.assign(process.env, {
      PG_RETENTION_ENABLED: 'false',
      REDIS_HOST: '127.0.0.1',
      REDIS_PORT: '6379',
      REDIS_DB: '0',
      REDIS_PASSWORD: '',
      REDIS_KEY_PREFIX: REDIS_PREFIX,
      NATS_URL: process.env.NATS_URL ?? 'nats://127.0.0.1:4222',
      NATS_TLS_ENABLED: 'false',
      AUTH_JWT_SECRET: 'pg-migration-e2e-jwt-secret',
      ADMIN_PASSWORD,
      ALIAS_SYNC_ON_STARTUP: 'false',
      MUSIC_SYNC_CRON: '0 0 1 1 *',
      ALIAS_SYNC_CRON: '0 0 1 1 *',
      AUTO_UPDATE_CRON: '0 0 1 1 *',
      AUTO_UPDATE_FCFS_DRAIN_INTERVAL_MS: '3600000',
      AUTO_UPDATE_DAILY_FULL_UPDATE_DRAIN_INTERVAL_MS: '3600000',
      DXNET_DISPATCH_SWEEP_INTERVAL_MS: '3600000',
      PROBER_EXPORT_CONCURRENCY: '2',
      OBSERVABILITY_VLG_ENABLED: 'false',
    });

    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    await app.init();

    pg = moduleRef.get(PgService);
    await assertSafeTestDatabase(pg.pool, expectedTestDatabase, {
      requireDisposableMarker: true,
    });
    redis = moduleRef.get(RedisService);
    authSessionService = moduleRef.get(AuthSessionService);
    syncService = moduleRef.get(SyncService);

    // Pick a real anonymized player from the loaded Server 5 sample who has both
    // user_scores (>300 charts) and score_changes rows.
    const picked = await pg.query<{
      id: string;
      friend_code: string;
      score_version: number;
      cnt: string;
    }>(`
      SELECT u.id, u.friend_code, s.score_version, count(sc.id)::text AS cnt
        FROM users u
        JOIN sync_states s ON s.friend_code = u.friend_code
        JOIN score_changes sc ON sc.friend_code = u.friend_code
       GROUP BY u.id, u.friend_code, s.score_version
       ORDER BY count(sc.id) DESC
       LIMIT 1
    `);
    expect(picked.length).toBe(1);
    sampleUserId = picked[0].id;
    sampleFriendCode = picked[0].friend_code;
    sampleInitialScoreVersion = picked[0].score_version;

    const [origUser] = await pg.db
      .select()
      .from(users)
      .where(eq(users.id, sampleUserId));
    sampleInitialProfile = origUser.profile;
    sampleInitialDfToken = origUser.divingFishImportToken;
    sampleInitialLxnsToken = origUser.lxnsImportToken;
  });

  afterAll(async () => {
    global.fetch = originalFetch;
    try {
      // Clean up ONLY synthetic test artifacts; preserve loaded Server 5 sample cleanly.
      if (pg) {
        await assertSafeTestDatabase(pg.pool, expectedTestDatabase, {
          requireDisposableMarker: true,
        });
        for (const table of [
          'prober_export_jobs',
          'prober_export_states',
          'sync_source_receipts',
          'score_changes',
          'user_scores',
          'sync_states',
          'jobs',
          'users',
        ]) {
          await pg.pool.query(`DELETE FROM ${table} WHERE friend_code = $1`, [
            syntheticFriendCode,
          ]);
        }
        await pg.db
          .delete(botStatuses)
          .where(eq(botStatuses.friendCode, syntheticBotCode));
        if (sampleUserId) {
          await pg.db
            .update(users)
            .set({
              profile:
                sampleInitialProfile as (typeof users.$inferInsert)['profile'],
              divingFishImportToken: sampleInitialDfToken,
              lxnsImportToken: sampleInitialLxnsToken,
            })
            .where(eq(users.id, sampleUserId));
        }
        await pg.pool.query(
          `DELETE FROM auth_sessions WHERE user_agent = 'pg-e2e-agent'`,
        );
      }
      if (redis) {
        const keys = await redis.keys(`${REDIS_PREFIX}*`);
        await Promise.all(keys.map((k) => redis.del(k)));
      }
    } finally {
      await app?.close();
      await mockSdgbNats?.drain().catch(() => undefined);
      if (mockProberServer?.listening) {
        await new Promise<void>((resolve) =>
          mockProberServer.close(() => resolve()),
        );
      }
    }
  });

  it('1. Health, Public Statistics, Music Catalog (1,421) & Aliases (12,954) over real Server 5 sample', async () => {
    const health = await request(app.getHttpServer())
      .get('/api/v1/health')
      .expect(200);
    expect(health.body).toMatchObject({ status: 'ok' });

    const stats = await request(app.getHttpServer())
      .get('/api/v1/statistics')
      .expect(200);
    expect((stats.body as { dxnetJobs?: unknown }).dxnetJobs).toBeTruthy();

    const musicRes = await request(app.getHttpServer())
      .get('/api/v1/catalog/music')
      .expect(200);
    const musicList = Array.isArray(musicRes.body)
      ? musicRes.body
      : ((musicRes.body as { items?: unknown[]; musics?: unknown[] }).musics ??
        (musicRes.body as { items?: unknown[] }).items ??
        []);
    expect(musicList.length).toBe(1421);

    const aliasRes = await request(app.getHttpServer())
      .get('/api/v1/catalog/music/aliases')
      .expect(200);
    expect(JSON.stringify(aliasRes.body).length).toBeGreaterThan(10_000);
  });

  it('2. Auth session lifecycle (create, /me, refresh token rotation, list sessions, logout)', async () => {
    const issued = await authSessionService.createSession(
      sampleUserId,
      sampleFriendCode,
      { userAgent: 'pg-e2e-agent' },
    );
    const accessToken = issued.token;

    const me = await request(app.getHttpServer())
      .get('/api/v1/me')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);
    expect((me.body as { friendCode: string }).friendCode).toBe(
      sampleFriendCode,
    );

    const refreshed = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: issued.refreshToken })
      .expect(200);
    const nextRefresh = (refreshed.body as { refreshToken: string })
      .refreshToken;
    expect(nextRefresh).toBeTruthy();
    expect(nextRefresh).not.toBe(issued.refreshToken);

    const sessionsRes = await request(app.getHttpServer())
      .get('/api/v1/me/sessions')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);
    const sessionList = Array.isArray(sessionsRes.body)
      ? (sessionsRes.body as Array<{ id: string }>)
      : ((sessionsRes.body as { sessions?: Array<{ id: string }> }).sessions ??
        []);
    expect(sessionList.some((s) => s.id === issued.sessionId)).toBe(true);

    await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .send({ refreshToken: nextRefresh })
      .expect(200);
  });

  it('3. Sampled Server 5 player sync/latest (Redis whole-payload cache + ETag 304) & partitioned score history', async () => {
    const issued = await authSessionService.createSession(
      sampleUserId,
      sampleFriendCode,
      { userAgent: 'pg-e2e-agent' },
    );
    const token = issued.token;

    const first = await request(app.getHttpServer())
      .get('/api/v1/me/sync/latest')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    const payload = first.body as { scores: unknown[] };
    expect(payload.scores.length).toBeGreaterThanOrEqual(300);
    expect(first.headers.etag).toBeTruthy();

    // Verify Redis whole-payload cache was populated
    const cachedKey = redis.key(`sync:latest:${sampleFriendCode}`);
    const cachedRaw = await redis.getJson<Record<string, unknown>>(cachedKey);
    expect(cachedRaw).toBeTruthy();

    // Second request with If-None-Match -> HTTP 304 Not Modified
    await request(app.getHttpServer())
      .get('/api/v1/me/sync/latest')
      .set('Authorization', `Bearer ${token}`)
      .set('If-None-Match', first.headers.etag)
      .expect(304);

    // Partitioned score history feed + calendar + score-changes
    const rangeStart = new Date('2026-10-01T00:00:00Z').getTime();
    const rangeEnd = Date.now() + 86_400_000;
    const feedRes = await request(app.getHttpServer())
      .get(`/api/v1/me/score-history?start=${rangeStart}&end=${rangeEnd}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(
      (feedRes.body as { items: unknown[] }).items.length,
    ).toBeGreaterThanOrEqual(1);

    const calRes = await request(app.getHttpServer())
      .get(
        `/api/v1/me/score-history/calendar?from=${rangeStart}&to=${rangeEnd}&timeZone=Asia/Shanghai&dayStartHour=6`,
      )
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(
      (calRes.body as { days: unknown[] }).days.length,
    ).toBeGreaterThanOrEqual(1);

    const [sampleChange] = await pg.query<{
      music_id: string;
      chart_index: number;
      type: string;
    }>(
      `SELECT music_id, chart_index, type FROM score_changes WHERE friend_code = $1 LIMIT 1`,
      [sampleFriendCode],
    );
    expect(sampleChange).toBeTruthy();

    const changesRes = await request(app.getHttpServer())
      .get(
        `/api/v1/me/score-changes?musicId=${encodeURIComponent(sampleChange.music_id)}&chartIndex=${sampleChange.chart_index}&type=${encodeURIComponent(sampleChange.type)}&limit=20`,
      )
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(
      (changesRes.body as { items: unknown[] }).items.length,
    ).toBeGreaterThanOrEqual(1);
    expect(sampleInitialScoreVersion).toBeGreaterThanOrEqual(0);
  });

  it('4. Single PG ACID transaction incremental merge + mock Diving-Fish & LXNS HTTP prober export', async () => {
    const syntheticUserId = '675e2e000000000000000888';
    await pg.db.insert(users).values({
      id: syntheticUserId,
      friendCode: syntheticFriendCode,
      username: 'pg_e2e_synthetic',
      divingFishImportToken: 'mock-df-token',
      lxnsImportToken: 'mock-lxns-token',
      profile: {
        username: 'E2E Player',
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

    // Pick a real numeric song from the loaded 1,421-song catalog
    const [song] = await pg.query<{ id: string; type: string }>(
      `SELECT id, type FROM musics WHERE id ~ '^[0-9]+$' AND jsonb_array_length(charts) >= 4 LIMIT 1`,
    );
    expect(song).toBeTruthy();
    const numericSongId = Number(song.id);

    const runNonce = Date.now();
    // Merge 1: initial score
    await syncService.createFromUserMusic({
      friendCode: syntheticFriendCode,
      ownerUserId: syntheticUserId,
      sourceId: `e2e-dxnet-job-1-${runNonce}`,
      musicDetails: [
        {
          musicId: numericSongId,
          level: 3,
          playCount: 1,
          achievement: 995000,
          comboStatus: 0,
          syncStatus: 0,
          deluxscoreMax: 2000,
          scoreRank: 11,
        },
      ],
    });

    // Merge 2: incremental improvement
    await syncService.createFromUserMusic({
      friendCode: syntheticFriendCode,
      ownerUserId: syntheticUserId,
      sourceId: `e2e-dxnet-job-2-${runNonce}`,
      musicDetails: [
        {
          musicId: numericSongId,
          level: 3,
          playCount: 2,
          achievement: 1005500,
          comboStatus: 2,
          syncStatus: 1,
          deluxscoreMax: 2150,
          scoreRank: 13,
        },
      ],
    });

    const [st] = await pg.db
      .select()
      .from(syncStates)
      .where(eq(syncStates.friendCode, syntheticFriendCode));
    expect(st.scoreVersion).toBe(1);

    const [scoreRow] = await pg.db
      .select()
      .from(userScores)
      .where(eq(userScores.friendCode, syntheticFriendCode));
    expect(scoreRow.score).toBe('100.5500%');
    expect(scoreRow.achievement).toBe(1005500);

    // Trigger manual exports to mocked Diving-Fish & LXNS endpoints via HTTP
    const synthSession = await authSessionService.createSession(
      syntheticUserId,
      syntheticFriendCode,
      { userAgent: 'pg-e2e-agent' },
    );
    const token = synthSession.token;
    proberHits.length = 0;

    const dfRes = await request(app.getHttpServer())
      .post('/api/v1/me/sync/latest/exports/diving-fish')
      .set('Authorization', `Bearer ${token}`)
      .expect((res) => {
        if (res.status !== 200 && res.status !== 201 && res.status !== 202) {
          throw new Error(
            `Unexpected DF export status ${res.status}: ${JSON.stringify(res.body)}`,
          );
        }
      });
    expect(dfRes.body).toBeTruthy();

    const lxnsRes = await request(app.getHttpServer())
      .post('/api/v1/me/sync/latest/exports/lxns')
      .set('Authorization', `Bearer ${token}`)
      .expect((res) => {
        if (res.status !== 200 && res.status !== 201 && res.status !== 202) {
          throw new Error(
            `Unexpected LXNS export status ${res.status}: ${JSON.stringify(res.body)}`,
          );
        }
      });
    expect(lxnsRes.body).toBeTruthy();

    // Wait up to 8s for JetStream export worker to deliver both mocked HTTP uploads
    const deadline = Date.now() + 8000;
    while (
      Date.now() < deadline &&
      (!proberHits.some((h) => h.provider === 'divingFish') ||
        !proberHits.some((h) => h.provider === 'lxns'))
    ) {
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(proberHits.some((h) => h.provider === 'divingFish')).toBe(true);
    expect(proberHits.some((h) => h.provider === 'lxns')).toBe(true);
  });

  it('5. Mock SDGB NATS Core RPC + Mock DXNet Bot Status + Admin Dashboard & Ops Endpoints', async () => {
    // SDGB NATS Core RPC through real local NATS -> mock responder
    const scanRes = await request(app.getHttpServer())
      .post('/api/v1/admin/sdgb/nats/rpc/scan-qr')
      .set('X-Api-Secret', ADMIN_PASSWORD)
      .set('X-Admin-Password', ADMIN_PASSWORD)
      .send({ qrCode: 'SGWCMAID-E2E-MOCK-QR' })
      .expect((res) => {
        if (res.status !== 200 && res.status !== 201) {
          throw new Error(
            `scan-qr failed ${res.status}: ${JSON.stringify(res.body)}`,
          );
        }
      });
    expect(scanRes.body).toMatchObject({
      cabinetUserId: 10088899,
      hash: 'mock-hash-SGWCMAID',
    });

    // Insert a mock bot status directly & verify admin operational endpoints
    await pg.db
      .insert(botStatuses)
      .values({
        friendCode: syntheticBotCode,
        available: true,
        lastReportedAt: new Date(),
        friendCount: 12,
        workerId: 'dxnet-mock-e2e',
      })
      .onConflictDoNothing();

    for (const path of [
      '/api/v1/admin/dashboard/stats',
      '/api/v1/admin/dashboard/job-stats',
      '/api/v1/admin/dxnet-jobs/active',
      '/api/v1/admin/bots',
      '/api/v1/admin/users?limit=10',
      '/api/v1/admin/auto-update/overview',
      '/api/v1/admin/dxnet-routing-control',
    ]) {
      const r = await request(app.getHttpServer())
        .get(path)
        .set('X-Api-Secret', ADMIN_PASSWORD)
        .set('X-Admin-Password', ADMIN_PASSWORD)
        .expect(200);
      expect(r.body).toBeTruthy();
    }
  });

  it('6. EXPLAIN (ANALYZE, FORMAT JSON) proofs: partition pruning, leaderboard index, and active-queue partial indexes', async () => {
    const explain = async (
      sqlText: string,
      params: unknown[] = [],
      opts: { disableSeqScan?: boolean } = {},
    ) => {
      if (!opts.disableSeqScan) {
        const rows = await pg.query<{
          'QUERY PLAN': Array<{ Plan: PlanNode; 'Execution Time': number }>;
        }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sqlText}`, params);
        const entry = rows[0]['QUERY PLAN'][0];
        return {
          execMs: entry['Execution Time'],
          nodes: collectPlanNodes(entry.Plan),
        };
      }
      // For small sample queue tables (71 jobs / 171 prober_export_jobs), disable
      // SeqScan inside a rolled-back local transaction to prove the partial index
      // predicate matches the SQL query cleanly.
      const client = await pg.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL enable_seqscan = off');
        const res = await client.query<{
          'QUERY PLAN': Array<{ Plan: PlanNode; 'Execution Time': number }>;
        }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sqlText}`, params);
        await client.query('ROLLBACK');
        const entry = res.rows[0]['QUERY PLAN'][0];
        return {
          execMs: entry['Execution Time'],
          nodes: collectPlanNodes(entry.Plan),
        };
      } finally {
        client.release();
      }
    };

    // 6a. Single-player user_scores fetch -> PK Index Scan
    const p1 = await explain(
      `SELECT music_id, chart_index, score, achievement FROM user_scores WHERE friend_code = $1`,
      [sampleFriendCode],
    );
    expect(p1.nodes.some((n) => n['Index Name'] === 'user_scores_pkey')).toBe(
      true,
    );

    // 6b. Single-chart leaderboard across all 61,789 real user_scores -> secondary index scan
    const [topChart] = await pg.query<{
      music_id: string;
      chart_index: number;
    }>(
      `SELECT music_id, chart_index FROM user_scores WHERE achievement IS NOT NULL LIMIT 1`,
    );
    const p2 = await explain(
      `SELECT friend_code, achievement FROM user_scores
        WHERE music_id = $1 AND chart_index = $2
        ORDER BY achievement DESC NULLS LAST LIMIT 20`,
      [topChart.music_id, topChart.chart_index],
    );
    expect(
      p2.nodes.some(
        (n) => n['Index Name'] === 'user_scores_chart_achievement_idx',
      ),
    ).toBe(true);

    // 6c. Partitioned score_changes 1-month timeline -> Partition Pruning (ONLY 1 monthly partition scanned!)
    const p3 = await explain(
      `SELECT id, observed_at, music_id FROM score_changes
        WHERE friend_code = $1
          AND observed_at >= '2026-12-01T00:00:00Z'
          AND observed_at < '2027-01-01T00:00:00Z'
        ORDER BY observed_at DESC, id DESC LIMIT 20`,
      [sampleFriendCode],
    );
    const scannedRelations = p3.nodes
      .map((n) => n['Relation Name'])
      .filter((r): r is string => Boolean(r));
    expect(scannedRelations.length).toBeGreaterThan(0);
    expect(scannedRelations.every((r) => r === 'score_changes_p2026_12')).toBe(
      true,
    );
    expect(
      p3.nodes.some(
        (n) =>
          n['Node Type'].includes('Index') &&
          Boolean(n['Index Name']?.startsWith('score_changes_p2026_12')),
      ),
    ).toBe(true);

    // 6d. auto_update_tasks enrichment aggregation -> partial index scan (eliminating Mongo 101-1042ms slow query!)
    const p4 = await explain(
      `SELECT type, count(*) FROM auto_update_tasks
        WHERE type IN ('fcfs_enrichment', 'settled_full_update', 'daily_full_update')
          AND status = 'completed'
          AND updated_at >= now() - interval '15 minutes'
        GROUP BY type`,
    );
    expect(
      p4.nodes.some(
        (n) =>
          n['Index Name'] === 'auto_update_tasks_enrichment_status_updated_idx',
      ),
    ).toBe(true);

    // 6e. jobs active deadline sweep -> active-queue partial index
    const p5 = await explain(
      `SELECT id FROM jobs
        WHERE status IN ('queued', 'processing')
          AND routing_version = 2
          AND deadline_at <= now()
        ORDER BY deadline_at ASC
        LIMIT 20`,
      [],
      { disableSeqScan: true },
    );
    expect(
      p5.nodes.some(
        (n) =>
          n['Node Type'].includes('Index') &&
          Boolean(n['Index Name']?.startsWith('jobs_active_')),
      ),
    ).toBe(true);

    // 6f. prober_export_jobs active queue claim scan -> active-queue partial index
    const p6 = await explain(
      `SELECT id FROM prober_export_jobs
        WHERE status IN ('queued', 'processing')
        ORDER BY claimed_at ASC NULLS FIRST, created_at ASC
        LIMIT 20`,
      [],
      { disableSeqScan: true },
    );
    expect(
      p6.nodes.some(
        (n) =>
          n['Node Type'].includes('Index') &&
          Boolean(n['Index Name']?.startsWith('prober_export_jobs_active_')),
      ),
    ).toBe(true);

    // Print concise EXPLAIN summary for verification log
    console.log(
      JSON.stringify(
        {
          explainSummary: {
            userScoresPkMs: Number(p1.execMs.toFixed(2)),
            leaderboardIdxMs: Number(p2.execMs.toFixed(2)),
            scoreChangesPrunedPartition: scannedRelations,
            scoreChangesTimelineMs: Number(p3.execMs.toFixed(2)),
            autoUpdateEnrichmentPartialIdxMs: Number(p4.execMs.toFixed(2)),
            jobsActiveDeadlinePartialIdxMs: Number(p5.execMs.toFixed(2)),
            proberExportActivePartialIdxMs: Number(p6.execMs.toFixed(2)),
          },
        },
        null,
        2,
      ),
    );
  });

  it('7. Self-heals stray score_changes_default rows on partition creation & matches O(1) PG bit_xor digest', async () => {
    await assertSafeTestDatabase(pg.pool, expectedTestDatabase, {
      requireDisposableMarker: true,
    });
    const strayId = `stray-default-${Date.now()}`;

    // Select an unused future month so we never collide with or drop existing data (A-R3-11).
    let targetMonth: Date | null = null;
    let targetPartition = '';
    for (let year = 2035; year <= 2099 && !targetMonth; year += 1) {
      for (let month = 0; month < 12 && !targetMonth; month += 1) {
        const candidate = new Date(Date.UTC(year, month, 1));
        const nextMonth = new Date(Date.UTC(year, month + 1, 1));
        const partName = scoreChangePartitionName(candidate);
        const { rows: existingRel } = await pg.pool.query<{
          oid: string | null;
        }>(`SELECT to_regclass($1)::text AS oid`, [`public.${partName}`]);
        if (existingRel[0]?.oid) {
          continue;
        }
        const { rows: existingDefault } = await pg.pool.query<{
          found: number;
        }>(
          `SELECT 1 AS found FROM public.score_changes_default
            WHERE observed_at >= $1::timestamptz AND observed_at < $2::timestamptz
            LIMIT 1`,
          [candidate.toISOString(), nextMonth.toISOString()],
        );
        if (existingDefault.length > 0) {
          continue;
        }
        targetMonth = candidate;
        targetPartition = partName;
      }
    }
    expect(targetMonth).not.toBeNull();
    const chosenMonth = targetMonth!;
    const strayObservedAt = new Date(
      Date.UTC(chosenMonth.getUTCFullYear(), chosenMonth.getUTCMonth(), 15, 12),
    );
    let createdPartitionByTest = false;

    try {
      // Insert a future row that lands inside public.score_changes_default
      await pg.db.insert(scoreChanges).values({
        id: strayId,
        changeSetId: 'cs-stray',
        friendCode: syntheticFriendCode,
        observedAt: strayObservedAt,
        sourceType: 'manual_score_update',
        sourceId: strayId,
        syncId: 'sync-stray',
        afterScoreVersion: 1,
        musicId: '100',
        chartIndex: 3,
        type: 'DX',
        changedFields: ['score'],
      });

      const inDefaultBefore = await pg.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM public.score_changes_default WHERE id = $1`,
        [strayId],
      );
      expect(Number(inDefaultBefore[0].c)).toBe(1);

      // Creating targetPartition must drain public.score_changes_default cleanly (no 23514!)
      const partRes = await ensureScoreChangePartitions(pg.pool, {
        from: chosenMonth,
        to: chosenMonth,
      });
      createdPartitionByTest = partRes.created.includes(targetPartition);
      expect(createdPartitionByTest).toBe(true);
      expect(partRes.drainedFromDefault).toBeGreaterThanOrEqual(1);

      const inNewPart = await pg.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM public.${targetPartition} WHERE id = $1`,
        [strayId],
      );
      expect(Number(inNewPart[0].c)).toBe(1);
    } finally {
      await assertSafeTestDatabase(pg.pool, expectedTestDatabase, {
        requireDisposableMarker: true,
      });
      if (createdPartitionByTest) {
        await pg.pool.query(`DROP TABLE IF EXISTS public.${targetPartition}`);
      }
      await pg.pool.query(
        `DELETE FROM public.score_changes_default WHERE id = $1`,
        [strayId],
      );
    }

    // Verify StreamingUserScoresDigest matches native PG bit_xor SQL digest bit-for-bit
    const pgDigest = await computePgUserScoresDigest(pg.pool);
    const allRows = await pg.db.select().from(userScores);
    const jsAcc = new StreamingUserScoresDigest();
    for (const r of allRows) {
      jsAcc.add(r);
    }
    expect(pgDigest).toBe(jsAcc.digest());
  });
});
