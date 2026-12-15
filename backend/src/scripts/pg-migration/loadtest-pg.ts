/**
 * Full-scale PostgreSQL 17 + Redis + NATS JetStream All-API Read/Write Load Test.
 *
 * Boots the real NestJS `AppModule` against full-scale `maimai_bench`
 * (`~14.5k users`, `~13.85M user_scores`, `~9.11M score_changes`, plus seeded
 * queue tables) and exercises every API surface under realistic peak + 5x burst
 * concurrency with mocked externals (Diving-Fish / LXNS / VLG).
 */
import type { ManualScoreUpdateItem } from '@maimai-score-hub/shared';
import { NestFactory } from '@nestjs/core';
import type { AddressInfo } from 'node:net';

import { AppModule } from '../../app.module';
import { createJsonBodyParser } from '../../common/http/json-body-parser';
import { PgRetentionService } from '../../common/pg/pg-retention.service';
import { PgService } from '../../common/pg/pg.service';
import { RedisService } from '../../common/redis/redis.service';
import { AuthSessionService } from '../../modules/auth/services/auth-session.service';
import { AutoUpdateMetricsService } from '../../modules/auto-update/services/auto-update-metrics.service';
import { ProberExportService } from '../../modules/prober-export/services/prober-export.service';
import { SyncService } from '../../modules/sync/services/sync.service';
import {
  assertSafeLoadtestTarget,
  diffPgStats,
  installExternalFetchMock,
  installSlowQueryTracker,
  LOADTEST_MARKER_KEY,
  MetricsCollector,
  parseLoadtestArgs,
  runFullScaleExplainSuite,
  seedEphemeralQueuesIfEmpty,
  snapshotPgStats,
} from './loadtest-pg-helpers';

export { assertSafeLoadtestTarget, LOADTEST_MARKER_KEY, parseLoadtestArgs };

interface LoadUser {
  id: string;
  friendCode: string;
  chartCount: number;
  hasDfToken: boolean;
  accessToken: string;
  refreshToken: string;
  lastEtag: string | null;
}

interface WorkerCtx {
  baseUrl: string;
  users: LoadUser[];
  sampleMusicId: string;
  heavyScoresCache: Map<string, ManualScoreUpdateItem[]>;
  pg: PgService;
  redis: RedisService;
  syncs: SyncService;
  sessions: AuthSessionService;
  proberExports: ProberExportService;
  auMetrics: AutoUpdateMetricsService;
  metrics: MetricsCollector;
}

const ADMIN_PASS = 'loadtest-admin-secret';

async function httpJson(
  baseUrl: string,
  path: string,
  opts: {
    method?: string;
    token?: string;
    admin?: boolean;
    headers?: Record<string, string>;
    body?: unknown;
    expectStatus?: number[];
  } = {},
) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) {
    headers.Authorization = `Bearer ${opts.token}`;
  }
  if (opts.admin) {
    headers['x-api-secret'] = ADMIN_PASS;
  }
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const okStatuses = opts.expectStatus ?? [200, 201, 202, 204];
  if (!okStatuses.includes(res.status)) {
    const txt = await res.text().catch(() => '');
    throw new Error(
      `${opts.method ?? 'GET'} ${path} -> ${res.status}: ${txt.slice(0, 140)}`,
    );
  }
  const etag = res.headers.get('etag');
  if (res.status === 304 || res.status === 204) {
    return { status: res.status, etag, body: null as unknown };
  }
  const ct = res.headers.get('content-type') ?? '';
  const body = ct.includes('application/json')
    ? ((await res.json()) as unknown)
    : await res.text();
  return { status: res.status, etag, body };
}

