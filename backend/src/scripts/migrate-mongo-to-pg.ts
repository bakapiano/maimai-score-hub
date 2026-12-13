/**
 * MongoDB -> PostgreSQL 17 migration & verification CLI.
 *
 * Modes:
 *   1. Sample mode (local rehearsal with anonymized JSONL / JSONL.GZ dump):
 *        npx ts-node -r tsconfig-paths/register src/scripts/migrate-mongo-to-pg.ts \
 *          --from-sample <path-to-sample.jsonl.gz> [--pg-url postgres://...] [--truncate]
 *   2. Live MongoDB mode (streaming cursor over MongoDB collections):
 *        npx ts-node -r tsconfig-paths/register src/scripts/migrate-mongo-to-pg.ts \
 *          --mongo-uri mongodb://... [--pg-url postgres://...] [--truncate]
 */
import { createHash } from 'node:crypto';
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
  date,
  jsonClean,
  type MongoDoc,
  splitSync,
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
  userScoresDigest,
} from './pg-migration/transform';

export interface MigrateOptions {
  fromSample?: string;
  mongoUri?: string;
  pgUrl: string;
  truncate?: boolean;
  batchSize?: number;
}

export interface MigrateReport {
  sourceCounts: Record<string, number>;
  pgCounts: Record<string, number>;
  duplicateUserScoresDropped: number;
  scoreChangesPartitions: string[];
  sourceUserScoresMd5: string;
  pgUserScoresMd5: string;
  checksumMatch: boolean;
  durationMs: number;
}

type Db = NodePgDatabase<PgSchema>;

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

async function readSampleByCollection(
  samplePath: string,
): Promise<Map<string, MongoDoc[]>> {
  const file = resolveSampleFile(samplePath);
  const raw = createReadStream(file);
  const stream = file.endsWith('.gz') ? raw.pipe(createGunzip()) : raw;
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  const byColl = new Map<string, MongoDoc[]>();
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) {
      continue;
    }
    const parsed = JSON.parse(trimmed) as { c?: string; d?: unknown };
    if (!parsed.c || parsed.c === '__meta' || !parsed.d) {
      continue;
    }
    const doc = unwrapEjson(parsed.d) as MongoDoc;
    const arr = byColl.get(parsed.c) ?? [];
    arr.push(doc);
    byColl.set(parsed.c, arr);
  }
  return byColl;
}

const MONGO_COLLECTIONS = [
  'userentities',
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
  'syncs',
  'score_changes',
  'jobs',
  'sdgb_jobs',
  'prober_export_jobs',
  'prober_export_states',
  'auto_update_tasks',
  'auto_update_probe_states',
  'auto_update_runs',
] as const;

