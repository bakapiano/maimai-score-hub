/**
 * High-throughput streaming MongoDB archive -> PostgreSQL 17 COPY bulk loader.
 *
 * Designed for:
 *   1. Production cutover benchmarking & rehearsal against full Server 5 backups
 *      (`~14.5k users`, `~13.85M user_scores`, `~9.11M score_changes`).
 *   2. Local `maimai_bench` staging with `--scrub-pii` so passwords/tokens are
 *      stripped on the fly before any row touches PostgreSQL.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { eq } from 'drizzle-orm';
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
import {
  assertNoUnappliedOplogMutations,
  type BulkLoadOptions,
  parseBulkCliArgs,
  preflightBulkArchiveLoad,
  resolveArchiveDatabase,
} from './bulk-copy-preflight';
import {
  collectBulkFootprint,
  computeBulkPgDigest,
  verifyBulkPgCounts,
} from './bulk-copy-verify';
import {
  acquireMigrationLifecycleLock,
  ALL_APP_PG_TABLES,
  assertEmptyDestinationTables,
  backfillSyncSourceReceipts,
  beginDestructiveReload,
  finalizeMigrationMarkers,
  markMigrationInProgress,
  type MigrationLifecycleLock,
  scrubMongoDoc,
  validateCompletePgUrl,
} from './migration-safety';
import {
  type ArchiveCompletionSummary,
  streamMongoArchive,
} from './mongo-archive-reader';
import { PsqlCopyPipe } from './psql-copy-pipe';
import {
  getSanitizationStats,
  jsonClean,
  type MongoDoc,
  resetSanitizationStats,
  shouldDuplicateSyncWin,
  StreamingUserScoresDigest,
  type SyncWinnerMeta,
} from './transform';

export {
  type BulkLoadOptions,
  parseBulkCliArgs,
  preflightBulkArchiveLoad,
  PsqlCopyPipe,
  resolveArchiveDatabase,
};

const EPHEMERAL_QUEUE_COLLECTIONS = new Set([
  'jobs',
  'sdgb_jobs',
  'prober_export_jobs',
  'auto_update_tasks',
]);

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

async function dropDeferredIndexesAtomically(pool: Pool): Promise<void> {
  // Drop all deferred indexes inside ONE transaction so a mid-drop error can
  // never leave a silently missing index outside recovery tracking (A-R2-18).
  const client = await pool.connect();
  let destroyClient = false;
  try {
    await client.query('BEGIN');
    await client.query(
      `DROP INDEX IF EXISTS user_scores_chart_achievement_idx`,
    );
    await client.query(
      `DROP INDEX IF EXISTS score_changes_friend_timeline_idx`,
    );
    await client.query(
      `DROP INDEX IF EXISTS score_changes_friend_legacy_timeline_idx`,
    );
    await client.query(`DROP INDEX IF EXISTS score_changes_friend_chart_idx`);
    await client.query(
      `DROP INDEX IF EXISTS score_changes_daily_changed_users_idx`,
    );
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      destroyClient = true;
    }
    throw error;
  } finally {
    client.release(destroyClient);
  }
}

async function prepareDatabase(
  pool: Pool,
  lifecycleLock: MigrationLifecycleLock,
  options: { truncate: boolean; deferIndexes: boolean },
): Promise<{ scoreChangesPartitions: string[]; indexesDropped: boolean }> {
  await runPgMigrations(pool);
  const partRes = await ensureScoreChangePartitions(pool, {
    from: new Date('2025-11-01T00:00:00Z'),
    to: new Date('2027-06-01T00:00:00Z'),
  });
  if (options.truncate) {
    // Atomically clear stale cutover/bootstrap markers, set runId-owned in-progress fence, and TRUNCATE.
    await beginDestructiveReload(
      lifecycleLock.client,
      ALL_APP_PG_TABLES,
      'archive-copy',
      lifecycleLock.runId,
    );
  } else {
    // A-R3-07 / A-R4-06: Always enforce empty destination under lock before marker or index drops.
    await assertEmptyDestinationTables(lifecycleLock.client);
    await markMigrationInProgress(
      lifecycleLock.client,
      'archive-copy',
      lifecycleLock.runId,
    );
  }
  let indexesDropped = false;
  if (options.deferIndexes) {
    await dropDeferredIndexesAtomically(pool);
    indexesDropped = true;
  }
  return {
    scoreChangesPartitions: [...partRes.existing, ...partRes.created].sort(),
    indexesDropped,
  };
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
    CREATE INDEX IF NOT EXISTS "score_changes_friend_legacy_timeline_idx"
      ON "score_changes" USING btree ("friend_code", "observed_at" DESC NULLS LAST, "legacy_object_id" DESC NULLS LAST)
      WHERE legacy_object_id IS NOT NULL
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

type MappedSync = ReturnType<typeof mapSyncLines>;

interface SyncDedupState {
  seenByFc: Map<string, SyncWinnerMeta>;
  winningOverrides: Map<string, MappedSync>;
  duplicateCharts: number;
  duplicateSyncDocs: number;
  rejectedCharts: number;
  rejectedChartSamples: string[];
  rejectedScoreChanges: number;
  rejectedScoreChangeSamples: string[];
}

async function dispatchDoc(
  coll: string,
  doc: MongoDoc,
  pipes: Pipes,
  options: { scrubPii: boolean; skipEphemeralQueues: boolean },
  deferredAuth: DeferredAuthItem[],
  routingDocs: MongoDoc[],
  scoreDigest: StreamingUserScoresDigest,
  syncDedup: SyncDedupState,
  sourceCounts: Record<string, number>,
  skippedEphemeralQueues: Record<string, number>,
): Promise<void> {
  sourceCounts[coll] = (sourceCounts[coll] ?? 0) + 1;
  if (options.skipEphemeralQueues && EPHEMERAL_QUEUE_COLLECTIONS.has(coll)) {
    skippedEphemeralQueues[coll] = (skippedEphemeralQueues[coll] ?? 0) + 1;
    return;
  }
  const safeDoc = scrubMongoDoc(coll, doc, options.scrubPii);
  if (coll === 'userentities') {
    await pipes.users.writeLine(mapUserLine(safeDoc, options.scrubPii));
    return;
  }
  if (coll === 'auth_sessions' || coll === 'passkey_credentials') {
    deferredAuth.push({ coll, doc: safeDoc });
    return;
  }
  if (coll === 'dxnet_routing_control') {
    routingDocs.push(safeDoc);
    return;
  }
  if (coll === 'syncs') {
    const mapped = mapSyncLines(safeDoc);
    syncDedup.duplicateCharts += mapped.duplicateCharts;
    syncDedup.rejectedCharts += mapped.rejectedCharts;
    for (const sample of mapped.rejectedChartSamples) {
      if (syncDedup.rejectedChartSamples.length < 20) {
        syncDedup.rejectedChartSamples.push(sample);
      }
    }
    const fc = mapped.state.friendCode;
    const prev = syncDedup.seenByFc.get(fc);
    if (prev) {
      syncDedup.duplicateSyncDocs += 1;
      if (shouldDuplicateSyncWin(mapped.sourceMeta, prev)) {
        syncDedup.seenByFc.set(fc, mapped.sourceMeta);
        syncDedup.winningOverrides.set(fc, mapped);
      }
      return;
    }
    syncDedup.seenByFc.set(fc, mapped.sourceMeta);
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
    const mapped = mapScoreChangeLine(safeDoc);
    if (!mapped.ok) {
      syncDedup.rejectedScoreChanges += 1;
      if (syncDedup.rejectedScoreChangeSamples.length < 20) {
        syncDedup.rejectedScoreChangeSamples.push(mapped.reason);
      }
      return;
    }
    await pipes.score_changes.writeLine(mapped.line);
    return;
  }
  const mapper = SMALL_COLLECTION_MAPPERS[coll];
  if (mapper) {
    const { table, line } = mapper(safeDoc, options.scrubPii);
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
  for (const [fc, winner] of overrides.entries()) {
    // Wrap per-friendCode replacement in a single ACID transaction on a
    // dedicated client and mutate `scoreDigest` ONLY after COMMIT (A07).
    const client = await pool.connect();
    let destroyClient = false;
    let oldScores: Array<{
      friendCode: string;
      musicId: string;
      chartIndex: number;
      score: string | null;
      dxScore: string | null;
      fc: string | null;
      fs: string | null;
    }> = [];
    try {
      await client.query('BEGIN');
      const tx = drizzle(client, { schema: pgSchema });
      const { rows } = await client.query<{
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
      oldScores = rows.map((r) => ({
        friendCode: r.friend_code,
        musicId: r.music_id,
        chartIndex: r.chart_index,
        score: r.score,
        dxScore: r.dx_score,
        fc: r.fc,
        fs: r.fs,
      }));
      await tx
        .delete(pgSchema.userScores)
        .where(eq(pgSchema.userScores.friendCode, fc));
      await tx
        .delete(pgSchema.syncStates)
        .where(eq(pgSchema.syncStates.friendCode, fc));
      await tx.insert(pgSchema.syncStates).values(winner.state);
      for (let i = 0; i < winner.scores.length; i += 500) {
        await tx
          .insert(pgSchema.userScores)
          .values(winner.scores.slice(i, i + 500));
      }
      await client.query('COMMIT');
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        destroyClient = true;
      }
      throw error;
    } finally {
      client.release(destroyClient);
    }

    for (const old of oldScores) {
      scoreDigest.remove(old);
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
          : ['manual_update', 'qr_identity'],
        JSON.stringify(jsonClean(r.claimCanaryByFlow ?? {})),
      ],
    );
  }
  return skippedOrphans;
}

function assertNoUnexpectedRejections(
  syncDedup: SyncDedupState,
  allowRejectedCharts: boolean,
): void {
  const totalRejected =
    syncDedup.rejectedCharts + syncDedup.rejectedScoreChanges;
  if (totalRejected > 0 && !allowRejectedCharts) {
    const samples = [
      ...syncDedup.rejectedChartSamples,
      ...syncDedup.rejectedScoreChangeSamples,
    ].slice(0, 20);
    throw new Error(
      `Archive migration rejected ${totalRejected} malformed chart/history entry(ies): ${samples.join('; ')}`,
    );
  }
}

function summarizePipeRows(pipes: Pipes): {
  loadedRows: Record<string, number>;
  totalRows: number;
} {
  const loadedRows: Record<string, number> = {};
  let totalRows = 0;
  for (const [k, pipe] of Object.entries(pipes)) {
    loadedRows[k] = pipe.rows;
    totalRows += pipe.rows;
  }
  return { loadedRows, totalRows };
}

async function finalizeBulkArchiveLoad(params: {
  pool: Pool;
  lifecycleLock: MigrationLifecycleLock;
  pipes: Pipes;
  options: BulkLoadOptions;
  targetDatabase: string;
  sourceDatabase: string;
  started: number;
  copyMs: number;
  indexBuildMs: number;
  scoreChangesPartitions: string[];
  sourceCounts: Record<string, number>;
  skippedOrphans: { auth_sessions: number; passkey_credentials: number };
  skippedEphemeralQueues: Record<string, number>;
  syncDedup: SyncDedupState;
  scoreDigest: StreamingUserScoresDigest;
}) {
  const {
    pool,
    lifecycleLock,
    pipes,
    options,
    targetDatabase,
    sourceDatabase,
    started,
    copyMs,
    indexBuildMs,
    scoreChangesPartitions,
    sourceCounts,
    skippedOrphans,
    skippedEphemeralQueues,
    syncDedup,
    scoreDigest,
  } = params;

  assertNoUnexpectedRejections(syncDedup, options.allowRejectedCharts ?? false);
  if (Object.keys(skippedEphemeralQueues).length > 0) {
    console.log(
      `[bulk-load] skipped ephemeral queues (--skip-ephemeral-queues): ${JSON.stringify(skippedEphemeralQueues)}`,
    );
  }
  const sanitization = getSanitizationStats();
  if (sanitization.stringsSanitized > 0 || sanitization.keysSanitized > 0) {
    console.log(
      `[bulk-load] sanitized invalid UTF-8/NUL values: ${JSON.stringify(sanitization)}`,
    );
  }

  console.log(
    '[bulk-load] backfilling sync_source_receipts, running ANALYZE, PG COUNT(*), and bit_xor digest...',
  );
  const receiptsCount = await backfillSyncSourceReceipts(pool);
  await pool.query('ANALYZE');
  const pgCounts = await verifyBulkPgCounts(
    pool,
    sourceCounts,
    skippedOrphans,
    skippedEphemeralQueues,
    syncDedup.duplicateSyncDocs,
    syncDedup.rejectedScoreChanges,
    scoreDigest.count,
  );
  pgCounts.sync_source_receipts = receiptsCount;
  const sourceUserScoresDigest = scoreDigest.digest();
  const pgUserScoresDigest = await computeBulkPgDigest(pool);
  const checksumMatch = sourceUserScoresDigest === pgUserScoresDigest;
  if (!checksumMatch) {
    throw new Error(
      `user_scores checksum mismatch: source=${sourceUserScoresDigest} pg=${pgUserScoresDigest}`,
    );
  }
  const cutoverMarkerWritten = await finalizeMigrationMarkers(
    lifecycleLock.client,
    {
      runId: lifecycleLock.runId,
      mode: 'archive-copy',
      recordCutover: options.recordCutover ?? false,
      scrubPii: options.scrubPii ?? false,
      allowEmptyCutover: options.allowEmptyCutover ?? false,
      sourceCounts,
      pgCounts,
      userScoresDigest: pgUserScoresDigest,
      receiptsCount,
      sourceDatabase,
      markDisposableE2eDb: options.markDisposableE2eDb ?? false,
      targetDatabase,
    },
  );
  const footprint = await collectBulkFootprint(pool);
  const { loadedRows, totalRows } = summarizePipeRows(pipes);
  sourceCounts.user_scores = scoreDigest.count;
  const totalMs = Date.now() - started;
  return {
    totalMs,
    copyMs,
    indexBuildMs,
    totalRows,
    sourceDatabase,
    receiptsCount,
    sourceCounts,
    pgCounts,
    scoreChangesPartitions,
    skippedOrphans,
    skippedEphemeralQueues,
    sanitization,
    duplicateSyncDocsDropped: syncDedup.duplicateSyncDocs,
    duplicateUserScoresDropped: syncDedup.duplicateCharts,
    rejectedCharts: syncDedup.rejectedCharts,
    rejectedScoreChanges: syncDedup.rejectedScoreChanges,
    sourceUserScoresDigest,
    pgUserScoresDigest,
    checksumMatch,
    cutoverMarkerWritten,
    copyRowsPerSec: Math.round(totalRows / Math.max(copyMs / 1000, 0.1)),
    endToEndRowsPerSec: Math.round(totalRows / Math.max(totalMs / 1000, 0.1)),
    loadedRows,
    ...footprint,
  };
}

async function streamArchiveIntoPipes(params: {
  options: BulkLoadOptions;
  sourceDatabase: string;
  pipes: Pipes;
  scrubPii: boolean;
  skipEphemeralQueues: boolean;
  deferredAuth: DeferredAuthItem[];
  routingDocs: MongoDoc[];
  scoreDigest: StreamingUserScoresDigest;
  syncDedup: SyncDedupState;
  sourceCounts: Record<string, number>;
  skippedEphemeralQueues: Record<string, number>;
}): Promise<number> {
  const copyStart = Date.now();
  let seenDocs = 0;
  let completionSummary: ArchiveCompletionSummary | null = null;
  for await (const { db, collection, doc } of streamMongoArchive(
    params.options.archivePath,
    {
      gzip: params.options.gzip,
      onComplete: (summary) => {
        completionSummary = summary;
      },
    },
  )) {
    if (db !== params.sourceDatabase) {
      continue;
    }
    await dispatchDoc(
      collection,
      doc,
      params.pipes,
      {
        scrubPii: params.scrubPii,
        skipEphemeralQueues: params.skipEphemeralQueues,
      },
      params.deferredAuth,
      params.routingDocs,
      params.scoreDigest,
      params.syncDedup,
      params.sourceCounts,
      params.skippedEphemeralQueues,
    );
    seenDocs += 1;
    if (seenDocs % 500_000 === 0) {
      const sec = ((Date.now() - copyStart) / 1000).toFixed(1);
      console.log(
        `[bulk-load] ${seenDocs} mongo docs (${sec}s) | user_scores=${params.pipes.user_scores.rows} score_changes=${params.pipes.score_changes.rows}`,
      );
    }
  }
  if (completionSummary) {
    assertNoUnappliedOplogMutations(completionSummary, params.sourceDatabase);
  }
  return Date.now() - copyStart;
}

export async function runBulkArchiveLoad(options: BulkLoadOptions) {
  const started = Date.now();
  resetSanitizationStats();
  validateCompletePgUrl(options.pgUrl, '--pg-url');
  const psqlBin = resolvePsqlBin(options.psqlBin);
  const scrubPii = options.scrubPii ?? false;
  const deferIndexes = options.deferIndexes ?? true;
  const skipEphemeralQueues = options.skipEphemeralQueues ?? false;
  const pool = new Pool({ connectionString: options.pgUrl, max: 6 });
  const pipes = makePipes(psqlBin, options.pgUrl);
  let lifecycleLock: MigrationLifecycleLock | null = null;
  let indexesDropped = false;
  let indexesRebuilt = false;
  let primaryError: Error | null = null;
  let restoreError: Error | null = null;
  let result: Awaited<ReturnType<typeof finalizeBulkArchiveLoad>> | undefined;

  try {
    const preflight = await preflightBulkArchiveLoad(options, psqlBin, pool);
    lifecycleLock = await acquireMigrationLifecycleLock(pool);
    const prep = await prepareDatabase(pool, lifecycleLock, {
      truncate: options.truncate ?? false,
      deferIndexes,
    });
    indexesDropped = prep.indexesDropped;

    const deferredAuth: DeferredAuthItem[] = [];
    const routingDocs: MongoDoc[] = [];
    const scoreDigest = new StreamingUserScoresDigest();
    const sourceCounts: Record<string, number> = {};
    const skippedEphemeralQueues: Record<string, number> = {};
    const syncDedup: SyncDedupState = {
      seenByFc: new Map(),
      winningOverrides: new Map(),
      duplicateCharts: 0,
      duplicateSyncDocs: 0,
      rejectedCharts: 0,
      rejectedChartSamples: [],
      rejectedScoreChanges: 0,
      rejectedScoreChangeSamples: [],
    };

    const copyMs = await streamArchiveIntoPipes({
      options,
      sourceDatabase: preflight.sourceDatabase,
      pipes,
      scrubPii,
      skipEphemeralQueues,
      deferredAuth,
      routingDocs,
      scoreDigest,
      syncDedup,
      sourceCounts,
      skippedEphemeralQueues,
    });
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

    const idxStart = Date.now();
    if (deferIndexes) {
      await rebuildDeferredIndexes(pool);
      indexesRebuilt = true;
    }
    const indexBuildMs = Date.now() - idxStart;

    result = await finalizeBulkArchiveLoad({
      pool,
      lifecycleLock,
      pipes,
      options,
      targetDatabase: preflight.database,
      sourceDatabase: preflight.sourceDatabase,
      started,
      copyMs,
      indexBuildMs,
      scoreChangesPartitions: prep.scoreChangesPartitions,
      sourceCounts,
      skippedOrphans,
      skippedEphemeralQueues,
      syncDedup,
      scoreDigest,
    });
  } catch (err) {
    primaryError = err instanceof Error ? err : new Error(String(err));
  } finally {
    for (const pipe of Object.values(pipes)) {
      pipe.abort();
    }
    if (indexesDropped && !indexesRebuilt) {
      try {
        await rebuildDeferredIndexes(pool);
      } catch (err) {
        restoreError = err instanceof Error ? err : new Error(String(err));
        console.error('[bulk-load] failed to restore deferred indexes:', err);
      }
    }
    if (lifecycleLock) {
      await lifecycleLock.release();
    }
    await pool.end();
  }

  if (restoreError) {
    throw primaryError
      ? new AggregateError(
          [primaryError, restoreError],
          'Bulk load failed and deferred index restoration also failed',
        )
      : restoreError;
  }
  if (primaryError) {
    throw primaryError;
  }
  return result!;
}

if (require.main === module) {
  runBulkArchiveLoad(parseBulkCliArgs(process.argv.slice(2)))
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
