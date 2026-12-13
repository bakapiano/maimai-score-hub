/**
 * Streaming MongoDB -> PostgreSQL 17 migration & verification CLI.
 *
 * Constant-memory across 13.85M+ `user_scores` and 9.11M+ `score_changes`:
 *   - Streams collections one-by-one into bounded PG batches (or delegates
 *     `--from-mongo-archive` to `psql COPY` bulk streaming).
 *   - Verifies `user_scores` integrity via an O(1)-memory order-independent
 *     128-bit MD5 XOR digest matched against PostgreSQL's native `bit_xor`
 *     aggregate (never materializing 13.85M strings in V8 heap).
 *   - Verifies row counts across every migrated table (accounting for known
 *     duplicate-chart collapses and orphan FK skips on sessions/passkeys).
 *
 * Modes:
 *   1. Sample JSONL(.gz):   --from-sample <path.jsonl.gz> [--pg-url ...] [--truncate]
 *   2. Mongodump archive:   --from-mongo-archive <path.archive.gz> [--pg-url ...] [--truncate] [--scrub-pii]
 *   3. Live MongoDB cursor: --mongo-uri mongodb://... [--pg-url ...] [--truncate]
 */
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';

import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

import { runPgMigrations } from '../common/pg/pg-migrator';
import { pgSchema, type PgSchema } from '../common/pg/schema';
import { ensureScoreChangePartitions } from '../common/pg/score-change-partitions';
import {
  applyWinningSyncOverrides,
  runBulkArchiveLoad,
} from './pg-migration/bulk-copy-loader';
import {
  date,
  jsonClean,
  type MongoDoc,
  splitSync,
  StreamingUserScoresDigest,
  toAndroidAppRelease,
  toAndroidAppReleasePolicy,
  toAuthSession,
  toAutoUpdateProbeState,
  toAutoUpdateRun,
  toAutoUpdateTask,
  toBotStatus,
  toDailyProductMetrics,
  toJob,
  toMusic,
  toMusicAlias,
  toPasskey,
  toProberExportJob,
  toProberExportState,
  toQrLoginAttempt,
  toScoreChange,
  toSdgbJob,
  toStatsCardArtifact,
  toStatsCardShare,
  toUser,
} from './pg-migration/transform';

export interface MigrateOptions {
  fromSample?: string;
  fromMongoArchive?: string;
  mongoUri?: string;
  pgUrl: string;
  truncate?: boolean;
  scrubPii?: boolean;
  batchSize?: number;
}

export interface MigrateReport {
  sourceCounts: Record<string, number>;
  pgCounts: Record<string, number>;
  skippedOrphans: { auth_sessions: number; passkey_credentials: number };
  duplicateUserScoresDropped: number;
  scoreChangesPartitions: string[];
  sourceUserScoresMd5: string;
  pgUserScoresMd5: string;
  checksumMatch: boolean;
  durationMs: number;
}

type Db = NodePgDatabase<PgSchema>;

interface DocSource {
  streamCollection(name: string): AsyncIterable<MongoDoc>;
  close(): Promise<void>;
}

const PG_TABLES = [
  'users',
  'auth_sessions',
  'passkey_credentials',
  'qr_login_attempts',
  'musics',
  'music_aliases',
  'bot_statuses',
  'android_app_releases',
  'android_app_release_policies',
  'daily_product_metrics',
  'dxnet_routing_control',
  'stats_card_shares',
  'stats_card_artifacts',
  'sync_states',
  'user_scores',
  'score_changes',
  'jobs',
  'sdgb_jobs',
  'prober_export_jobs',
  'prober_export_states',
  'auto_update_tasks',
  'auto_update_probe_states',
  'auto_update_runs',
] as const;

function unwrapSingleEjsonKey(
  key: string,
  val: unknown,
): { matched: true; value: unknown } | { matched: false } {
  if (key === '$oid' && typeof val === 'string') {
    return { matched: true, value: val };
  }
  if (key === '$date') {
    if (typeof val === 'string' || typeof val === 'number') {
      return { matched: true, value: new Date(val) };
    }
    if (val && typeof val === 'object' && '$numberLong' in val) {
      return {
        matched: true,
        value: new Date(Number((val as { $numberLong: string }).$numberLong)),
      };
    }
  }
  if (
    key === '$numberLong' ||
    key === '$numberInt' ||
    key === '$numberDouble'
  ) {
    return { matched: true, value: Number(val) };
  }
  if (key === '$binary' && val && typeof val === 'object') {
    const b64 = (val as { base64?: string }).base64;
    if (typeof b64 === 'string') {
      return { matched: true, value: Buffer.from(b64, 'base64') };
    }
  }
  return { matched: false };
}

