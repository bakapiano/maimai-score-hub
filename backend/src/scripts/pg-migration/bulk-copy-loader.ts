/**
 * High-throughput streaming MongoDB archive -> PostgreSQL 17 COPY bulk loader.
 *
 * Designed for:
 *   1. Production cutover benchmarking & rehearsal against full Server 5 backups
 *      (`~14.5k users`, `~13.85M user_scores`, `~9.11M score_changes`).
 *   2. Local `maimai_bench` staging with `--scrub-pii` so passwords/tokens are
 *      stripped on the fly before any row touches PostgreSQL.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

import { runPgMigrations } from '../../common/pg/pg-migrator';
import { pgSchema } from '../../common/pg/schema';
import { ensureScoreChangePartitions } from '../../common/pg/score-change-partitions';
import {
  BULK_COPY_TABLES,
  type BulkTableName,
  mapAuthSessionLine,
  mapPasskeyLine,
  mapScoreChangeLine,
  mapSyncLines,
  mapUserLine,
  SMALL_COLLECTION_MAPPERS,
} from './bulk-copy-mappers';
import { streamMongoArchive } from './mongo-archive-reader';
import {
  jsonClean,
  type MongoDoc,
  StreamingUserScoresDigest,
} from './transform';

export interface BulkLoadOptions {
  archivePath: string;
  pgUrl: string;
  psqlBin?: string;
  scrubPii?: boolean;
  truncate?: boolean;
  deferIndexes?: boolean;
}

export class PsqlCopyPipe {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private stderr = '';
  private exitPromise: Promise<void> | null = null;
  private exitError: Error | null = null;
  private exited = false;
  private buf = '';
  rows = 0;

  constructor(
    private readonly psqlBin: string,
    private readonly pgUrl: string,
    readonly table: string,
    private readonly columns: readonly string[],
  ) {}

  private ensureStarted(): void {
    if (this.proc) {
      return;
    }
    const cols = this.columns.map((c) => `"${c}"`).join(',');
    const sql = `COPY "${this.table}" (${cols}) FROM STDIN`;
    this.proc = spawn(
      this.psqlBin,
      [this.pgUrl, '-v', 'ON_ERROR_STOP=1', '-q', '-c', sql],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    this.proc.stdin.on('error', (err: NodeJS.ErrnoException) => {
      // Ignore EPIPE / destroyed-stream errors caused by early psql exit;
      // exitPromise surfaces the underlying psql stderr diagnostics.
      if (err.code !== 'EPIPE' && err.code !== 'ERR_STREAM_DESTROYED') {
        this.exitError = this.exitError ?? err;
      }
    });
    this.proc.stderr.on('data', (d: Buffer) => {
      this.stderr += d.toString('utf8');
    });
    this.exitPromise = new Promise<void>((resolveExit, rejectExit) => {
      this.proc!.on('error', (err) => {
        this.exited = true;
        this.exitError = err;
        rejectExit(err);
      });
      this.proc!.on('close', (code) => {
        this.exited = true;
        if (code === 0) {
          resolveExit();
        } else {
          const err = new Error(
            `psql COPY ${this.table} failed (exit ${code}): ${this.stderr.trim()}`,
          );
          this.exitError = err;
          rejectExit(err);
        }
      });
    });
    // Prevent unhandledRejection if psql exits before close() is awaited
    this.exitPromise.catch(() => undefined);
  }

  async writeLine(fields: string[]): Promise<void> {
    if (this.exitError) {
      throw this.exitError;
    }
    this.ensureStarted();
    this.buf += `${fields.join('\t')}\n`;
    this.rows += 1;
    if (this.buf.length >= 262_144) {
      await this.flush();
    }
  }

  async flush(): Promise<void> {
    if (!this.proc || this.buf.length === 0) {
      return;
    }
    if (this.exited || this.proc.stdin.destroyed) {
      await this.exitPromise;
      throw (
        this.exitError ??
        new Error(`psql COPY ${this.table} exited unexpectedly during flush`)
      );
    }
    const chunk = this.buf;
    this.buf = '';
    if (!this.proc.stdin.write(chunk)) {
      await Promise.race([
        new Promise<void>((r) => {
          const onDone = () => {
            this.proc?.stdin.off('drain', onDone);
            this.proc?.stdin.off('close', onDone);
            r();
          };
          this.proc!.stdin.once('drain', onDone);
          this.proc!.stdin.once('close', onDone);
        }),
        this.exitPromise!,
      ]);
      if (this.exitError) {
        throw this.exitError;
      }
    }
  }

  async close(): Promise<void> {
    if (!this.proc) {
      return;
    }
    try {
      await this.flush();
      if (!this.proc.stdin.destroyed) {
        this.proc.stdin.end();
      }
      await this.exitPromise;
    } finally {
      this.proc = null;
    }
  }

  abort(): void {
    if (!this.proc) {
      return;
    }
    try {
      this.proc.stdin.destroy();
    } catch {
      // ignore
    }
    try {
      if (!this.exited) {
        this.proc.kill('SIGTERM');
      }
    } catch {
      // ignore
    }
    this.proc = null;
  }
}

type Pipes = Record<BulkTableName, PsqlCopyPipe>;

type DeferredAuthItem = {
  coll: 'auth_sessions' | 'passkey_credentials';
  doc: MongoDoc;
};

function resolvePsqlBin(custom?: string): string {
  if (custom && existsSync(custom)) {
    return custom;
  }
  const portable = resolve(
    __dirname,
    '../../../../../../.local-dev/tools/pgsql/bin/psql.exe',
  );
  return existsSync(portable) ? portable : 'psql';
}

function makePipes(psqlBin: string, pgUrl: string): Pipes {
  const entries = (
    Object.entries(BULK_COPY_TABLES) as Array<
      [BulkTableName, readonly string[]]
    >
  ).map(([table, cols]) => [
    table,
    new PsqlCopyPipe(psqlBin, pgUrl, table, cols),
  ]);
  return Object.fromEntries(entries) as Pipes;
}

async function prepareDatabase(
  pool: Pool,
  truncate: boolean,
  deferIndexes: boolean,
): Promise<void> {
  await runPgMigrations(pool);
  await ensureScoreChangePartitions(pool, {
    from: new Date('2025-11-01T00:00:00Z'),
    to: new Date('2027-06-01T00:00:00Z'),
  });
  if (truncate) {
    await pool.query(`
      TRUNCATE TABLE auth_sessions, passkey_credentials, qr_login_attempts,
        stats_card_artifacts, stats_card_shares, score_changes, user_scores,
        sync_states, jobs, sdgb_jobs, prober_export_jobs, prober_export_states,
        auto_update_tasks, auto_update_probe_states, auto_update_runs,
        music_aliases, musics, bot_statuses, android_app_releases,
        android_app_release_policies, daily_product_metrics, users
      RESTART IDENTITY CASCADE
    `);
  }
  if (deferIndexes) {
    await pool.query(`DROP INDEX IF EXISTS user_scores_chart_achievement_idx`);
    await pool.query(`DROP INDEX IF EXISTS score_changes_friend_timeline_idx`);
    await pool.query(`DROP INDEX IF EXISTS score_changes_friend_chart_idx`);
    await pool.query(
      `DROP INDEX IF EXISTS score_changes_daily_changed_users_idx`,
    );
  }
}

async function rebuildDeferredIndexes(pool: Pool): Promise<void> {
  console.log('[bulk-load] rebuilding deferred secondary indexes...');
  await pool.query(`
    CREATE INDEX IF NOT EXISTS "user_scores_chart_achievement_idx"
      ON "user_scores" USING btree ("music_id", "chart_index", "achievement" DESC NULLS LAST)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS "score_changes_friend_timeline_idx"
      ON "score_changes" USING btree ("friend_code", "observed_at" DESC NULLS LAST, "id" DESC NULLS LAST)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS "score_changes_friend_chart_idx"
      ON "score_changes" USING btree ("friend_code", "music_id", "chart_index", "observed_at" DESC NULLS LAST)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS "score_changes_daily_changed_users_idx"
      ON "score_changes" USING btree ("observed_at", "friend_code")
  `);
}

type SyncMeta = { scoreVersion: number; updatedAtMs: number };
type MappedSync = ReturnType<typeof mapSyncLines>;

interface SyncDedupState {
  seenByFc: Map<string, SyncMeta>;
  winningOverrides: Map<string, MappedSync>;
  duplicateCharts: number;
  duplicateSyncDocs: number;
}

async function dispatchDoc(
  coll: string,
  doc: MongoDoc,
  pipes: Pipes,
  scrubPii: boolean,
  deferredAuth: DeferredAuthItem[],
  routingDocs: MongoDoc[],
  scoreDigest: StreamingUserScoresDigest,
  syncDedup: SyncDedupState,
): Promise<void> {
  if (coll === 'userentities') {
    await pipes.users.writeLine(mapUserLine(doc, scrubPii));
    return;
  }
  if (coll === 'auth_sessions' || coll === 'passkey_credentials') {
    deferredAuth.push({ coll, doc });
    return;
  }
  if (coll === 'dxnet_routing_control') {
    routingDocs.push(doc);
    return;
  }
  if (coll === 'syncs') {
    const mapped = mapSyncLines(doc);
    syncDedup.duplicateCharts += mapped.duplicateCharts;
    const fc = mapped.state.friendCode;
    const meta: SyncMeta = {
      scoreVersion: mapped.state.scoreVersion ?? 0,
      updatedAtMs: mapped.state.updatedAt?.getTime() ?? 0,
    };
    const prev = syncDedup.seenByFc.get(fc);
    if (prev) {
      syncDedup.duplicateSyncDocs += 1;
      if (
        meta.updatedAtMs > prev.updatedAtMs ||
        (meta.updatedAtMs === prev.updatedAtMs &&
          meta.scoreVersion > prev.scoreVersion)
      ) {
        syncDedup.seenByFc.set(fc, meta);
        syncDedup.winningOverrides.set(fc, mapped);
      }
      return;
    }
    syncDedup.seenByFc.set(fc, meta);
    await pipes.sync_states.writeLine(mapped.stateLine);
    for (const sc of mapped.scores) {
      scoreDigest.add(sc);
    }
    for (const line of mapped.scoreLines) {
      await pipes.user_scores.writeLine(line);
    }
    return;
  }
  if (coll === 'score_changes') {
    await pipes.score_changes.writeLine(mapScoreChangeLine(doc));
    return;
  }
  const mapper = SMALL_COLLECTION_MAPPERS[coll];
  if (mapper) {
    const { table, line } = mapper(doc, scrubPii);
    await pipes[table].writeLine(line);
  }
}

export async function applyWinningSyncOverrides(
  pool: Pool,
  overrides: Map<
    string,
    {
      state: ReturnType<typeof mapSyncLines>['state'];
      scores: ReturnType<typeof mapSyncLines>['scores'];
    }
  >,
  scoreDigest: StreamingUserScoresDigest,
): Promise<void> {
  if (overrides.size === 0) {
    return;
  }
  const db = drizzle(pool, { schema: pgSchema });
  for (const [fc, winner] of overrides.entries()) {
    const { rows: oldScores } = await pool.query<{
      friend_code: string;
      music_id: string;
      chart_index: number;
      score: string | null;
      dx_score: string | null;
      fc: string | null;
      fs: string | null;
    }>(
      `SELECT friend_code, music_id, chart_index, score, dx_score, fc, fs
         FROM user_scores WHERE friend_code = $1`,
      [fc],
    );
    for (const old of oldScores) {
      scoreDigest.remove({
        friendCode: old.friend_code,
        musicId: old.music_id,
        chartIndex: old.chart_index,
        score: old.score,
        dxScore: old.dx_score,
        fc: old.fc,
        fs: old.fs,
      });
    }
    await pool.query(`DELETE FROM user_scores WHERE friend_code = $1`, [fc]);
    await pool.query(`DELETE FROM sync_states WHERE friend_code = $1`, [fc]);
    await db.insert(pgSchema.syncStates).values(winner.state);
    for (let i = 0; i < winner.scores.length; i += 500) {
      await db
        .insert(pgSchema.userScores)
        .values(winner.scores.slice(i, i + 500));
    }
    for (const sc of winner.scores) {
      scoreDigest.add(sc);
    }
  }
}

async function flushDeferredAuthAndRouting(
  pool: Pool,
  pipes: Pipes,
  deferredAuth: DeferredAuthItem[],
  routingDocs: MongoDoc[],
  scrubPii: boolean,
): Promise<{ auth_sessions: number; passkey_credentials: number }> {
  await pipes.users.close();
  const { rows: knownUsers } = await pool.query<{ id: string }>(
    `SELECT id FROM users`,
  );
  const userIdSet = new Set(knownUsers.map((r) => r.id));
  const skippedOrphans = { auth_sessions: 0, passkey_credentials: 0 };

  for (const item of deferredAuth) {
    if (item.coll === 'auth_sessions') {
      const mapped = mapAuthSessionLine(item.doc, scrubPii);
      if (userIdSet.has(mapped.userId)) {
        await pipes.auth_sessions.writeLine(mapped.line);
      } else {
        skippedOrphans.auth_sessions += 1;
      }
    } else {
      const mapped = mapPasskeyLine(item.doc, scrubPii);
      if (userIdSet.has(mapped.userId)) {
        await pipes.passkey_credentials.writeLine(mapped.line);
      } else {
        skippedOrphans.passkey_credentials += 1;
      }
    }
  }
  await Promise.all(Object.values(pipes).map((pipe) => pipe.close()));

  for (const r of routingDocs) {
    await pool.query(
      `INSERT INTO dxnet_routing_control (key, epoch, bot_allowlist, enabled_claim_flows, claim_canary_by_flow)
       VALUES ('singleton', $1, $2, $3, $4::jsonb)
       ON CONFLICT (key) DO UPDATE SET
         epoch = EXCLUDED.epoch,
         bot_allowlist = EXCLUDED.bot_allowlist,
         enabled_claim_flows = EXCLUDED.enabled_claim_flows,
         claim_canary_by_flow = EXCLUDED.claim_canary_by_flow`,
      [
        Number(r.epoch ?? 0),
        Array.isArray(r.botAllowlist)
          ? (r.botAllowlist as unknown[]).map(String)
          : null,
        Array.isArray(r.enabledClaimFlows)
          ? (r.enabledClaimFlows as unknown[]).map(String)
          : [],
        JSON.stringify(jsonClean(r.claimCanaryByFlow ?? {})),
      ],
    );
  }
  return skippedOrphans;
}

async function computePgDigest(pool: Pool): Promise<string> {
  const { rows } = await pool.query<{ cnt: string; hi: string; lo: string }>(`
    SELECT count(*)::text AS cnt,
           lpad(to_hex(COALESCE(bit_xor(('x' || substr(h, 1, 16))::bit(64)::bigint), 0)), 16, '0') AS hi,
           lpad(to_hex(COALESCE(bit_xor(('x' || substr(h, 17, 16))::bit(64)::bigint), 0)), 16, '0') AS lo
      FROM (
        SELECT md5(
          friend_code || '|' || music_id || '|' || chart_index::text || '|' ||
          coalesce(score, '') || '|' || coalesce(dx_score, '') || '|' ||
          coalesce(fc, '') || '|' || coalesce(fs, '')
        ) AS h
        FROM user_scores
      ) t
  `);
  return `${rows[0].cnt}:${rows[0].hi}${rows[0].lo}`;
}

async function collectFootprint(pool: Pool) {
  const { rows: dbSizeRows } = await pool.query<{
    size_pretty: string;
    size_mb: string;
  }>(`
    SELECT pg_size_pretty(pg_database_size(current_database())) AS size_pretty,
           round(pg_database_size(current_database()) / 1048576.0, 1)::text AS size_mb
  `);
  const { rows: topTables } = await pool.query<{
    table_name: string;
    total_mb: string;
    table_mb: string;
    index_mb: string;
    est_rows: string;
  }>(`
    SELECT c.relname AS table_name,
           round(pg_total_relation_size(c.oid) / 1048576.0, 1)::text AS total_mb,
           round(pg_relation_size(c.oid) / 1048576.0, 1)::text AS table_mb,
           round(pg_indexes_size(c.oid) / 1048576.0, 1)::text AS index_mb,
           c.reltuples::bigint::text AS est_rows
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'r'
     ORDER BY pg_total_relation_size(c.oid) DESC
     LIMIT 15
  `);
  return {
    dbSizePretty: dbSizeRows[0]?.size_pretty,
    dbSizeMB: Number(dbSizeRows[0]?.size_mb ?? 0),
    topTables,
  };
}

export async function runBulkArchiveLoad(options: BulkLoadOptions) {
  const started = Date.now();
  const psqlBin = resolvePsqlBin(options.psqlBin);
  const scrubPii = options.scrubPii ?? false;
  const deferIndexes = options.deferIndexes ?? true;
  const pool = new Pool({ connectionString: options.pgUrl, max: 6 });
  const pipes = makePipes(psqlBin, options.pgUrl);
  let indexesDropped = false;
  let indexesRebuilt = false;

  try {
    await prepareDatabase(pool, options.truncate ?? false, deferIndexes);
    indexesDropped = deferIndexes;
    const deferredAuth: DeferredAuthItem[] = [];
    const routingDocs: MongoDoc[] = [];
    const scoreDigest = new StreamingUserScoresDigest();
    const syncDedup: SyncDedupState = {
      seenByFc: new Map(),
      winningOverrides: new Map(),
      duplicateCharts: 0,
      duplicateSyncDocs: 0,
    };

    const copyStart = Date.now();
    let seenDocs = 0;
    for await (const { collection, doc } of streamMongoArchive(
      options.archivePath,
    )) {
      await dispatchDoc(
        collection,
        doc,
        pipes,
        scrubPii,
        deferredAuth,
        routingDocs,
        scoreDigest,
        syncDedup,
      );
      seenDocs += 1;
      if (seenDocs % 500_000 === 0) {
        const sec = ((Date.now() - copyStart) / 1000).toFixed(1);
        console.log(
          `[bulk-load] ${seenDocs} mongo docs (${sec}s) | user_scores=${pipes.user_scores.rows} score_changes=${pipes.score_changes.rows}`,
        );
      }
    }

    const skippedOrphans = await flushDeferredAuthAndRouting(
      pool,
      pipes,
      deferredAuth,
      routingDocs,
      scrubPii,
    );
    await applyWinningSyncOverrides(
      pool,
      syncDedup.winningOverrides,
      scoreDigest,
    );

    const copyMs = Date.now() - copyStart;
    const idxStart = Date.now();
    if (deferIndexes) {
      await rebuildDeferredIndexes(pool);
      indexesRebuilt = true;
    }
    const indexBuildMs = Date.now() - idxStart;

    console.log('[bulk-load] running ANALYZE & computing PG bit_xor digest...');
    await pool.query('ANALYZE');
    const sourceUserScoresDigest = scoreDigest.digest();
    const pgUserScoresDigest = await computePgDigest(pool);
    const checksumMatch = sourceUserScoresDigest === pgUserScoresDigest;
    const footprint = await collectFootprint(pool);

    const loadedRows: Record<string, number> = {};
    let totalRows = 0;
    for (const [k, pipe] of Object.entries(pipes)) {
      loadedRows[k] = pipe.rows;
      totalRows += pipe.rows;
    }

    const totalMs = Date.now() - started;
    return {
      totalMs,
      copyMs,
      indexBuildMs,
      totalRows,
      skippedOrphans,
      duplicateSyncDocsDropped: syncDedup.duplicateSyncDocs,
      duplicateUserScoresDropped: syncDedup.duplicateCharts,
      sourceUserScoresDigest,
      pgUserScoresDigest,
      checksumMatch,
      copyRowsPerSec: Math.round(totalRows / Math.max(copyMs / 1000, 0.1)),
      endToEndRowsPerSec: Math.round(totalRows / Math.max(totalMs / 1000, 0.1)),
      loadedRows,
      ...footprint,
    };
  } finally {
    for (const pipe of Object.values(pipes)) {
      pipe.abort();
    }
    if (indexesDropped && !indexesRebuilt) {
      try {
        await rebuildDeferredIndexes(pool);
      } catch (err) {
        console.error('[bulk-load] failed to restore deferred indexes:', err);
      }
    }
    await pool.end();
  }
}

function parseCliArgs(argv: string[]): BulkLoadOptions {
  let archivePath = '';
  let pgUrl =
    process.env.DATABASE_URL ??
    'postgres://maimai:maimai-local-dev@127.0.0.1:55432/maimai_bench';
  let scrubPii = false;
  let truncate = false;
  let deferIndexes = true;

  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--archive') {
      archivePath = argv[++i];
    } else if (argv[i] === '--pg-url') {
      pgUrl = argv[++i];
    } else if (argv[i] === '--scrub-pii') {
      scrubPii = true;
    } else if (argv[i] === '--truncate') {
      truncate = true;
    } else if (argv[i] === '--no-defer-indexes') {
      deferIndexes = false;
    }
  }
  if (!archivePath) {
    console.error(
      'Usage: --archive <path.archive.gz> [--pg-url ...] [--scrub-pii] [--truncate]',
    );
    process.exit(1);
  }
  return { archivePath, pgUrl, scrubPii, truncate, deferIndexes };
}

if (require.main === module) {
  runBulkArchiveLoad(parseCliArgs(process.argv.slice(2)))
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      if (!report.checksumMatch) {
        console.error(
          `[bulk-load] checksum mismatch: source=${report.sourceUserScoresDigest} pg=${report.pgUserScoresDigest}`,
        );
        process.exit(1);
      }
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
