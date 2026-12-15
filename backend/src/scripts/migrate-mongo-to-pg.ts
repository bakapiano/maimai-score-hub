/**
 * Streaming MongoDB -> PostgreSQL 17 migration & verification CLI.
 *
 * Constant-memory across 13.85M+ `user_scores` and 9.11M+ `score_changes`:
 *   - Streams collections one-by-one into bounded PG batches (or delegates
 *     `--from-mongo-archive` to `psql COPY` bulk streaming).
 *   - Enforces full preflight before any destructive `TRUNCATE`, clears stale
 *     cutover markers atomically, tracks actual `RETURNING` insert counts,
 *     backfills `sync_source_receipts`, verifies `user_scores` 128-bit MD5 XOR
 *     digest + per-table `COUNT(*)`, and writes the verified `mongo-to-pg-cutover`
 *     marker ONLY when explicitly requested (`--record-cutover`) on eligible
 *     non-scrubbed production sources (`archive-copy` | `live-mongo`).
 *
 * Modes:
 *   1. Sample JSONL(.gz):   --from-sample <path.jsonl.gz> [--pg-url ...] [--truncate --confirm-truncate]
 *   2. Mongodump archive:   --from-mongo-archive <path.archive.gz> [--mongo-db <db>] [--pg-url ...] [--truncate --confirm-truncate] [--record-cutover]
 *   3. Live MongoDB cursor: --mongo-uri mongodb://host/db [--mongo-db <db>] [--pg-url ...] [--truncate --confirm-truncate] [--record-cutover]
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

import { resolvePgConnectionUrl } from '../common/pg/pg.config';
import { runPgMigrations } from '../common/pg/pg-migrator';
import { pgSchema } from '../common/pg/schema';
import { ensureScoreChangePartitions } from '../common/pg/score-change-partitions';
import {
  applyWinningSyncOverrides,
  runBulkArchiveLoad,
} from './pg-migration/bulk-copy-loader';
import {
  type DocSource,
  openJsonlSource,
  openMongoSource,
  validateJsonlSource,
} from './pg-migration/doc-sources';
import {
  clampBatchSizeForTable,
  loadCoreAndCatalog,
  loadOpsTables,
  loadUsersAndAuth,
  type MigrationDb,
  streamInsertBatches,
} from './pg-migration/drizzle-loaders';
import {
  acquireMigrationLifecycleLock,
  ALL_APP_PG_TABLES,
  assertEmptyDestinationTables,
  backfillSyncSourceReceipts,
  beginDestructiveReload,
  finalizeMigrationMarkers,
  isSafeTestDatabaseName,
  markMigrationInProgress,
  type MigrationLifecycleLock,
  MONGO_TO_PG_CUTOVER_KEY,
  parseStrictCliFlags,
  scrubMongoDoc,
  validateCompletePgUrl,
  verifyConfirmedDestDatabase,
} from './pg-migration/migration-safety';
import {
  date,
  getSanitizationStats,
  parseScoreChange,
  resetSanitizationStats,
  shouldDuplicateSyncWin,
  splitSync,
  StreamingUserScoresDigest,
  type SyncWinnerMeta,
} from './pg-migration/transform';
import { computePgUserScoresDigest } from './pg-migration/transform-helpers';

export { computePgUserScoresDigest, MONGO_TO_PG_CUTOVER_KEY };

export const MAX_MIGRATE_BATCH_SIZE = 1000;

export interface MigrateOptions {
  fromSample?: string;
  fromMongoArchive?: string;
  mongoUri?: string;
  /** Explicit MongoDB database name (A-R2-05, A-R2-11). */
  sourceDatabase?: string;
  pgUrl: string;
  /** Optional explicit DB name verified against `current_database()` (A-R2-03). */
  confirmDb?: string;
  truncate?: boolean;
  /** Explicit confirmation required whenever `truncate` is true (A02). */
  confirmTruncate?: boolean;
  /** Explicit opt-in to record verified `mongo-to-pg-cutover` marker (A-R2-01). */
  recordCutover?: boolean;
  /** Allow recording cutover even if required tables are empty (tests only). */
  allowEmptyCutover?: boolean;
  /** Record `e2e-disposable-db` marker when targeting an allowlisted disposable E2E DB (A-R4-04). */
  markDisposableE2eDb?: boolean;
  /** Allow partial or empty test fixtures during preflight (tests only, A-R3-06). */
  allowEmptySource?: boolean;
  scrubPii?: boolean;
  batchSize?: number;
  /** Opt-in exclusion of the 4 ephemeral queue collections (A08). */
  skipEphemeralQueues?: boolean;
  /** Allow rejected malformed charts instead of failing verification (A10). */
  allowRejectedCharts?: boolean;
}