function unwrapEjson(val: unknown): unknown {
  if (val === null || val === undefined || typeof val !== 'object') {
    return val;
  }
  if (Array.isArray(val)) {
    return val.map(unwrapEjson);
  }
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 1) {
    const unwrapped = unwrapSingleEjsonKey(keys[0], obj[keys[0]]);
    if (unwrapped.matched) {
      return unwrapped.value;
    }
  }
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    out[k] = unwrapEjson(obj[k]);
  }
  return out;
}

function resolveSampleFile(pathArg: string): string {
  if (!existsSync(pathArg)) {
    throw new Error(`Sample path not found: ${pathArg}`);
  }
  if (statSync(pathArg).isDirectory()) {
    const match = readdirSync(pathArg).find(
      (f) => f.endsWith('.jsonl.gz') || f.endsWith('.jsonl'),
    );
    if (!match) {
      throw new Error(`No .jsonl or .jsonl.gz sample found in ${pathArg}`);
    }
    return join(pathArg, match);
  }
  return pathArg;
}

function openJsonlSource(samplePath: string): DocSource {
  const file = resolveSampleFile(samplePath);
  return {
    async *streamCollection(target: string): AsyncGenerator<MongoDoc> {
      const raw = createReadStream(file);
      const stream = file.endsWith('.gz') ? raw.pipe(createGunzip()) : raw;
      const rl = createInterface({ input: stream, crlfDelay: Infinity });
      for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) {
          continue;
        }
        const parsed = JSON.parse(trimmed) as { c?: string; d?: unknown };
        if (parsed.c === target && parsed.d) {
          yield unwrapEjson(parsed.d) as MongoDoc;
        }
      }
    },
    async close() {
      // Nothing to close for file streams
    },
  };
}

async function openMongoSource(mongoUri: string): Promise<DocSource> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { MongoClient } = require('mongodb') as {
    MongoClient: new (uri: string) => {
      connect: () => Promise<void>;
      db: () => {
        collection: (name: string) => {
          find: (q: object) => AsyncIterable<MongoDoc>;
        };
        listCollections: () => {
          toArray: () => Promise<Array<{ name: string }>>;
        };
      };
      close: () => Promise<void>;
    };
  };
  const client = new MongoClient(mongoUri);
  await client.connect();
  const db = client.db();
  const existing = new Set(
    (await db.listCollections().toArray()).map((c) => c.name),
  );
  return {
    async *streamCollection(target: string): AsyncGenerator<MongoDoc> {
      if (!existing.has(target)) {
        return;
      }
      for await (const doc of db.collection(target).find({})) {
        yield doc;
      }
    },
    async close() {
      await client.close();
    },
  };
}

async function streamInsertBatches<T>(
  source: AsyncIterable<MongoDoc>,
  batchSize: number,
  mapFn: (doc: MongoDoc) => T | null,
  insertFn: (chunk: T[]) => Promise<void>,
): Promise<{ seen: number; inserted: number; skipped: number }> {
  let seen = 0;
  let inserted = 0;
  let skipped = 0;
  let buf: T[] = [];
  for await (const doc of source) {
    seen += 1;
    const mapped = mapFn(doc);
    if (mapped === null) {
      skipped += 1;
      continue;
    }
    buf.push(mapped);
    if (buf.length >= batchSize) {
      await insertFn(buf);
      inserted += buf.length;
      buf = [];
    }
  }
  if (buf.length > 0) {
    await insertFn(buf);
    inserted += buf.length;
  }
  return { seen, inserted, skipped };
}

