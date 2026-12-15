/**
 * Telemetry, EXPLAIN suite, queue seeder, and external-HTTP mocks for
 * full-scale PostgreSQL load testing (`loadtest-pg.ts`).
 */
import type { Pool } from 'pg';

export interface LatencySummary {
  count: number;
  errors: number;
  errorRatePct: number;
  qps: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  sampleErrors: string[];
}

export class MetricsCollector {
  private readonly buckets = new Map<
    string,
    { samples: number[]; errors: number; sampleErrors: string[] }
  >();

  record(op: string, durationMs: number, error?: string): void {
    let b = this.buckets.get(op);
    if (!b) {
      b = { samples: [], errors: 0, sampleErrors: [] };
      this.buckets.set(op, b);
    }
    b.samples.push(durationMs);
    if (error) {
      b.errors += 1;
      if (b.sampleErrors.length < 3) {
        b.sampleErrors.push(error.slice(0, 160));
      }
    }
  }

  async time<T>(op: string, fn: () => Promise<T>): Promise<T | null> {
    const t0 = performance.now();
    try {
      const res = await fn();
      this.record(op, performance.now() - t0);
      return res;
    } catch (err) {
      this.record(
        op,
        performance.now() - t0,
        err instanceof Error ? err.message : String(err),
      );
      return null;
    }
  }

  summarize(elapsedSec: number): Record<string, LatencySummary> {
    const out: Record<string, LatencySummary> = {};
    const keys = [...this.buckets.keys()].sort();
    for (const key of keys) {
      const b = this.buckets.get(key)!;
      const sorted = [...b.samples].sort((a, c) => a - c);
      const n = sorted.length;
      const pct = (p: number) =>
        n === 0
          ? 0
          : Number(
              sorted[Math.min(n - 1, Math.floor((p / 100) * n))].toFixed(2),
            );
      out[key] = {
        count: n,
        errors: b.errors,
        errorRatePct: n === 0 ? 0 : Number(((b.errors / n) * 100).toFixed(2)),
        qps: Number((n / Math.max(elapsedSec, 0.1)).toFixed(2)),
        p50Ms: pct(50),
        p95Ms: pct(95),
        p99Ms: pct(99),
        maxMs: n === 0 ? 0 : Number(sorted[n - 1].toFixed(2)),
        sampleErrors: b.sampleErrors,
      };
    }
    return out;
  }
}

export interface TableStatRow {
  relname: string;
  seq_scan: number;
  idx_scan: number;
  n_tup_ins: number;
  n_tup_upd: number;
  n_tup_del: number;
  n_tup_hot_upd: number;
  n_live_tup: number;
  n_dead_tup: number;
}

export interface DbStatSnapshot {
  tables: Map<string, TableStatRow>;
  deadlocks: number;
  xactCommit: number;
  xactRollback: number;
  blksHit: number;
  blksRead: number;
}