export interface MigrateReport {
  sourceCounts: Record<string, number>;
  pgCounts: Record<string, number>;
  receiptsCount: number;
  skippedOrphans: { auth_sessions: number; passkey_credentials: number };
  skippedEphemeralQueues: Record<string, number>;
  duplicateUserScoresDropped: number;
  rejectedCharts: number;
  rejectedScoreChanges: number;
  scoreChangesPartitions: string[];
  sourceUserScoresMd5: string;
  pgUserScoresMd5: string;
  checksumMatch: boolean;
  cutoverMarkerWritten: boolean;
  durationMs: number;
}

type Db = MigrationDb;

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

async function flushStrictSyncBuffers(
  db: Db,
  stateBuf: ReturnType<typeof splitSync>['state'][],
  scoreBuf: ReturnType<typeof splitSync>['scores'],
): Promise<void> {
  if (stateBuf.length > 0) {
    const ins = await db
      .insert(pgSchema.syncStates)
      .values(stateBuf)
      .onConflictDoNothing()
      .returning({ fc: pgSchema.syncStates.friendCode });
    if (ins.length !== stateBuf.length) {
      throw new Error(
        `Unexpected conflict drop inserting sync_states: attempted=${stateBuf.length} inserted=${ins.length}`,
      );
    }
  }
  if (scoreBuf.length > 0) {
    const ins = await db
      .insert(pgSchema.userScores)
      .values(scoreBuf)
      .onConflictDoNothing()
      .returning({ fc: pgSchema.userScores.friendCode });
    if (ins.length !== scoreBuf.length) {
      throw new Error(
        `Unexpected conflict drop inserting user_scores: attempted=${scoreBuf.length} inserted=${ins.length}`,
      );
    }
  }
}

async function loadSyncAndScoreChanges(
  pool: Pool,
  db: Db,
  src: DocSource,
  sourceCounts: Record<string, number>,
  batchSize: number,
  options: { allowRejectedCharts: boolean; scrubPii: boolean },
): Promise<{
  duplicateUserScoresDropped: number;
  rejectedCharts: number;
  rejectedScoreChanges: number;
  sourceUserScoresMd5: string;
  scoreChangesPartitions: string[];
}> {
  const digest = new StreamingUserScoresDigest();
  let syncsSeen = 0;
  let duplicateSyncDocsDropped = 0;
  let duplicateUserScoresDropped = 0;
  let rejectedCharts = 0;
  const rejectedChartSamples: string[] = [];
  const seenByFc = new Map<string, SyncWinnerMeta>();
  const winningOverrides = new Map<string, ReturnType<typeof splitSync>>();
  const stateBatchLimit = clampBatchSizeForTable(
    batchSize,
    pgSchema.syncStates,
  );
  const scoreBatchLimit = clampBatchSizeForTable(
    batchSize,
    pgSchema.userScores,
  );
  let stateBuf: ReturnType<typeof splitSync>['state'][] = [];
  let scoreBuf: ReturnType<typeof splitSync>['scores'] = [];

  for await (const rawDoc of src.streamCollection('syncs')) {
    const doc = scrubMongoDoc('syncs', rawDoc, options.scrubPii);
    syncsSeen += 1;
    const split = splitSync(doc);
    duplicateUserScoresDropped += split.duplicateCharts;
    rejectedCharts += split.rejectedCharts;
    for (const sample of split.rejectedChartSamples) {
      if (rejectedChartSamples.length < 20) {
        rejectedChartSamples.push(sample);
      }
    }
    const fc = split.state.friendCode;
    const prev = seenByFc.get(fc);
    if (prev) {
      duplicateSyncDocsDropped += 1;
      if (shouldDuplicateSyncWin(split.sourceMeta, prev)) {
        seenByFc.set(fc, split.sourceMeta);
        winningOverrides.set(fc, split);
      }
      continue;
    }
    seenByFc.set(fc, split.sourceMeta);
    stateBuf.push(split.state);
    for (const sc of split.scores) {
      digest.add(sc);
      scoreBuf.push(sc);
      if (scoreBuf.length >= scoreBatchLimit) {
        await flushStrictSyncBuffers(db, [], scoreBuf);
        scoreBuf = [];
      }
    }
    if (stateBuf.length >= stateBatchLimit) {
      await flushStrictSyncBuffers(db, stateBuf, []);
      stateBuf = [];
    }
  }
  await flushStrictSyncBuffers(db, stateBuf, scoreBuf);
  await applyWinningSyncOverrides(pool, winningOverrides, digest);
  if (rejectedCharts > 0 && !options.allowRejectedCharts) {
    throw new Error(
      `Migration rejected ${rejectedCharts} malformed chart(s): ${rejectedChartSamples.join('; ')}`,
    );
  }
  sourceCounts.syncs = syncsSeen - duplicateSyncDocsDropped;
  sourceCounts.user_scores = digest.count;

  const scoreChangesRes = await loadScoreChanges(
    pool,
    db,
    src,
    sourceCounts,
    batchSize,
    options,
  );
  return {
    duplicateUserScoresDropped,
    rejectedCharts,
    rejectedScoreChanges: scoreChangesRes.rejectedScoreChanges,
    sourceUserScoresMd5: digest.digest(),
    scoreChangesPartitions: scoreChangesRes.partitions,
  };
}