async function loadUsersAndAuth(
  pool: Pool,
  db: Db,
  src: DocSource,
  sourceCounts: Record<string, number>,
  batchSize: number,
): Promise<{ auth_sessions: number; passkey_credentials: number }> {
  const uRes = await streamInsertBatches(
    src.streamCollection('userentities'),
    batchSize,
    toUser,
    async (chunk) => {
      await db.insert(pgSchema.users).values(chunk).onConflictDoNothing();
    },
  );
  sourceCounts.userentities = uRes.seen;

  // Populate knownUserIds strictly from rows actually committed in PG `users`
  const { rows: committedUsers } = await pool.query<{ id: string }>(
    `SELECT id FROM users`,
  );
  if (committedUsers.length !== uRes.seen) {
    throw new Error(
      `Unexpected user drops during migration: source=${uRes.seen} pg=${committedUsers.length}`,
    );
  }
  const knownUserIds = new Set(committedUsers.map((r) => r.id));

  const sessRes = await streamInsertBatches(
    src.streamCollection('auth_sessions'),
    batchSize,
    (doc) => {
      const r = toAuthSession(doc);
      return knownUserIds.has(r.userId) ? r : null;
    },
    async (chunk) => {
      await db
        .insert(pgSchema.authSessions)
        .values(chunk)
        .onConflictDoNothing();
    },
  );
  sourceCounts.auth_sessions = sessRes.seen;

  const pkRes = await streamInsertBatches(
    src.streamCollection('passkey_credentials'),
    batchSize,
    (doc) => {
      const r = toPasskey(doc);
      return knownUserIds.has(r.userId) ? r : null;
    },
    async (chunk) => {
      await db
        .insert(pgSchema.passkeyCredentials)
        .values(chunk)
        .onConflictDoNothing();
    },
  );
  sourceCounts.passkey_credentials = pkRes.seen;

  return { auth_sessions: sessRes.skipped, passkey_credentials: pkRes.skipped };
}

async function loadCoreAndCatalog(
  db: Db,
  src: DocSource,
  sourceCounts: Record<string, number>,
  batchSize: number,
): Promise<void> {
  const load = async <T>(
    coll: string,
    mapFn: (d: MongoDoc) => T,
    insertFn: (c: T[]) => Promise<void>,
  ) => {
    const res = await streamInsertBatches(
      src.streamCollection(coll),
      batchSize,
      mapFn,
      insertFn,
    );
    sourceCounts[coll] = res.seen;
  };

  await load('qr_login_attempts', toQrLoginAttempt, async (c) => {
    await db.insert(pgSchema.qrLoginAttempts).values(c).onConflictDoNothing();
  });
  await load('musics', toMusic, async (c) => {
    await db.insert(pgSchema.musics).values(c).onConflictDoNothing();
  });
  await load('music_aliases', toMusicAlias, async (c) => {
    await db.insert(pgSchema.musicAliases).values(c).onConflictDoNothing();
  });
  await load('bot_statuses', toBotStatus, async (c) => {
    await db.insert(pgSchema.botStatuses).values(c).onConflictDoNothing();
  });
  await load('android_app_releases', toAndroidAppRelease, async (c) => {
    await db
      .insert(pgSchema.androidAppReleases)
      .values(c)
      .onConflictDoNothing();
  });
  await load(
    'android_app_release_policies',
    toAndroidAppReleasePolicy,
    async (c) => {
      await db
        .insert(pgSchema.androidAppReleasePolicies)
        .values(c)
        .onConflictDoNothing();
    },
  );
  await load('daily_product_metrics', toDailyProductMetrics, async (c) => {
    await db
      .insert(pgSchema.dailyProductMetrics)
      .values(c)
      .onConflictDoNothing();
  });
  await load('stats_card_shares', toStatsCardShare, async (c) => {
    await db.insert(pgSchema.statsCardShares).values(c).onConflictDoNothing();
  });
  await load('stats_card_artifacts', toStatsCardArtifact, async (c) => {
    await db
      .insert(pgSchema.statsCardArtifacts)
      .values(c)
      .onConflictDoNothing();
  });

  type RoutingInsert = typeof pgSchema.dxnetRoutingControl.$inferInsert;
  let routingSeen = 0;
  for await (const r of src.streamCollection('dxnet_routing_control')) {
    routingSeen += 1;
    const enabledFlows = (
      Array.isArray(r.enabledClaimFlows)
        ? (r.enabledClaimFlows as unknown[]).map(String)
        : []
    ) as RoutingInsert['enabledClaimFlows'];
    const row: RoutingInsert = {
      key: 'singleton',
      epoch: Number(r.epoch ?? 0),
      botAllowlist: Array.isArray(r.botAllowlist)
        ? (r.botAllowlist as unknown[]).map(String)
        : null,
      enabledClaimFlows: enabledFlows,
      claimCanaryByFlow: jsonClean<{ manual_update?: string[] | null }>(
        r.claimCanaryByFlow ?? {},
      ),
    };
    await db
      .insert(pgSchema.dxnetRoutingControl)
      .values(row)
      .onConflictDoUpdate({
        target: pgSchema.dxnetRoutingControl.key,
        set: {
          epoch: row.epoch,
          botAllowlist: row.botAllowlist,
          enabledClaimFlows: row.enabledClaimFlows,
          claimCanaryByFlow: row.claimCanaryByFlow,
        },
      });
  }
  sourceCounts.dxnet_routing_control = routingSeen;
}