function toManualItems(
  scores: Awaited<ReturnType<SyncService['getLatestWithScores']>>['scores'],
  validMusicIds: Set<string>,
): ManualScoreUpdateItem[] {
  const out: ManualScoreUpdateItem[] = [];
  for (const s of scores) {
    const musicId = String(s.musicId);
    if (!validMusicIds.has(musicId) || s.chartIndex === 10) {
      continue;
    }
    if (typeof s.score !== 'string' || s.score.length === 0) {
      continue;
    }
    const ach = Number.parseFloat(s.score.replace('%', ''));
    if (!Number.isFinite(ach)) {
      continue;
    }
    const item: ManualScoreUpdateItem = {
      musicId,
      chartIndex: s.chartIndex,
      achievement: ach,
    };
    if (typeof s.dxScore === 'string' && s.dxScore.length > 0) {
      const dx = Number.parseInt(s.dxScore.split('/')[0], 10);
      if (Number.isFinite(dx) && dx >= 0) {
        item.dxScore = dx;
      }
    }
    if (s.fc) {
      item.fc = s.fc as ManualScoreUpdateItem['fc'];
    }
    if (s.fs) {
      item.fs = s.fs as ManualScoreUpdateItem['fs'];
    }
    out.push(item);
  }
  return out;
}

async function selectHeavyUsers(
  pg: PgService,
  sessions: AuthSessionService,
  count: number,
): Promise<LoadUser[]> {
  const { rows } = await pg.pool.query<{
    id: string;
    friend_code: string;
    chart_count: string;
    has_df: boolean;
  }>(
    `SELECT u.id, u.friend_code,
            count(us.music_id)::text AS chart_count,
            (u.diving_fish_import_token IS NOT NULL) AS has_df
       FROM users u
       JOIN user_scores us ON us.friend_code = u.friend_code
      GROUP BY u.id, u.friend_code, u.diving_fish_import_token
     HAVING count(us.music_id) >= 1000
      ORDER BY count(us.music_id) DESC
      LIMIT $1`,
    [count],
  );
  const list: LoadUser[] = [];
  for (const r of rows) {
    const issued = await sessions.createSession(r.id, r.friend_code, {
      userAgent: 'maimai-pg-loadtest/1.0',
    });
    list.push({
      id: r.id,
      friendCode: r.friend_code,
      chartCount: Number(r.chart_count),
      hasDfToken: r.has_df,
      accessToken: issued.token,
      refreshToken: issued.refreshToken,
      lastEtag: null,
    });
  }
  return list;
}