async function loadScoreChanges(
  pool: Pool,
  db: Db,
  src: DocSource,
  sourceCounts: Record<string, number>,
  batchSize: number,
  options: { allowRejectedCharts: boolean; scrubPii: boolean },
): Promise<{ partitions: string[]; rejectedScoreChanges: number }> {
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

  const rejectedSamples: string[] = [];
  const scRes = await streamInsertBatches(
    'score_changes',
    src.streamCollection('score_changes'),
    clampBatchSizeForTable(batchSize, pgSchema.scoreChanges),
    options.scrubPii,
    (doc) => {
      const parsed = parseScoreChange(doc);
      if (!parsed.ok) {
        if (rejectedSamples.length < 20) {
          rejectedSamples.push(parsed.reason);
        }
        return null;
      }
      return parsed.row;
    },
    async (c) => {
      const r = await db
        .insert(pgSchema.scoreChanges)
        .values(c)
        .onConflictDoNothing()
        .returning({ id: pgSchema.scoreChanges.id });
      return r.length;
    },
  );
  sourceCounts.score_changes = scRes.seen;
  if (scRes.skipped > 0 && !options.allowRejectedCharts) {
    throw new Error(
      `Migration rejected ${scRes.skipped} malformed score_changes entry(ies): ${rejectedSamples.join('; ')}`,
    );
  }
  return {
    partitions: [...partRes.existing, ...partRes.created].sort(),
    rejectedScoreChanges: scRes.skipped,
  };
}

const SOURCE_KEY_OVERRIDES: Record<string, string> = {
  users: 'userentities',
  sync_states: 'syncs',
};

function buildExpectedTableCounts(
  sourceCounts: Record<string, number>,
  skippedOrphans: { auth_sessions: number; passkey_credentials: number },
  skippedEphemeralQueues: Record<string, number>,
  rejectedScoreChanges: number,
): Record<string, number> {
  const expected: Record<string, number> = {};
  for (const table of PG_TABLES) {
    if (table === 'dxnet_routing_control') {
      expected[table] = 1;
      continue;
    }
    const srcKey = SOURCE_KEY_OVERRIDES[table] ?? table;
    let exp = sourceCounts[srcKey] ?? 0;
    if (table === 'score_changes') {
      exp -= rejectedScoreChanges;
    } else if (table === 'auth_sessions') {
      exp -= skippedOrphans.auth_sessions;
    } else if (table === 'passkey_credentials') {
      exp -= skippedOrphans.passkey_credentials;
    } else if (skippedEphemeralQueues[table]) {
      exp -= skippedEphemeralQueues[table];
    }
    expected[table] = exp;
  }
  return expected;
}