async function loadSyncAndScoreChanges(
  pool: Pool,
  db: Db,
  src: DocSource,
  sourceCounts: Record<string, number>,
  batchSize: number,
): Promise<{
  duplicateUserScoresDropped: number;
  sourceUserScoresMd5: string;
  scoreChangesPartitions: string[];
}> {
  const digest = new StreamingUserScoresDigest();
  let syncsSeen = 0;
  let duplicateSyncDocsDropped = 0;
  let duplicateUserScoresDropped = 0;
  const seenByFc = new Map<
    string,
    { scoreVersion: number; updatedAtMs: number }
  >();
  const winningOverrides = new Map<string, ReturnType<typeof splitSync>>();
  let stateBuf: ReturnType<typeof splitSync>['state'][] = [];
  let scoreBuf: ReturnType<typeof splitSync>['scores'] = [];

  for await (const doc of src.streamCollection('syncs')) {
    syncsSeen += 1;
    const split = splitSync(doc);
    duplicateUserScoresDropped += split.duplicateCharts;
    const fc = split.state.friendCode;
    const meta = {
      scoreVersion: split.state.scoreVersion ?? 0,
      updatedAtMs: split.state.updatedAt?.getTime() ?? 0,
    };
    const prev = seenByFc.get(fc);
    if (prev) {
      duplicateSyncDocsDropped += 1;
      if (
        meta.updatedAtMs > prev.updatedAtMs ||
        (meta.updatedAtMs === prev.updatedAtMs &&
          meta.scoreVersion > prev.scoreVersion)
      ) {
        seenByFc.set(fc, meta);
        winningOverrides.set(fc, split);
      }
      continue;
    }
    seenByFc.set(fc, meta);
    stateBuf.push(split.state);
    for (const sc of split.scores) {
      digest.add(sc);
      scoreBuf.push(sc);
      if (scoreBuf.length >= batchSize) {
        await db
          .insert(pgSchema.userScores)
          .values(scoreBuf)
          .onConflictDoNothing();
        scoreBuf = [];
      }
    }
    if (stateBuf.length >= batchSize) {
      await db
        .insert(pgSchema.syncStates)
        .values(stateBuf)
        .onConflictDoNothing();
      stateBuf = [];
    }
  }
  if (stateBuf.length > 0) {
    await db.insert(pgSchema.syncStates).values(stateBuf).onConflictDoNothing();
  }
  if (scoreBuf.length > 0) {
    await db.insert(pgSchema.userScores).values(scoreBuf).onConflictDoNothing();
  }
  await applyWinningSyncOverrides(pool, winningOverrides, digest);
  sourceCounts.syncs = syncsSeen - duplicateSyncDocsDropped;
  sourceCounts.user_scores = digest.count;

  const scoreChangesPartitions = await loadScoreChanges(
    pool,
    db,
    src,
    sourceCounts,
    batchSize,
  );
  return {
    duplicateUserScoresDropped,
    sourceUserScoresMd5: digest.digest(),
    scoreChangesPartitions,
  };
}

async function loadScoreChanges(
  pool: Pool,
  db: Db,
  src: DocSource,
  sourceCounts: Record<string, number>,
  batchSize: number,
): Promise<string[]> {
  // Ensure score_changes partitions span minObs .. max(maxObs, now + 3 months)
  let minObs: Date | undefined;
  let maxObs: Date | undefined;
  for await (const d of src.streamCollection('score_changes')) {
    const obs = date(d.observedAt) ?? date(d.createdAt);
    if (!obs) {
      continue;
    }
    if (!minObs || obs < minObs) {
      minObs = obs;
    }
    if (!maxObs || obs > maxObs) {
      maxObs = obs;
    }
  }
  const now = new Date();
  const horizon = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 3, 1),
  );
  const to = maxObs && maxObs > horizon ? maxObs : horizon;
  const partRes = await ensureScoreChangePartitions(pool, {
    from: minObs ?? now,
    to,
    monthsAhead: 3,
    now,
  });

  const scRes = await streamInsertBatches(
    src.streamCollection('score_changes'),
    batchSize,
    toScoreChange,
    async (c) => {
      await db.insert(pgSchema.scoreChanges).values(c).onConflictDoNothing();
    },
  );
  sourceCounts.score_changes = scRes.seen;
  return [...partRes.existing, ...partRes.created].sort();
}