export async function snapshotPgStats(pool: Pool): Promise<DbStatSnapshot> {
  const [{ rows: tblRows }, { rows: dbRows }] = await Promise.all([
    pool.query<{
      relname: string;
      seq_scan: string;
      idx_scan: string;
      n_tup_ins: string;
      n_tup_upd: string;
      n_tup_del: string;
      n_tup_hot_upd: string;
      n_live_tup: string;
      n_dead_tup: string;
    }>(`
      SELECT relname,
             COALESCE(seq_scan, 0)::text AS seq_scan,
             COALESCE(idx_scan, 0)::text AS idx_scan,
             COALESCE(n_tup_ins, 0)::text AS n_tup_ins,
             COALESCE(n_tup_upd, 0)::text AS n_tup_upd,
             COALESCE(n_tup_del, 0)::text AS n_tup_del,
             COALESCE(n_tup_hot_upd, 0)::text AS n_tup_hot_upd,
             COALESCE(n_live_tup, 0)::text AS n_live_tup,
             COALESCE(n_dead_tup, 0)::text AS n_dead_tup
        FROM pg_stat_user_tables
       WHERE schemaname = 'public'
    `),
    pool.query<{
      deadlocks: string;
      xact_commit: string;
      xact_rollback: string;
      blks_hit: string;
      blks_read: string;
    }>(`
      SELECT COALESCE(deadlocks, 0)::text AS deadlocks,
             COALESCE(xact_commit, 0)::text AS xact_commit,
             COALESCE(xact_rollback, 0)::text AS xact_rollback,
             COALESCE(blks_hit, 0)::text AS blks_hit,
             COALESCE(blks_read, 0)::text AS blks_read
        FROM pg_stat_database
       WHERE datname = current_database()
    `),
  ]);

  const tables = new Map<string, TableStatRow>();
  for (const r of tblRows) {
    tables.set(r.relname, {
      relname: r.relname,
      seq_scan: Number(r.seq_scan),
      idx_scan: Number(r.idx_scan),
      n_tup_ins: Number(r.n_tup_ins),
      n_tup_upd: Number(r.n_tup_upd),
      n_tup_del: Number(r.n_tup_del),
      n_tup_hot_upd: Number(r.n_tup_hot_upd),
      n_live_tup: Number(r.n_live_tup),
      n_dead_tup: Number(r.n_dead_tup),
    });
  }
  const db = dbRows[0];
  return {
    tables,
    deadlocks: Number(db?.deadlocks ?? 0),
    xactCommit: Number(db?.xact_commit ?? 0),
    xactRollback: Number(db?.xact_rollback ?? 0),
    blksHit: Number(db?.blks_hit ?? 0),
    blksRead: Number(db?.blks_read ?? 0),
  };
}

export function diffPgStats(before: DbStatSnapshot, after: DbStatSnapshot) {
  const tables: Array<{
    table: string;
    seqScan: number;
    idxScan: number;
    ins: number;
    upd: number;
    del: number;
    hotUpd: number;
    hotPct: number | null;
    deadTupEnd: number;
    liveTupEnd: number;
  }> = [];

  for (const [name, a] of after.tables.entries()) {
    const b = before.tables.get(name);
    const seqScan = a.seq_scan - (b?.seq_scan ?? 0);
    const idxScan = a.idx_scan - (b?.idx_scan ?? 0);
    const ins = a.n_tup_ins - (b?.n_tup_ins ?? 0);
    const upd = a.n_tup_upd - (b?.n_tup_upd ?? 0);
    const del = a.n_tup_del - (b?.n_tup_del ?? 0);
    const hotUpd = a.n_tup_hot_upd - (b?.n_tup_hot_upd ?? 0);
    if (seqScan + idxScan + ins + upd + del === 0) {
      continue;
    }
    tables.push({
      table: name,
      seqScan,
      idxScan,
      ins,
      upd,
      del,
      hotUpd,
      hotPct: upd > 0 ? Number(((hotUpd / upd) * 100).toFixed(1)) : null,
      deadTupEnd: a.n_dead_tup,
      liveTupEnd: a.n_live_tup,
    });
  }
  tables.sort(
    (x, y) =>
      y.ins +
      y.upd +
      y.idxScan +
      y.seqScan -
      (x.ins + x.upd + x.idxScan + x.seqScan),
  );

  const hit = after.blksHit - before.blksHit;
  const read = after.blksRead - before.blksRead;
  return {
    deadlocks: after.deadlocks - before.deadlocks,
    xactCommit: after.xactCommit - before.xactCommit,
    xactRollback: after.xactRollback - before.xactRollback,
    bufferHitPct:
      hit + read > 0 ? Number(((hit / (hit + read)) * 100).toFixed(2)) : 100,
    tables,
  };
}

export interface SlowQueryEntry {
  fingerprint: string;
  count: number;
  maxMs: number;
  totalMs: number;
}