async function readMongoByCollection(
  mongoUri: string,
): Promise<Map<string, MongoDoc[]>> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { MongoClient } = require('mongodb') as {
    MongoClient: new (uri: string) => {
      connect: () => Promise<void>;
      db: () => {
        collection: (name: string) => {
          find: (q: object) => { toArray: () => Promise<MongoDoc[]> };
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
  try {
    const db = client.db();
    const existing = new Set(
      (await db.listCollections().toArray()).map((c) => c.name),
    );
    const byColl = new Map<string, MongoDoc[]>();
    for (const name of MONGO_COLLECTIONS) {
      if (existing.has(name)) {
        byColl.set(name, await db.collection(name).find({}).toArray());
      }
    }
    return byColl;
  } finally {
    await client.close();
  }
}

async function insertBatches<T>(
  rows: T[],
  batchSize: number,
  fn: (chunk: T[]) => Promise<void>,
): Promise<void> {
  for (let i = 0; i < rows.length; i += batchSize) {
    await fn(rows.slice(i, i + batchSize));
  }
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

type GetDocs = (name: string) => MongoDoc[];

async function loadCoreTables(
  db: Db,
  get: GetDocs,
  batchSize: number,
): Promise<void> {
  const userRows = get('userentities').map(toUser);
  const knownUserIds = new Set(userRows.map((u) => u.id));
  await insertBatches(userRows, batchSize, async (chunk) => {
    await db.insert(pgSchema.users).values(chunk).onConflictDoNothing();
  });

  const sessions = get('auth_sessions')
    .map(toAuthSession)
    .filter((r) => knownUserIds.has(r.userId));
  await insertBatches(sessions, batchSize, async (chunk) => {
    await db.insert(pgSchema.authSessions).values(chunk).onConflictDoNothing();
  });

  const passkeys = get('passkey_credentials')
    .map(toPasskey)
    .filter((r) => knownUserIds.has(r.userId));
  await insertBatches(passkeys, batchSize, async (chunk) => {
    await db
      .insert(pgSchema.passkeyCredentials)
      .values(chunk)
      .onConflictDoNothing();
  });

  await insertBatches(
    get('qr_login_attempts').map(toQrLoginAttempt),
    batchSize,
    async (chunk) => {
      await db
        .insert(pgSchema.qrLoginAttempts)
        .values(chunk)
        .onConflictDoNothing();
    },
  );
  await insertBatches(get('musics').map(toMusic), batchSize, async (chunk) => {
    await db.insert(pgSchema.musics).values(chunk).onConflictDoNothing();
  });
  await insertBatches(
    get('music_aliases').map(toMusicAlias),
    batchSize,
    async (chunk) => {
      await db
        .insert(pgSchema.musicAliases)
        .values(chunk)
        .onConflictDoNothing();
    },
  );
  await insertBatches(
    get('bot_statuses').map(toBotStatus),
    batchSize,
    async (chunk) => {
      await db.insert(pgSchema.botStatuses).values(chunk).onConflictDoNothing();
    },
  );
  await insertBatches(
    get('android_app_releases').map(toAndroidAppRelease),
    batchSize,
    async (chunk) => {
      await db
        .insert(pgSchema.androidAppReleases)
        .values(chunk)
        .onConflictDoNothing();
    },
  );
  await insertBatches(
    get('android_app_release_policies').map(toAndroidAppReleasePolicy),
    batchSize,
    async (chunk) => {
      await db
        .insert(pgSchema.androidAppReleasePolicies)
        .values(chunk)
        .onConflictDoNothing();
    },
  );
  await insertBatches(
    get('daily_product_metrics').map(toDailyProductMetrics),
    batchSize,
    async (chunk) => {
      await db
        .insert(pgSchema.dailyProductMetrics)
        .values(chunk)
        .onConflictDoNothing();
    },
  );
  await loadRoutingAndStatsCards(db, get, batchSize);
}

async function loadRoutingAndStatsCards(
  db: Db,
  get: GetDocs,
  batchSize: number,
): Promise<void> {
  type RoutingInsert = typeof pgSchema.dxnetRoutingControl.$inferInsert;
  for (const r of get('dxnet_routing_control')) {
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

  await insertBatches(
    get('stats_card_shares').map(toStatsCardShare),
    batchSize,
    async (chunk) => {
      await db
        .insert(pgSchema.statsCardShares)
        .values(chunk)
        .onConflictDoNothing();
    },
  );
  await insertBatches(
    get('stats_card_artifacts').map(toStatsCardArtifact),
    batchSize,
    async (chunk) => {
      await db
        .insert(pgSchema.statsCardArtifacts)
        .values(chunk)
        .onConflictDoNothing();
    },
  );
}

async function loadSyncTables(
  db: Db,
  get: GetDocs,
  sourceCounts: Record<string, number>,
  batchSize: number,
): Promise<{
  duplicateUserScoresDropped: number;
  sourceUserScoresMd5: string;
}> {
  const syncStateRows: ReturnType<typeof splitSync>['state'][] = [];
  const allUserScores: ReturnType<typeof splitSync>['scores'] = [];
  let duplicateUserScoresDropped = 0;

  for (const s of get('syncs')) {
    const split = splitSync(s);
    syncStateRows.push(split.state);
    allUserScores.push(...split.scores);
    duplicateUserScoresDropped += split.duplicateCharts;
  }
  sourceCounts.user_scores = allUserScores.length;

  await insertBatches(syncStateRows, batchSize, async (chunk) => {
    await db.insert(pgSchema.syncStates).values(chunk).onConflictDoNothing();
  });
  await insertBatches(allUserScores, batchSize, async (chunk) => {
    await db.insert(pgSchema.userScores).values(chunk).onConflictDoNothing();
  });
  await insertBatches(
    get('score_changes').map(toScoreChange),
    batchSize,
    async (chunk) => {
      await db
        .insert(pgSchema.scoreChanges)
        .values(chunk)
        .onConflictDoNothing();
    },
  );

  return {
    duplicateUserScoresDropped,
    sourceUserScoresMd5: userScoresDigest(allUserScores),
  };
}

async function loadOpsTables(
  db: Db,
  get: GetDocs,
  batchSize: number,
): Promise<void> {
  await insertBatches(get('jobs').map(toJob), batchSize, async (chunk) => {
    await db.insert(pgSchema.jobs).values(chunk).onConflictDoNothing();
  });
  await insertBatches(
    get('sdgb_jobs').map(toSdgbJob),
    batchSize,
    async (chunk) => {
      await db.insert(pgSchema.sdgbJobs).values(chunk).onConflictDoNothing();
    },
  );
  await insertBatches(
    get('prober_export_jobs').map(toProberExportJob),
    batchSize,
    async (chunk) => {
      await db
        .insert(pgSchema.proberExportJobs)
        .values(chunk)
        .onConflictDoNothing();
    },
  );
  await insertBatches(
    get('prober_export_states').map(toProberExportState),
    batchSize,
    async (chunk) => {
      await db
        .insert(pgSchema.proberExportStates)
        .values(chunk)
        .onConflictDoNothing();
    },
  );
  await insertBatches(
    get('auto_update_tasks').map(toAutoUpdateTask),
    batchSize,
    async (chunk) => {
      await db
        .insert(pgSchema.autoUpdateTasks)
        .values(chunk)
        .onConflictDoNothing();
    },
  );
  await insertBatches(
    get('auto_update_probe_states').map(toAutoUpdateProbeState),
    batchSize,
    async (chunk) => {
      await db
        .insert(pgSchema.autoUpdateProbeStates)
        .values(chunk)
        .onConflictDoNothing();
    },
  );
  await insertBatches(
    get('auto_update_runs').map(toAutoUpdateRun),
    batchSize,
    async (chunk) => {
      await db
        .insert(pgSchema.autoUpdateRuns)
        .values(chunk)
        .onConflictDoNothing();
    },
  );
}

async function ensurePartitionsForData(
  pool: Pool,
  scoreChangeDocs: MongoDoc[],
): Promise<string[]> {
  let minObs: Date | undefined;
  let maxObs: Date | undefined;
  for (const d of scoreChangeDocs) {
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
  const partRes = await ensureScoreChangePartitions(pool, {
    from: minObs ?? now,
    to: maxObs && maxObs > now ? maxObs : undefined,
    monthsAhead: 3,
    now,
  });
  return [...partRes.existing, ...partRes.created].sort();
}

async function verifyLoadedData(pool: Pool): Promise<{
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
  const { rows: pgScoreRows } = await pool.query<{ line: string }>(`
    SELECT friend_code || '|' || music_id || '|' || chart_index::text || '|' ||
           coalesce(score, '') || '|' || coalesce(dx_score, '') || '|' ||
           coalesce(fc, '') || '|' || coalesce(fs, '') AS line
      FROM user_scores
  `);
  const pgUserScoresMd5 = createHash('md5')
    .update(
      pgScoreRows
        .map((r) => r.line)
        .sort()
        .join('\n'),
    )
    .digest('hex');
  await pool.query('ANALYZE');
  return { pgCounts, pgUserScoresMd5 };
}

export async function runMongoToPgMigration(
  options: MigrateOptions,
): Promise<MigrateReport> {
  const started = Date.now();
  const batchSize = options.batchSize ?? 500;
  if (!options.fromSample && !options.mongoUri) {
    throw new Error('Specify either --from-sample <path> or --mongo-uri <uri>');
  }

  const byColl = options.fromSample
    ? await readSampleByCollection(options.fromSample)
    : await readMongoByCollection(options.mongoUri!);

  const pool = new Pool({ connectionString: options.pgUrl, max: 10 });
  const db = drizzle(pool, { schema: pgSchema });

  try {
    await runPgMigrations(pool);
    const scoreChangesPartitions = await ensurePartitionsForData(
      pool,
      byColl.get('score_changes') ?? [],
    );

    if (options.truncate) {
      await pool.query(
        `TRUNCATE TABLE ${PG_TABLES.join(', ')} RESTART IDENTITY CASCADE`,
      );
    }

    const sourceCounts: Record<string, number> = {};
    const get: GetDocs = (name) => {
      const docs = byColl.get(name) ?? [];
      sourceCounts[name] = docs.length;
      return docs;
    };

    await loadCoreTables(db, get, batchSize);
    const syncRes = await loadSyncTables(db, get, sourceCounts, batchSize);
    await loadOpsTables(db, get, batchSize);
    const verify = await verifyLoadedData(pool);

    const report: MigrateReport = {
      sourceCounts,
      pgCounts: verify.pgCounts,
      duplicateUserScoresDropped: syncRes.duplicateUserScoresDropped,
      scoreChangesPartitions,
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
    await pool.end();
  }
}

function parseArgs(argv: string[]): MigrateOptions {
  let fromSample: string | undefined;
  let mongoUri: string | undefined;
  let pgUrl =
    process.env.DATABASE_URL ??
    process.env.PG_URL ??
    `postgres://${process.env.PG_USER ?? 'maimai'}:${encodeURIComponent(process.env.PG_PASSWORD ?? 'maimai-local-dev')}@${process.env.PG_HOST ?? '127.0.0.1'}:${process.env.PG_PORT ?? '55432'}/${process.env.PG_DB ?? 'maimai_web'}`;
  let truncate = false;
  let batchSize = 500;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--from-sample' || arg === '--from-sample-dir') {
      fromSample = argv[++i];
    } else if (arg === '--mongo-uri') {
      mongoUri = argv[++i];
    } else if (arg === '--pg-url') {
      pgUrl = argv[++i];
    } else if (arg === '--truncate') {
      truncate = true;
    } else if (arg === '--batch-size') {
      batchSize = Number(argv[++i]);
    }
  }
  return { fromSample, mongoUri, pgUrl, truncate, batchSize };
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