async function loadOpsTables(
  db: Db,
  src: DocSource,
  sourceCounts: Record<string, number>,
  batchSize: number,
): Promise<void> {
  const load = async <T>(
    coll: string,
    mapFn: (d: MongoDoc) => T,
    insertFn: (c: T[]) => Promise<void>,
  ) => {
    const res = await streamInsertBatches(
      src.streamCollection(coll),
      batchSize,
      mapFn,
      insertFn,
    );
    sourceCounts[coll] = res.seen;
  };
  await load('jobs', toJob, async (c) => {
    await db.insert(pgSchema.jobs).values(c).onConflictDoNothing();
  });
  await load('sdgb_jobs', toSdgbJob, async (c) => {
    await db.insert(pgSchema.sdgbJobs).values(c).onConflictDoNothing();
  });
  await load('prober_export_jobs', toProberExportJob, async (c) => {
    await db.insert(pgSchema.proberExportJobs).values(c).onConflictDoNothing();
  });
  await load('prober_export_states', toProberExportState, async (c) => {
    await db
      .insert(pgSchema.proberExportStates)
      .values(c)
      .onConflictDoNothing();
  });
  await load('auto_update_tasks', toAutoUpdateTask, async (c) => {
    await db.insert(pgSchema.autoUpdateTasks).values(c).onConflictDoNothing();
  });
  await load('auto_update_probe_states', toAutoUpdateProbeState, async (c) => {
    await db
      .insert(pgSchema.autoUpdateProbeStates)
      .values(c)
      .onConflictDoNothing();
  });
  await load('auto_update_runs', toAutoUpdateRun, async (c) => {
    await db.insert(pgSchema.autoUpdateRuns).values(c).onConflictDoNothing();
  });
}

/** O(1)-memory single-pass PostgreSQL digest matching `StreamingUserScoresDigest`. */
export async function computePgUserScoresDigest(pool: Pool): Promise<string> {
  const { rows } = await pool.query<{
    cnt: string;
    hi: string;
    lo: string;
  }>(`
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
  const r = rows[0];
  return `${r.cnt}:${r.hi}${r.lo}`;
}

const SOURCE_KEY_OVERRIDES: Record<string, string> = {
  users: 'userentities',
  sync_states: 'syncs',
};

function buildExpectedTableCounts(
  sourceCounts: Record<string, number>,
  skippedOrphans: { auth_sessions: number; passkey_credentials: number },
): Record<string, number> {
  const expected: Record<string, number> = {};
  for (const table of PG_TABLES) {
    if (table === 'dxnet_routing_control') {
      continue;
    }
    const srcKey = SOURCE_KEY_OVERRIDES[table] ?? table;
    let exp = sourceCounts[srcKey] ?? 0;
    if (table === 'auth_sessions') {
      exp -= skippedOrphans.auth_sessions;
    } else if (table === 'passkey_credentials') {
      exp -= skippedOrphans.passkey_credentials;
    }
    expected[table] = exp;
  }
  return expected;
}

async function verifyLoadedData(
  pool: Pool,
  sourceCounts: Record<string, number>,
  skippedOrphans: { auth_sessions: number; passkey_credentials: number },
): Promise<{
  pgCounts: Record<string, number>;
  pgUserScoresMd5: string;
}> {
  const pgCounts: Record<string, number> = {};
  for (const table of PG_TABLES) {
    const { rows } = await pool.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM ${table}`,
    );
    pgCounts[table] = Number(rows[0].c);
  }
  const pgUserScoresMd5 = await computePgUserScoresDigest(pool);
  const expectedByTable = buildExpectedTableCounts(
    sourceCounts,
    skippedOrphans,
  );
  const mismatches = Object.entries(expectedByTable)
    .filter(([t, exp]) => pgCounts[t] !== exp)
    .map(([t, exp]) => `${t}: expected=${exp} actual=${pgCounts[t]}`);
  if (mismatches.length > 0) {
    throw new Error(`Migration row-count mismatch: ${mismatches.join(', ')}`);
  }

  await pool.query('ANALYZE');
  return { pgCounts, pgUserScoresMd5 };
}