async function runZeroWriteAmpAndConcurrencyProof(
  pg: PgService,
  syncs: SyncService,
  users: LoadUser[],
  validMusicIds: Set<string>,
) {
  const heavy = users.slice(0, 5);
  const snapshots = await Promise.all(
    heavy.map(async (u) => ({
      user: u,
      scores: toManualItems(
        (await syncs.getLatestWithScores(u.friendCode)).scores,
        validMusicIds,
      ),
    })),
  );
  // Warm up 1 pass per heavy user so manual normalization & profile rating version are aligned
  for (const snap of snapshots) {
    await syncs.createFromManualScores({
      friendCode: snap.user.friendCode,
      ownerUserId: snap.user.id,
      scores: snap.scores,
    });
  }

  // 1. 20 consecutive 0-change full re-syncs (1,500-5,500 charts each)
  const beforeZero = await snapshotPgStats(pg.pool);
  const zeroLatencies: number[] = [];
  let zeroChangedTotal = 0;
  for (let i = 0; i < 20; i += 1) {
    const target = snapshots[i % snapshots.length];
    const t0 = performance.now();
    const res = await syncs.createFromManualScores({
      friendCode: target.user.friendCode,
      ownerUserId: target.user.id,
      scores: target.scores,
    });
    zeroLatencies.push(performance.now() - t0);
    zeroChangedTotal += res.changedChartCount;
  }
  const afterZero = await snapshotPgStats(pg.pool);
  const zeroDiff = diffPgStats(beforeZero, afterZero);
  const usDelta = zeroDiff.tables.find((t) => t.table === 'user_scores');
  const usrDelta = zeroDiff.tables.find((t) => t.table === 'users');

  // 2. 10 concurrent same-user syncs (FOR UPDATE serialization)
  const target = snapshots[0];
  const beforeConc = await snapshotPgStats(pg.pool);
  const concStart = performance.now();
  const concResults = await Promise.allSettled(
    Array.from({ length: 10 }, (_, idx) => {
      const mutated: ManualScoreUpdateItem[] = target.scores.map((s, sIdx) =>
        sIdx === idx ? { ...s, dxScore: (s.dxScore ?? 1000) + 1 } : s,
      );
      return syncs.createFromManualScores({
        friendCode: target.user.friendCode,
        ownerUserId: target.user.id,
        scores: mutated,
      });
    }),
  );
  const concMs = Number((performance.now() - concStart).toFixed(1));
  const afterConc = await snapshotPgStats(pg.pool);
  const concDiff = diffPgStats(beforeConc, afterConc);

  const sortedZero = [...zeroLatencies].sort((a, b) => a - b);
  return {
    zeroChangeResyncs: {
      runs: 20,
      avgChartCount: Math.round(
        snapshots.reduce((a, b) => a + b.scores.length, 0) / snapshots.length,
      ),
      changedChartCountTotal: zeroChangedTotal,
      p50Ms: Number(sortedZero[10].toFixed(2)),
      p95Ms: Number(sortedZero[19].toFixed(2)),
      userScoresIns: usDelta?.ins ?? 0,
      userScoresUpd: usDelta?.upd ?? 0,
      usersUpd: usrDelta?.upd ?? 0,
      deadlocks: zeroDiff.deadlocks,
    },
    concurrentSameUserSyncs: {
      parallelism: 10,
      fulfilled: concResults.filter((r) => r.status === 'fulfilled').length,
      rejected: concResults.filter((r) => r.status === 'rejected').length,
      wallMs: concMs,
      deadlocks: concDiff.deadlocks,
    },
  };
}

async function runSyncReadWriteOp(
  ctx: WorkerCtx,
  u: LoadUser,
  roll: number,
  step: number,
): Promise<void> {
  const { metrics, baseUrl, pg, redis, syncs } = ctx;
  if (roll < 12) {
    await metrics.time('GET /me/sync/latest [redis-hit]', async () => {
      const r = await httpJson(baseUrl, '/api/v1/me/sync/latest', {
        token: u.accessToken,
      });
      if (r.etag) {
        u.lastEtag = r.etag;
      }
    });
  } else if (roll < 20) {
    await metrics.time('GET /me/sync/latest [304-etag]', async () => {
      const hdrs: Record<string, string> = u.lastEtag
        ? { 'If-None-Match': u.lastEtag }
        : {};
      const r = await httpJson(baseUrl, '/api/v1/me/sync/latest', {
        token: u.accessToken,
        headers: hdrs,
        expectStatus: [200, 304],
      });
      if (r.etag) {
        u.lastEtag = r.etag;
      }
    });
  } else if (roll < 25) {
    await metrics.time('GET /me/sync/latest [cold-pg-miss]', async () => {
      await redis.del(redis.key(`sync:latest:${u.friendCode}`));
      await httpJson(baseUrl, '/api/v1/me/sync/latest', {
        token: u.accessToken,
      });
    });
  } else if (roll < 33) {
    await metrics.time('GET /me/score-history', async () => {
      const startMs = Date.UTC(2026, 11, 1);
      const endMs = Date.now() + 86_400_000;
      await httpJson(
        baseUrl,
        `/api/v1/me/score-history?start=${startMs}&end=${endMs}`,
        { token: u.accessToken },
      );
    });
  } else if (roll < 39) {
    await metrics.time('GET /me/score-history/calendar', async () => {
      const fromMs = Date.UTC(2026, 10, 1);
      const toMs = Date.now() + 86_400_000;
      await httpJson(
        baseUrl,
        `/api/v1/me/score-history/calendar?from=${fromMs}&to=${toMs}&timeZone=Asia/Shanghai&dayStartHour=6`,
        { token: u.accessToken },
      );
    });
  } else if (roll < 44) {
    await metrics.time('GET /me/score-changes', async () => {
      await httpJson(
        baseUrl,
        `/api/v1/me/score-changes?musicId=${encodeURIComponent(ctx.sampleMusicId)}&chartIndex=3&type=DX&limit=20`,
        { token: u.accessToken },
      );
    });
  } else if (roll < 50) {
    await metrics.time('SQL 13.85M leaderboard top100', async () => {
      await pg.pool.query(
        `SELECT friend_code, achievement, dx_score, fc, fs
           FROM user_scores
          WHERE music_id = $1 AND chart_index = 3
          ORDER BY achievement DESC NULLS LAST
          LIMIT 100`,
        [ctx.sampleMusicId],
      );
    });
  } else if (roll < 55) {
    await metrics.time('POST /me/sync/scores [incremental]', async () => {
      await httpJson(baseUrl, '/api/v1/me/sync/scores', {
        method: 'POST',
        token: u.accessToken,
        body: {
          scores: [
            {
              musicId: ctx.sampleMusicId,
              chartIndex: 3,
              achievement: Number((100.1 + (step % 80) * 0.001).toFixed(4)),
              dxScore: 2200 + (step % 50),
            },
          ],
        },
      });
    });
  } else if (roll < 59) {
    const cached = ctx.heavyScoresCache.get(u.friendCode);
    if (cached) {
      await metrics.time('SVC full 0-change resync', async () => {
        await syncs.createFromManualScores({
          friendCode: u.friendCode,
          ownerUserId: u.id,
          scores: cached,
        });
      });
    }
  } else {
    const cached = ctx.heavyScoresCache.get(u.friendCode);
    if (cached && cached.length > 5) {
      await metrics.time('SVC full 3-change delta sync', async () => {
        const delta = cached.map((s, idx) =>
          idx < 3 ? { ...s, dxScore: (s.dxScore ?? 500) + 1 } : s,
        );
        await syncs.createFromManualScores({
          friendCode: u.friendCode,
          ownerUserId: u.id,
          scores: delta,
        });
      });
    }
  }
}