async function verifyLoadedData(
  pool: Pool,
  sourceCounts: Record<string, number>,
  skippedOrphans: { auth_sessions: number; passkey_credentials: number },
  skippedEphemeralQueues: Record<string, number>,
  rejectedScoreChanges: number,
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
    skippedEphemeralQueues,
    rejectedScoreChanges,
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

async function runArchiveMigrationMode(
  options: MigrateOptions,
): Promise<MigrateReport> {
  const bulk = await runBulkArchiveLoad({
    archivePath: options.fromMongoArchive!,
    sourceDatabase: options.sourceDatabase,
    pgUrl: options.pgUrl,
    confirmDb: options.confirmDb,
    scrubPii: options.scrubPii,
    truncate: options.truncate,
    confirmTruncate: options.confirmTruncate,
    recordCutover: options.recordCutover,
    allowEmptyCutover: options.allowEmptyCutover,
    markDisposableE2eDb: options.markDisposableE2eDb,
    allowEmptySource: options.allowEmptySource,
    skipEphemeralQueues: options.skipEphemeralQueues,
    allowRejectedCharts: options.allowRejectedCharts,
  });
  return {
    sourceCounts: bulk.sourceCounts,
    pgCounts: bulk.pgCounts,
    receiptsCount: bulk.receiptsCount,
    skippedOrphans: bulk.skippedOrphans,
    skippedEphemeralQueues: bulk.skippedEphemeralQueues,
    duplicateUserScoresDropped: bulk.duplicateUserScoresDropped,
    rejectedCharts: bulk.rejectedCharts,
    rejectedScoreChanges: bulk.rejectedScoreChanges,
    scoreChangesPartitions: bulk.scoreChangesPartitions,
    sourceUserScoresMd5: bulk.sourceUserScoresDigest,
    pgUserScoresMd5: bulk.pgUserScoresDigest,
    checksumMatch: bulk.checksumMatch,
    cutoverMarkerWritten: bulk.cutoverMarkerWritten,
    durationMs: bulk.totalMs,
  };
}

function assertAllowedDisposableTarget(
  mode: 'archive-copy' | 'sample-jsonl' | 'live-mongo',
  markDisposableE2eDb: boolean | undefined,
  dbName: string,
): void {
  if (
    (mode === 'sample-jsonl' || markDisposableE2eDb) &&
    !isSafeTestDatabaseName(dbName)
  ) {
    throw new Error(
      `Refusing ${mode === 'sample-jsonl' ? 'sample-jsonl import' : '--mark-disposable-e2e'} against non-test database '${dbName}'. Target an allowlisted test/e2e/sample database (e.g. maimai_migration_e2e, maimai_sample, maimai_test).`,
    );
  }
}

export function validateMigrationOptions(
  options: MigrateOptions,
): 'archive-copy' | 'sample-jsonl' | 'live-mongo' {
  validateCompletePgUrl(options.pgUrl, '--pg-url');
  const sources = [
    options.fromSample ? '--from-sample' : null,
    options.fromMongoArchive ? '--from-mongo-archive' : null,
    options.mongoUri ? '--mongo-uri' : null,
  ].filter((s): s is string => s !== null);
  if (sources.length === 0) {
    throw new Error(
      'Specify --from-sample <path>, --from-mongo-archive <path>, or --mongo-uri <uri>',
    );
  }
  if (sources.length > 1) {
    throw new Error(
      `Contradictory source options (${sources.join(', ')}): specify only one migration source`,
    );
  }
  if (
    options.batchSize !== undefined &&
    (!Number.isInteger(options.batchSize) ||
      options.batchSize < 1 ||
      options.batchSize > MAX_MIGRATE_BATCH_SIZE)
  ) {
    throw new Error(
      `Invalid --batch-size value: ${String(options.batchSize)} (expected integer between 1 and ${MAX_MIGRATE_BATCH_SIZE})`,
    );
  }
  const mode = options.fromMongoArchive
    ? 'archive-copy'
    : options.fromSample
      ? 'sample-jsonl'
      : 'live-mongo';
  const urlDb = decodeURIComponent(
    new URL(options.pgUrl).pathname.replace(/^\/+/, ''),
  );
  assertAllowedDisposableTarget(mode, options.markDisposableE2eDb, urlDb);
  if (options.recordCutover && options.markDisposableE2eDb) {
    throw new Error(
      'Refusing to combine --record-cutover with --mark-disposable-e2e',
    );
  }
  if (options.recordCutover && mode === 'sample-jsonl') {
    throw new Error(
      'Refusing --record-cutover: sample-jsonl mode is permanently ineligible for production cutover certification',
    );
  }
  if (options.recordCutover && options.scrubPii) {
    throw new Error(
      'Refusing --record-cutover: --scrub-pii imports cannot certify production cutover',
    );
  }
  if (options.truncate && !options.confirmTruncate) {
    throw new Error(
      'Refusing destructive --truncate without explicit confirmation (--confirm-truncate / confirmTruncate: true)',
    );
  }
  return mode;
}

async function prepareNonArchiveDestination(
  pool: Pool,
  lifecycleLock: MigrationLifecycleLock,
  mode: 'sample-jsonl' | 'live-mongo',
  options: MigrateOptions,
): Promise<void> {
  if (options.truncate) {
    await beginDestructiveReload(
      lifecycleLock.client,
      ALL_APP_PG_TABLES,
      mode,
      lifecycleLock.runId,
    );
    return;
  }
  await assertEmptyDestinationTables(lifecycleLock.client);
  await markMigrationInProgress(
    lifecycleLock.client,
    mode,
    lifecycleLock.runId,
  );
}

function logSanitizationIfAny(): void {
  const sanitization = getSanitizationStats();
  if (sanitization.stringsSanitized > 0 || sanitization.keysSanitized > 0) {
    console.log(
      `[migrate] sanitized invalid UTF-8/NUL values: ${JSON.stringify(sanitization)}`,
    );
  }
}

async function openValidatedNonArchiveSource(
  options: MigrateOptions,
): Promise<DocSource> {
  if (options.fromSample) {
    await validateJsonlSource(options.fromSample, {
      allowEmptySource: options.allowEmptySource,
    });
    return openJsonlSource(options.fromSample);
  }
  return openMongoSource(options.mongoUri!, {
    sourceDatabase: options.sourceDatabase,
    allowMissingCollections:
      options.allowEmptyCutover || options.allowEmptySource,
  });
}

export async function runMongoToPgMigration(
  options: MigrateOptions,
): Promise<MigrateReport> {
  // A-R3-10: Validate ALL option & cutover eligibility rules upfront BEFORE
  // opening pools, dispatching to archive mode, or truncating anything.
  const mode = validateMigrationOptions(options);
  if (mode === 'archive-copy') {
    return runArchiveMigrationMode(options);
  }

  const started = Date.now();
  resetSanitizationStats();
  const batchSize = options.batchSize ?? 500;
  const scrubPii = options.scrubPii ?? false;
  const src = await openValidatedNonArchiveSource(options);
  const pool = new Pool({ connectionString: options.pgUrl, max: 10 });
  const db = drizzle(pool, { schema: pgSchema });
  let lifecycleLock: MigrationLifecycleLock | null = null;

  try {
    const targetDatabase = await verifyConfirmedDestDatabase(
      pool,
      options.pgUrl,
      options.confirmDb,
    );
    assertAllowedDisposableTarget(
      mode,
      options.markDisposableE2eDb,
      targetDatabase,
    );
    await runPgMigrations(pool);
    lifecycleLock = await acquireMigrationLifecycleLock(pool);
    await prepareNonArchiveDestination(pool, lifecycleLock, mode, options);

    const sourceCounts: Record<string, number> = {};
    const skippedOrphans = await loadUsersAndAuth(
      pool,
      db,
      src,
      sourceCounts,
      batchSize,
      scrubPii,
    );
    await loadCoreAndCatalog(db, src, sourceCounts, batchSize, scrubPii);
    const syncRes = await loadSyncAndScoreChanges(
      pool,
      db,
      src,
      sourceCounts,
      batchSize,
      { allowRejectedCharts: options.allowRejectedCharts ?? false, scrubPii },
    );
    const skippedEphemeralQueues = await loadOpsTables(
      db,
      src,
      sourceCounts,
      batchSize,
      { skipEphemeralQueues: options.skipEphemeralQueues ?? false, scrubPii },
    );
    const receiptsCount = await backfillSyncSourceReceipts(pool);
    const verify = await verifyLoadedData(
      pool,
      sourceCounts,
      skippedOrphans,
      skippedEphemeralQueues,
      syncRes.rejectedScoreChanges,
    );
    verify.pgCounts.sync_source_receipts = receiptsCount;
    logSanitizationIfAny();
    const checksumMatch =
      syncRes.sourceUserScoresMd5 === verify.pgUserScoresMd5;
    if (!checksumMatch) {
      throw new Error(
        `user_scores checksum mismatch: source=${syncRes.sourceUserScoresMd5} pg=${verify.pgUserScoresMd5}`,
      );
    }

    const markDisposableE2eDb =
      options.markDisposableE2eDb ||
      (mode === 'sample-jsonl' && isSafeTestDatabaseName(targetDatabase));
    const cutoverMarkerWritten = await finalizeMigrationMarkers(
      lifecycleLock.client,
      {
        runId: lifecycleLock.runId,
        mode,
        recordCutover: options.recordCutover ?? false,
        scrubPii,
        allowEmptyCutover: options.allowEmptyCutover ?? false,
        sourceCounts,
        pgCounts: verify.pgCounts,
        userScoresDigest: verify.pgUserScoresMd5,
        receiptsCount,
        sourceDatabase: src.sourceDatabase,
        markDisposableE2eDb,
        targetDatabase,
      },
    );

    return {
      sourceCounts,
      pgCounts: verify.pgCounts,
      receiptsCount,
      skippedOrphans,
      skippedEphemeralQueues,
      duplicateUserScoresDropped: syncRes.duplicateUserScoresDropped,
      rejectedCharts: syncRes.rejectedCharts,
      rejectedScoreChanges: syncRes.rejectedScoreChanges,
      scoreChangesPartitions: syncRes.scoreChangesPartitions,
      sourceUserScoresMd5: syncRes.sourceUserScoresMd5,
      pgUserScoresMd5: verify.pgUserScoresMd5,
      checksumMatch,
      cutoverMarkerWritten,
      durationMs: Date.now() - started,
    };
  } finally {
    if (lifecycleLock) {
      await lifecycleLock.release();
    }
    await src.close();
    await pool.end();
  }
}

const MIGRATE_VALUE_FLAGS = new Set([
  '--from-sample',
  '--from-mongo-archive',
  '--mongo-uri',
  '--mongo-db',
  '--pg-url',
  '--confirm-db',
  '--batch-size',
]);

const MIGRATE_BOOL_FLAGS = new Set([
  '--truncate',
  '--confirm-truncate',
  '--record-cutover',
  '--allow-empty-cutover',
  '--mark-disposable-e2e',
  '--allow-empty-source',
  '--scrub-pii',
  '--skip-ephemeral-queues',
  '--allow-rejected-charts',
]);

export function parseMigrateArgs(argv: string[]): MigrateOptions {
  const parsed = parseStrictCliFlags(
    argv,
    MIGRATE_VALUE_FLAGS,
    MIGRATE_BOOL_FLAGS,
    { '--from-sample-dir': '--from-sample' },
  );
  const pgUrl =
    parsed.values.get('--pg-url') ??
    resolvePgConnectionUrl(process.env, {
      host: '127.0.0.1',
      port: 55432,
      database: 'maimai_web',
      user: 'maimai',
      password: 'maimai-local-dev',
    });
  const rawBatch = parsed.values.get('--batch-size');
  const batchSize = rawBatch !== undefined ? Number(rawBatch) : 500;
  if (
    !Number.isInteger(batchSize) ||
    batchSize < 1 ||
    batchSize > MAX_MIGRATE_BATCH_SIZE
  ) {
    throw new Error(
      `Invalid --batch-size value: '${rawBatch}' (expected integer between 1 and ${MAX_MIGRATE_BATCH_SIZE})`,
    );
  }
  const options: MigrateOptions = {
    fromSample: parsed.values.get('--from-sample'),
    fromMongoArchive: parsed.values.get('--from-mongo-archive'),
    mongoUri: parsed.values.get('--mongo-uri'),
    sourceDatabase: parsed.values.get('--mongo-db'),
    pgUrl,
    confirmDb: parsed.values.get('--confirm-db'),
    truncate: parsed.booleans.has('--truncate'),
    confirmTruncate: parsed.booleans.has('--confirm-truncate'),
    recordCutover: parsed.booleans.has('--record-cutover'),
    allowEmptyCutover: parsed.booleans.has('--allow-empty-cutover'),
    markDisposableE2eDb: parsed.booleans.has('--mark-disposable-e2e'),
    allowEmptySource: parsed.booleans.has('--allow-empty-source'),
    scrubPii: parsed.booleans.has('--scrub-pii'),
    skipEphemeralQueues: parsed.booleans.has('--skip-ephemeral-queues'),
    allowRejectedCharts: parsed.booleans.has('--allow-rejected-charts'),
    batchSize,
  };
  validateCompletePgUrl(options.pgUrl, '--pg-url');
  const sourceCount = [
    options.fromSample,
    options.fromMongoArchive,
    options.mongoUri,
  ].filter(Boolean).length;
  if (sourceCount > 1) {
    throw new Error(
      'Contradictory source CLI flags: specify only one of --from-sample, --from-mongo-archive, or --mongo-uri',
    );
  }
  return options;
}

if (require.main === module) {
  runMongoToPgMigration(parseMigrateArgs(process.argv.slice(2)))
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