export function installSlowQueryTracker(pool: Pool, thresholdMs = 50) {
  const slow = new Map<string, SlowQueryEntry>();
  const origQuery = pool.query.bind(pool) as (...args: unknown[]) => unknown;
  let active = true;

  const normalize = (sqlText: string): string =>
    sqlText
      .replace(/\s+/g, ' ')
      .replace(/\$\d+/g, '$?')
      .replace(/'[^']*'/g, "'?'")
      .trim()
      .slice(0, 180);

  const recordSlow = (sqlText: string, elapsedMs: number) => {
    if (!active || elapsedMs < thresholdMs) {
      return;
    }
    const fp = normalize(sqlText);
    const entry = slow.get(fp);
    if (entry) {
      entry.count += 1;
      entry.totalMs += elapsedMs;
      if (elapsedMs > entry.maxMs) {
        entry.maxMs = elapsedMs;
      }
    } else {
      slow.set(fp, {
        fingerprint: fp,
        count: 1,
        maxMs: elapsedMs,
        totalMs: elapsedMs,
      });
    }
  };

  (pool as unknown as { query: (...args: unknown[]) => unknown }).query = (
    ...args: unknown[]
  ) => {
    const first = args[0];
    const sqlText =
      typeof first === 'string'
        ? first
        : typeof first === 'object' &&
            first !== null &&
            'text' in first &&
            typeof (first as { text: unknown }).text === 'string'
          ? (first as { text: string }).text
          : '';
    const t0 = performance.now();
    const res = origQuery(...args);
    if (res && typeof (res as Promise<unknown>).then === 'function') {
      return (res as Promise<unknown>).finally(() => {
        if (sqlText) {
          recordSlow(sqlText, performance.now() - t0);
        }
      });
    }
    return res;
  };

  return {
    reset: () => slow.clear(),
    stop: () => {
      active = false;
      (pool as unknown as { query: unknown }).query = origQuery;
    },
    report: () =>
      [...slow.values()]
        .map((e) => ({
          fingerprint: e.fingerprint,
          count: e.count,
          avgMs: Number((e.totalMs / e.count).toFixed(2)),
          maxMs: Number(e.maxMs.toFixed(2)),
        }))
        .sort((a, b) => b.maxMs - a.maxMs)
        .slice(0, 20),
  };
}

/**
 * Seeds realistic terminal + active rows into the 4 ephemeral TTL queue tables
 * (excluded from Server 5 rolling backups) so queue scans, admin queries, and
 * retention sweeps reflect production table bloat.
 */