async function runAccountCatalogOp(
  ctx: WorkerCtx,
  u: LoadUser,
  roll: number,
): Promise<void> {
  const { metrics, baseUrl, sessions } = ctx;
  if (roll < 68) {
    await metrics.time('GET /me', async () => {
      await httpJson(baseUrl, '/api/v1/me', { token: u.accessToken });
    });
  } else if (roll < 72) {
    await metrics.time('GET /me/sessions', async () => {
      await httpJson(baseUrl, '/api/v1/me/sessions', { token: u.accessToken });
    });
  } else if (roll < 76) {
    await metrics.time('AUTH session create+refresh+logout', async () => {
      const s = await sessions.createSession(u.id, u.friendCode, {
        userAgent: 'loadtest-rot',
      });
      const r = await httpJson(baseUrl, '/api/v1/auth/refresh', {
        method: 'POST',
        body: { refreshToken: s.refreshToken },
      });
      const rotated = (r.body as { refreshToken?: string })?.refreshToken;
      await httpJson(baseUrl, '/api/v1/auth/logout', {
        method: 'POST',
        token: s.token,
        body: { refreshToken: rotated ?? s.refreshToken },
      });
    });
  } else if (roll < 80) {
    await metrics.time('GET /catalog/music', async () => {
      await httpJson(baseUrl, '/api/v1/catalog/music');
    });
  } else if (roll < 83) {
    await metrics.time('GET /catalog/music/aliases', async () => {
      await httpJson(baseUrl, '/api/v1/catalog/music/aliases');
    });
  } else {
    await metrics.time('GET /me/stats-card + preview.svg', async () => {
      await httpJson(baseUrl, '/api/v1/me/stats-card', {
        token: u.accessToken,
      });
      await httpJson(baseUrl, '/api/v1/me/stats-card/preview.svg?theme=light', {
        token: u.accessToken,
      });
    });
  }
}