export async function runMongoToPgMigration(
  options: MigrateOptions,
): Promise<MigrateReport> {
  if (options.fromMongoArchive) {
    const bulk = await runBulkArchiveLoad({
      archivePath: options.fromMongoArchive,
      pgUrl: options.pgUrl,
      scrubPii: options.scrubPii,
      truncate: options.truncate,
    });
    if (!bulk.checksumMatch) {
      throw new Error(
        `user_scores checksum mismatch: source=${bulk.sourceUserScoresDigest} pg=${bulk.pgUserScoresDigest}`,
      );
    }
    return {
      sourceCounts: bulk.loadedRows,
      pgCounts: bulk.loadedRows,
      skippedOrphans: bulk.skippedOrphans,
      duplicateUserScoresDropped: bulk.duplicateUserScoresDropped,
      scoreChangesPartitions: [],
      sourceUserScoresMd5: bulk.sourceUserScoresDigest,
      pgUserScoresMd5: bulk.pgUserScoresDigest,
      checksumMatch: bulk.checksumMatch,
      durationMs: bulk.totalMs,
    };
  }

  const started = Date.now();
  const batchSize = options.batchSize ?? 500;
  if (!options.fromSample && !options.mongoUri) {
    throw new Error(
      'Specify --from-sample <path>, --from-mongo-archive <path>, or --mongo-uri <uri>',
    );
  }

  const src = options.fromSample
    ? openJsonlSource(options.fromSample)
    : await openMongoSource(options.mongoUri!);
  const pool = new Pool({ connectionString: options.pgUrl, max: 10 });
  const db = drizzle(pool, { schema: pgSchema });

  try {
    await runPgMigrations(pool);
    if (options.truncate) {
      await pool.query(
        `TRUNCATE TABLE ${PG_TABLES.join(', ')} RESTART IDENTITY CASCADE`,
      );
    }

    const sourceCounts: Record<string, number> = {};
    const skippedOrphans = await loadUsersAndAuth(
      pool,
      db,
      src,
      sourceCounts,
      batchSize,
    );
    await loadCoreAndCatalog(db, src, sourceCounts, batchSize);
    const syncRes = await loadSyncAndScoreChanges(
      pool,
      db,
      src,
      sourceCounts,
      batchSize,
    );
    await loadOpsTables(db, src, sourceCounts, batchSize);
    const verify = await verifyLoadedData(pool, sourceCounts, skippedOrphans);

    const report: MigrateReport = {
      sourceCounts,
      pgCounts: verify.pgCounts,
      skippedOrphans,
      duplicateUserScoresDropped: syncRes.duplicateUserScoresDropped,
      scoreChangesPartitions: syncRes.scoreChangesPartitions,
      sourceUserScoresMd5: syncRes.sourceUserScoresMd5,
      pgUserScoresMd5: verify.pgUserScoresMd5,
      checksumMatch: syncRes.sourceUserScoresMd5 === verify.pgUserScoresMd5,
      durationMs: Date.now() - started,
    };
    if (!report.checksumMatch) {
      throw new Error(
        `user_scores checksum mismatch: source=${report.sourceUserScoresMd5} pg=${report.pgUserScoresMd5}`,
      );
    }
    return report;
  } finally {
    await src.close();
    await pool.end();
  }
}

function parseArgs(argv: string[]): MigrateOptions {
  let fromSample: string | undefined;
  let fromMongoArchive: string | undefined;
  let mongoUri: string | undefined;
  let pgUrl =
    process.env.DATABASE_URL ??
    process.env.PG_URL ??
    `postgres://${process.env.PG_USER ?? 'maimai'}:${encodeURIComponent(process.env.PG_PASSWORD ?? 'maimai-local-dev')}@${process.env.PG_HOST ?? '127.0.0.1'}:${process.env.PG_PORT ?? '55432'}/${process.env.PG_DB ?? 'maimai_web'}`;
  let truncate = false;
  let scrubPii = false;
  let batchSize = 500;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--from-sample' || arg === '--from-sample-dir') {
      fromSample = argv[++i];
    } else if (arg === '--from-mongo-archive') {
      fromMongoArchive = argv[++i];
    } else if (arg === '--mongo-uri') {
      mongoUri = argv[++i];
    } else if (arg === '--pg-url') {
      pgUrl = argv[++i];
    } else if (arg === '--truncate') {
      truncate = true;
    } else if (arg === '--scrub-pii') {
      scrubPii = true;
    } else if (arg === '--batch-size') {
      batchSize = Number(argv[++i]);
    }
  }
  return {
    fromSample,
    fromMongoArchive,
    mongoUri,
    pgUrl,
    truncate,
    scrubPii,
    batchSize,
  };
}

if (require.main === module) {
  runMongoToPgMigration(parseArgs(process.argv.slice(2)))
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