export async function seedEphemeralQueuesIfEmpty(
  pool: Pool,
  sampleFriendCodes: string[],
  botFriendCodes: string[],
): Promise<Record<string, number>> {
  const fcArr = sampleFriendCodes.slice(0, 40);
  const botArr =
    botFriendCodes.length > 0 ? botFriendCodes : ['848172199864100'];
  const seeded: Record<string, number> = {};

  const { rows: jobCnt } = await pool.query<{ c: string }>(
    `SELECT count(*)::text AS c FROM jobs`,
  );
  if (Number(jobCnt[0]?.c ?? 0) < 1000) {
    await pool.query(
      `INSERT INTO jobs (id, friend_code, job_type, status, stage, bot_user_friend_code, priority, error, created_at, updated_at)
       SELECT 'seed-job-' || g,
              ($1::text[])[1 + (g % array_length($1::text[], 1))],
              CASE WHEN g % 5 = 0 THEN 'immediate' ELSE 'update_score' END,
              CASE WHEN g <= 15 THEN 'queued'
                   WHEN g % 10 = 0 THEN 'failed'
                   ELSE 'completed' END,
              'update_score',
              ($2::text[])[1 + (g % array_length($2::text[], 1))],
              20,
              CASE WHEN g % 10 = 0 THEN 'timeout' ELSE NULL END,
              CASE WHEN g > 18000 THEN now() - interval '9 days'
                   ELSE now() - ((g % 160) * interval '1 hour') END,
              now()
         FROM generate_series(1, 20015) AS g
       ON CONFLICT DO NOTHING`,
      [fcArr, botArr],
    );
    seeded.jobs = 20015;
  }

  const { rows: peCnt } = await pool.query<{ c: string }>(
    `SELECT count(*)::text AS c FROM prober_export_jobs`,
  );
  if (Number(peCnt[0]?.c ?? 0) < 1000) {
    await pool.query(
      `INSERT INTO prober_export_jobs (id, kind, trigger, friend_code, sync_id, targets, status, attempts, created_at, updated_at, completed_at)
       SELECT 'seed-pe-' || g,
              CASE WHEN g % 6 = 0 THEN 'manual' ELSE 'auto' END,
              CASE WHEN g % 6 = 0 THEN 'manual' ELSE 'auto' END,
              ($1::text[])[1 + (g % array_length($1::text[], 1))],
              'seed-sync-' || g,
              ARRAY['divingFish'],
              CASE WHEN g <= 5 THEN 'queued'
                   WHEN g % 12 = 0 THEN 'failed'
                   ELSE 'completed' END,
              1,
              CASE WHEN g > 38000 THEN now() - interval '9 days'
                   ELSE now() - ((g % 160) * interval '1 hour') END,
              now(),
              CASE WHEN g <= 5 THEN NULL ELSE now() END
         FROM generate_series(1, 40005) AS g
       ON CONFLICT DO NOTHING`,
      [fcArr],
    );
    seeded.prober_export_jobs = 40005;
  }

  const { rows: auCnt } = await pool.query<{ c: string }>(
    `SELECT count(*)::text AS c FROM auto_update_tasks`,
  );
  if (Number(auCnt[0]?.c ?? 0) < 1000) {
    await pool.query(
      `INSERT INTO auto_update_tasks (id, type, friend_code, cabinet_user_id, status, created_at, updated_at)
       SELECT 'seed-au-' || g,
              CASE WHEN g % 4 = 0 THEN 'fcfs_enrichment'
                   WHEN g % 3 = 0 THEN 'settled_full_update'
                   ELSE 'daily_full_update' END,
              ($1::text[])[1 + (g % array_length($1::text[], 1))],
              10000000 + (g % 5000),
              CASE WHEN g <= 50 THEN 'queued'
                   WHEN g % 20 = 0 THEN 'failed'
                   ELSE 'completed' END,
              CASE WHEN g > 195000 THEN now() - interval '5 days'
                   ELSE now() - ((g % 70) * interval '1 hour') END,
              now()
         FROM generate_series(1, 200050) AS g
       ON CONFLICT DO NOTHING`,
      [fcArr],
    );
    seeded.auto_update_tasks = 200050;
  }

  const { rows: sdgbCnt } = await pool.query<{ c: string }>(
    `SELECT count(*)::text AS c FROM sdgb_jobs`,
  );
  if (Number(sdgbCnt[0]?.c ?? 0) < 100) {
    await pool.query(
      `INSERT INTO sdgb_jobs (id, job_type, lane, routing_version, priority, status, stage, cleanup_status, payload, owner_friend_code, created_at, updated_at)
       SELECT 'seed-sdgb-' || g,
              'get_music_score',
              'interactive',
              2,
              10,
              CASE WHEN g <= 5 THEN 'queued' ELSE 'completed' END,
              CASE WHEN g <= 5 THEN 'queued' ELSE 'completed' END,
              'not_required',
              '{}'::jsonb,
              ($1::text[])[1 + (g % array_length($1::text[], 1))],
              CASE WHEN g > 400 THEN now() - interval '2 days'
                   ELSE now() - ((g % 20) * interval '1 hour') END,
              now()
         FROM generate_series(1, 505) AS g
       ON CONFLICT DO NOTHING`,
      [fcArr],
    );
    seeded.sdgb_jobs = 505;
  }

  if (Object.keys(seeded).length > 0) {
    await pool.query(
      `ANALYZE jobs, prober_export_jobs, auto_update_tasks, sdgb_jobs`,
    );
  }
  return seeded;
}

type PlanNode = {
  'Node Type'?: string;
  'Index Name'?: string;
  'Relation Name'?: string;
  Plans?: PlanNode[];
};