async function runOpsAdminOp(
  ctx: WorkerCtx,
  u: LoadUser,
  roll: number,
): Promise<void> {
  const { metrics, baseUrl } = ctx;
  if (roll < 90) {
    await metrics.time(
      'GET /me/dxnet-jobs/active + prober-export + sdgb',
      async () => {
        await httpJson(baseUrl, '/api/v1/me/dxnet-jobs/active', {
          token: u.accessToken,
        });
        await httpJson(baseUrl, '/api/v1/me/sync/prober-export-jobs?limit=10', {
          token: u.accessToken,
        });
        await httpJson(baseUrl, '/api/v1/me/cabinet-score-jobs/active', {
          token: u.accessToken,
        });
      },
    );
  } else if (roll < 94) {
    await metrics.time(
      'GET /statistics + /admin/bots + /admin/dxnet-jobs',
      async () => {
        await httpJson(baseUrl, '/api/v1/statistics');
        await httpJson(baseUrl, '/api/v1/admin/bots', { admin: true });
        await httpJson(baseUrl, '/api/v1/admin/dxnet-jobs/active', {
          admin: true,
        });
        await httpJson(baseUrl, '/api/v1/admin/dxnet-jobs?page=1&pageSize=20', {
          admin: true,
        });
      },
    );
  } else if (roll < 97) {
    await metrics.time('GET /admin/dashboard/* (4 endpoints)', async () => {
      await httpJson(baseUrl, '/api/v1/admin/dashboard/stats', { admin: true });
      await httpJson(baseUrl, '/api/v1/admin/dashboard/job-stats', {
        admin: true,
      });
      await httpJson(baseUrl, '/api/v1/admin/dashboard/job-trend?hours=24', {
        admin: true,
      });
      await httpJson(baseUrl, '/api/v1/admin/dashboard/job-error-stats', {
        admin: true,
      });
    });
  } else if (roll === 97) {
    await metrics.time('GET /admin/users (14.5k users)', async () => {
      await httpJson(baseUrl, '/api/v1/admin/users', { admin: true });
    });
  } else if (roll === 98 && u.hasDfToken) {
    await metrics.time('POST /me/sync/latest/exports/diving-fish', async () => {
      await httpJson(baseUrl, '/api/v1/me/sync/latest/exports/diving-fish', {
        method: 'POST',
        token: u.accessToken,
      });
    });
  } else {
    await metrics.time(
      'SVC auto-update metrics + prober reconcile',
      async () => {
        await ctx.auMetrics.recordSnapshot(new Date());
        await ctx.proberExports.reconcile();
      },
    );
  }
}

async function runBurstLoop(
  ctx: WorkerCtx,
  durationSec: number,
  concurrency: number,
) {
  const beforeLoad = await snapshotPgStats(ctx.pg.pool);
  const loadStart = Date.now();
  const stopAt = loadStart + durationSec * 1000;
  let peakRssMb = 0;

  await Promise.all(
    Array.from({ length: concurrency }, async (_, wId) => {
      let step = 0;
      while (Date.now() < stopAt) {
        const u = ctx.users[(wId * 7 + step) % ctx.users.length];
        const roll = (step * 17 + wId * 31) % 100;
        if (roll < 62) {
          await runSyncReadWriteOp(ctx, u, roll, step);
        } else if (roll < 86) {
          await runAccountCatalogOp(ctx, u, roll);
        } else {
          await runOpsAdminOp(ctx, u, roll);
        }
        step += 1;
        if (step % 15 === 0) {
          const rss = Math.round(process.memoryUsage().rss / 1048576);
          if (rss > peakRssMb) {
            peakRssMb = rss;
          }
        }
      }
    }),
  );

  const loadElapsedSec = (Date.now() - loadStart) / 1000;
  const afterLoad = await snapshotPgStats(ctx.pg.pool);
  return {
    loadElapsedSec,
    peakRssMb,
    pgDelta: diffPgStats(beforeLoad, afterLoad),
  };
}

function applyLoadTestEnv(opts: {
  pgUrl: string;
  redisUrl: string;
  redisKeyPrefix: string;
}): void {
  process.env.DATABASE_URL = opts.pgUrl;
  process.env.REDIS_URL = opts.redisUrl;
  process.env.REDIS_KEY_PREFIX = opts.redisKeyPrefix;
  process.env.NATS_URL =
    process.env.LOADTEST_NATS_URL?.trim() || 'nats://127.0.0.1:4222';
  process.env.JWT_SECRET = 'loadtest-jwt-secret-key';
  process.env.AUTH_JWT_SECRET = 'loadtest-jwt-secret-key';
  process.env.ADMIN_PASSWORD = ADMIN_PASS;
  process.env.API_SHARED_SECRET = ADMIN_PASS;
  process.env.WORKER_SHARED_SECRET = ADMIN_PASS;
  process.env.AUTO_UPDATE_CRON = '0 0 1 1 *';
  process.env.AUTO_UPDATE_CRON_ENABLED = 'false';
  process.env.AUTO_UPDATE_FCFS_DRAIN_INTERVAL_MS = '3600000';
  process.env.AUTO_UPDATE_DAILY_FULL_UPDATE_DRAIN_INTERVAL_MS = '3600000';
  process.env.DXNET_DISPATCH_SWEEP_INTERVAL_MS = '3600000';
  process.env.MUSIC_SYNC_CRON = '0 0 0 1 1 *';
  process.env.ALIAS_SYNC_CRON = '0 0 0 1 1 *';
  process.env.PG_RETENTION_ENABLED = 'false';
  process.env.OBSERVABILITY_VLG_ENABLED = 'false';
  process.env.ALIAS_SYNC_ON_STARTUP = 'false';
  process.env.NODE_ENV = 'test';
}

async function runLoadTest(opts: {
  pgUrl: string;
  redisUrl: string;
  redisKeyPrefix: string;
  durationSec: number;
  concurrency: number;
  allowMutatingTarget: boolean;
}) {
  const verifiedDb = await assertSafeLoadtestTarget(
    opts.pgUrl,
    opts.allowMutatingTarget,
  );
  console.log(
    `[loadtest] verified target database: ${verifiedDb} (redisPrefix=${opts.redisKeyPrefix})`,
  );
  applyLoadTestEnv(opts);

  const restoreFetch = installExternalFetchMock();
  const app = await NestFactory.create(AppModule, {
    logger: ['error', 'warn'],
  });
  app.use(createJsonBodyParser());
  app.setGlobalPrefix('api/v1');
  await app.listen(0, '127.0.0.1');
  const server = app.getHttpServer() as { address: () => AddressInfo };
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const pg = app.get(PgService);
  const redis = app.get(RedisService);
  const syncs = app.get(SyncService);
  const sessions = app.get(AuthSessionService);
  const proberExports = app.get(ProberExportService);
  const auMetrics = app.get(AutoUpdateMetricsService);
  const retention = app.get(PgRetentionService);
  const slowTracker = installSlowQueryTracker(pg.pool, 50);

  try {
    const users = await selectHeavyUsers(pg, sessions, 40);
    if (users.length === 0) {
      throw new Error('No users with >= 1000 charts found in target DB');
    }
    const { rows: botRows } = await pg.pool.query<{ friend_code: string }>(
      `SELECT friend_code FROM bot_statuses LIMIT 10`,
    );
    const { rows: musicRows } = await pg.pool.query<{ id: string }>(
      `SELECT id FROM musics WHERE type <> 'utage'`,
    );
    const validMusicIds = new Set(musicRows.map((m) => m.id));
    const { rows: hotMusic } = await pg.pool.query<{ music_id: string }>(
      `SELECT us.music_id FROM user_scores us
         JOIN musics m ON m.id = us.music_id AND m.type <> 'utage'
        WHERE us.chart_index = 3
        GROUP BY us.music_id ORDER BY count(*) DESC LIMIT 1`,
    );
    const sampleMusicId = hotMusic[0]?.music_id ?? '11663';
    const seededQueues = await seedEphemeralQueuesIfEmpty(
      pg.pool,
      users.map((u) => u.friendCode),
      botRows.map((b) => b.friend_code),
    );
    const explainSuite = await runFullScaleExplainSuite(
      pg.pool,
      users[0].friendCode,
      sampleMusicId,
    );
    const syncProofs = await runZeroWriteAmpAndConcurrencyProof(
      pg,
      syncs,
      users,
      validMusicIds,
    );

    const heavyScoresCache = new Map<string, ManualScoreUpdateItem[]>();
    for (const u of users.slice(0, 10)) {
      heavyScoresCache.set(
        u.friendCode,
        toManualItems(
          (await syncs.getLatestWithScores(u.friendCode)).scores,
          validMusicIds,
        ),
      );
    }

    slowTracker.reset();
    const metrics = new MetricsCollector();
    const burst = await runBurstLoop(
      {
        baseUrl,
        users,
        sampleMusicId,
        heavyScoresCache,
        pg,
        redis,
        syncs,
        sessions,
        proberExports,
        auMetrics,
        metrics,
      },
      opts.durationSec,
      opts.concurrency,
    );
    const slowQueries = slowTracker.report();
    const retT0 = performance.now();
    const retentionDeleted = await retention.purgeExpired();
    const retentionMs = Number((performance.now() - retT0).toFixed(1));
    return buildLoadReport({
      opts,
      users,
      sampleMusicId,
      seededQueues,
      explainSuite,
      syncProofs,
      burst,
      metrics,
      slowQueries,
      retentionMs,
      retentionDeleted,
    });
  } finally {
    slowTracker.stop();
    await app.close();
    restoreFetch();
  }
}