function flattenPlan(
  node: PlanNode,
  out: { nodes: string[]; indexes: string[]; relations: string[] },
) {
  if (node['Node Type']) {
    out.nodes.push(node['Node Type']);
  }
  if (node['Index Name']) {
    out.indexes.push(node['Index Name']);
  }
  if (node['Relation Name']) {
    out.relations.push(node['Relation Name']);
  }
  for (const child of node.Plans ?? []) {
    flattenPlan(child, out);
  }
}

export async function runFullScaleExplainSuite(
  pool: Pool,
  sampleFriendCode: string,
  sampleMusicId: string,
) {
  const queries: Array<{ name: string; sql: string; params: unknown[] }> = [
    {
      name: 'user_scores_pk_full_profile',
      sql: `SELECT music_id, chart_index, score, dx_score, fc, fs, rating
              FROM user_scores WHERE friend_code = $1`,
      params: [sampleFriendCode],
    },
    {
      name: 'user_scores_13.85m_leaderboard_top100',
      sql: `SELECT friend_code, achievement, dx_score, fc, fs
              FROM user_scores
             WHERE music_id = $1 AND chart_index = 3
             ORDER BY achievement DESC NULLS LAST
             LIMIT 100`,
      params: [sampleMusicId],
    },
    {
      name: 'score_changes_9.11m_user_timeline',
      sql: `SELECT id, music_id, chart_index, observed_at, achievement_delta
              FROM score_changes
             WHERE friend_code = $1
             ORDER BY observed_at DESC, id DESC
             LIMIT 30`,
      params: [sampleFriendCode],
    },
    {
      name: 'score_changes_9.11m_monthly_pruned',
      sql: `SELECT count(DISTINCT friend_code)
              FROM score_changes
             WHERE observed_at >= '2026-12-01T00:00:00Z'
               AND observed_at < '2026-12-02T00:00:00Z'`,
      params: [],
    },
    {
      name: 'jobs_20k_active_partial',
      sql: `SELECT id, friend_code, status FROM jobs
             WHERE status IN ('queued', 'processing', 'waiting_accept')
             ORDER BY created_at DESC LIMIT 20`,
      params: [],
    },
    {
      name: 'prober_export_jobs_40k_active_partial',
      sql: `SELECT id, friend_code FROM prober_export_jobs
             WHERE status IN ('queued', 'processing')
             LIMIT 20`,
      params: [],
    },
    {
      name: 'auto_update_tasks_200k_active_partial',
      sql: `SELECT id, friend_code FROM auto_update_tasks
             WHERE status IN ('queued', 'processing')
             LIMIT 50`,
      params: [],
    },
    {
      name: 'users_14.5k_auto_update_partial',
      sql: `SELECT friend_code, cabinet_user_id FROM users
             WHERE auto_update = true AND cabinet_user_id IS NOT NULL`,
      params: [],
    },
  ];

  const results: Array<{
    name: string;
    execMs: number;
    planMs: number;
    hasSeqScan: boolean;
    indexes: string[];
    relations: string[];
  }> = [];

  for (const q of queries) {
    const { rows } = await pool.query<{
      'QUERY PLAN': Array<{
        Plan: PlanNode;
        'Execution Time': number;
        'Planning Time': number;
      }>;
    }>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${q.sql}`, q.params);
    const top = rows[0]['QUERY PLAN'][0];
    const flat: {
      nodes: string[];
      indexes: string[];
      relations: string[];
    } = { nodes: [], indexes: [], relations: [] };
    flattenPlan(top.Plan, flat);
    results.push({
      name: q.name,
      execMs: Number(top['Execution Time'].toFixed(2)),
      planMs: Number(top['Planning Time'].toFixed(2)),
      hasSeqScan: flat.nodes.includes('Seq Scan'),
      indexes: [...new Set(flat.indexes)],
      relations: [...new Set(flat.relations)],
    });
  }
  return results;
}

/**
 * Intercepts outbound external HTTP calls (Diving-Fish, LXNS, VictoriaMetrics,
 * VictoriaLogs) during local load testing while allowing 127.0.0.1 requests
 * straight through to the local NestJS HTTP server.
 */
export function installExternalFetchMock(): () => void {
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    if (
      url.startsWith('http://127.0.0.1:') ||
      url.startsWith('http://localhost:')
    ) {
      return origFetch(input, init);
    }
    return new Response(
      JSON.stringify({
        status: 'ok',
        message: 'mocked-external',
        data: { result: [] },
      }),
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      },
    );
  }) as typeof fetch;
  return () => {
    globalThis.fetch = origFetch;
  };
}

export const LOADTEST_MARKER_KEY = 'pg-loadtest-target-allowed';

/**
 * Safety guard preventing `loadtest-pg.ts` from mutating production `maimai_web`
 * or an unconfirmed target database (A18).
 */
export async function assertSafeLoadtestTarget(
  pgUrl: string,
  allowMutatingTarget: boolean,
): Promise<string> {
  const { Pool: PgPool } = await import('pg');
  const pool = new PgPool({ connectionString: pgUrl, max: 1 });
  try {
    const { rows } = await pool.query<{ db: string }>(
      `SELECT current_database() AS db`,
    );
    const dbName = rows[0]?.db ?? '';
    let hasMarker = false;
    try {
      const marker = await pool.query<{ key: string }>(
        `SELECT key FROM schema_migrations WHERE key = $1`,
        [LOADTEST_MARKER_KEY],
      );
      hasMarker = marker.rows.length > 0;
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code !== '42P01') {
        throw err;
      }
    }
    if (dbName === 'maimai_web') {
      if (!allowMutatingTarget || !hasMarker) {
        throw new Error(
          `Refusing to run mutating load test against database '${dbName}'. ` +
            `Use an isolated benchmark database, or provide BOTH --allow-mutating-target AND schema_migrations marker '${LOADTEST_MARKER_KEY}'.`,
        );
      }
    } else if (!allowMutatingTarget && !hasMarker) {
      throw new Error(
        `Refusing to run mutating load test against database '${dbName}' without explicit opt-in. ` +
          `Pass --allow-mutating-target or provision schema_migrations marker '${LOADTEST_MARKER_KEY}'.`,
      );
    }
    return dbName;
  } finally {
    await pool.end();
  }
}

function readCliFlagMap(argv: string[]): {
  flags: Map<string, string>;
  allowMutatingTarget: boolean;
} {
  const flags = new Map<string, string>();
  let allowMutatingTarget = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--allow-mutating-target') {
      allowMutatingTarget = true;
    } else if (arg.startsWith('--') && i + 1 < argv.length) {
      flags.set(arg, (argv[++i] ?? '').trim());
    }
  }
  return { flags, allowMutatingTarget };
}

export function parseLoadtestArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
) {
  const { flags, allowMutatingTarget } = readCliFlagMap(argv);
  const pgUrl =
    flags.get('--pg-url') || env.LOADTEST_DATABASE_URL?.trim() || '';
  if (!pgUrl) {
    throw new Error(
      'loadtest-pg requires an explicit dedicated target via --pg-url <url> or LOADTEST_DATABASE_URL (refusing to inherit DATABASE_URL)',
    );
  }
  const redisUrl =
    flags.get('--redis-url') ||
    env.LOADTEST_REDIS_URL?.trim() ||
    'redis://127.0.0.1:6379';
  const redisKeyPrefix =
    flags.get('--redis-prefix') ||
    env.LOADTEST_REDIS_KEY_PREFIX?.trim() ||
    `loadtest:${process.pid}:${Date.now()}:`;
  if (redisKeyPrefix === 'maimai:' || redisKeyPrefix === 'maimai') {
    throw new Error(
      `Refusing to run loadtest with production REDIS_KEY_PREFIX '${redisKeyPrefix}'`,
    );
  }
  return {
    pgUrl,
    redisUrl,
    redisKeyPrefix,
    durationSec: Number(flags.get('--duration') ?? 25),
    concurrency: Number(flags.get('--concurrency') ?? 24),
    allowMutatingTarget,
  };
}