function buildLoadReport(input: {
  opts: { durationSec: number; concurrency: number };
  users: LoadUser[];
  sampleMusicId: string;
  seededQueues: Record<string, number>;
  explainSuite: Awaited<ReturnType<typeof runFullScaleExplainSuite>>;
  syncProofs: Awaited<ReturnType<typeof runZeroWriteAmpAndConcurrencyProof>>;
  burst: Awaited<ReturnType<typeof runBurstLoop>>;
  metrics: MetricsCollector;
  slowQueries: ReturnType<ReturnType<typeof installSlowQueryTracker>['report']>;
  retentionMs: number;
  retentionDeleted: Record<string, number>;
}) {
  const summary = input.metrics.summarize(input.burst.loadElapsedSec);
  const totalOps = Object.values(summary).reduce((a, b) => a + b.count, 0);
  const totalErrs = Object.values(summary).reduce((a, b) => a + b.errors, 0);
  return {
    config: {
      durationSec: Number(input.burst.loadElapsedSec.toFixed(1)),
      concurrency: input.opts.concurrency,
      heavyUserCount: input.users.length,
      topUserCharts: input.users[0].chartCount,
      sampleMusicId: input.sampleMusicId,
      seededQueues: input.seededQueues,
    },
    totals: {
      totalOps,
      totalErrors: totalErrs,
      errorRatePct: Number(
        ((totalErrs / Math.max(totalOps, 1)) * 100).toFixed(2),
      ),
      aggregateQps: Number(
        (totalOps / Math.max(input.burst.loadElapsedSec, 0.1)).toFixed(1),
      ),
      peakRssMb: input.burst.peakRssMb,
    },
    explainSuite: input.explainSuite,
    syncProofs: input.syncProofs,
    endpoints: summary,
    pgDelta: input.burst.pgDelta,
    slowQueriesOver50Ms: input.slowQueries,
    retentionSweep: {
      elapsedMs: input.retentionMs,
      deleted: input.retentionDeleted,
    },
  };
}

if (require.main === module) {
  runLoadTest(parseLoadtestArgs(process.argv.slice(2)))
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
