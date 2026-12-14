/**
 * Drizzle streaming batch loaders for users/auth, core/catalog, and ops
 * tables, extracted from `migrate-mongo-to-pg.ts` to keep each module focused.
 */
import { getTableColumns, type Table } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';

import { pgSchema, type PgSchema } from '../../common/pg/schema';
import type { DocSource } from './doc-sources';
import { scrubMongoDoc } from './migration-safety';
import {
  jsonClean,
  type MongoDoc,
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
  toSdgbJob,
  toStatsCardArtifact,
  toStatsCardShare,
  toUser,
} from './transform';

export type MigrationDb = NodePgDatabase<PgSchema>;

/** Conservative bind-parameter ceiling safely under PostgreSQL's 65,535 wire limit (A-R4-07). */
export const MAX_PG_BIND_PARAMS = 60_000;

/** Clamps a batch size so `rows * columnCount <= MAX_PG_BIND_PARAMS` (A-R4-07). */
export function clampBatchSizeForTable(
  requestedBatchSize: number,
  table: Table,
): number {
  const colCount = Math.max(1, Object.keys(getTableColumns(table)).length);
  const tableMax = Math.max(1, Math.floor(MAX_PG_BIND_PARAMS / colCount));
  return Math.max(1, Math.min(Math.trunc(requestedBatchSize), tableMax));
}

export async function streamInsertBatches<T>(
  collection: string,
  source: AsyncIterable<MongoDoc>,
  batchSize: number,
  scrubPii: boolean,
  mapFn: (doc: MongoDoc) => T | null,
  insertFn: (chunk: T[]) => Promise<number>,
): Promise<{
  seen: number;
  attempted: number;
  inserted: number;
  skipped: number;
}> {
  let seen = 0;
  let attempted = 0;
  let inserted = 0;
  let skipped = 0;
  let buf: T[] = [];
  const flush = async () => {
    if (buf.length === 0) {
      return;
    }
    const chunk = buf;
    buf = [];
    attempted += chunk.length;
    const count = await insertFn(chunk);
    inserted += count;
    if (count !== chunk.length) {
      throw new Error(
        `Unexpected conflict drop inserting into '${collection}': attempted=${chunk.length}, inserted=${count}`,
      );
    }
  };
  for await (const doc of source) {
    seen += 1;
    const safeDoc = scrubMongoDoc(collection, doc, scrubPii);
    const mapped = mapFn(safeDoc);
    if (mapped === null) {
      skipped += 1;
      continue;
    }
    buf.push(mapped);
    if (buf.length >= batchSize) {
      await flush();
    }
  }
  await flush();
  return { seen, attempted, inserted, skipped };
}

export async function loadUsersAndAuth(
  pool: Pool,
  db: MigrationDb,
  src: DocSource,
  sourceCounts: Record<string, number>,
  batchSize: number,
  scrubPii: boolean,
): Promise<{ auth_sessions: number; passkey_credentials: number }> {
  const uRes = await streamInsertBatches(
    'userentities',
    src.streamCollection('userentities'),
    clampBatchSizeForTable(batchSize, pgSchema.users),
    scrubPii,
    toUser,
    async (chunk) =>
      (
        await db
          .insert(pgSchema.users)
          .values(chunk)
          .onConflictDoNothing()
          .returning({ id: pgSchema.users.id })
      ).length,
  );
  sourceCounts.userentities = uRes.seen;

  const { rows: committedUsers } = await pool.query<{ id: string }>(
    `SELECT id FROM users`,
  );
  const knownUserIds = new Set(committedUsers.map((r) => r.id));

  const sessRes = await streamInsertBatches(
    'auth_sessions',
    src.streamCollection('auth_sessions'),
    clampBatchSizeForTable(batchSize, pgSchema.authSessions),
    scrubPii,
    (doc) => {
      const r = toAuthSession(doc);
      return knownUserIds.has(r.userId) ? r : null;
    },
    async (chunk) =>
      (
        await db
          .insert(pgSchema.authSessions)
          .values(chunk)
          .onConflictDoNothing()
          .returning({ id: pgSchema.authSessions.id })
      ).length,
  );
  sourceCounts.auth_sessions = sessRes.seen;

  const pkRes = await streamInsertBatches(
    'passkey_credentials',
    src.streamCollection('passkey_credentials'),
    clampBatchSizeForTable(batchSize, pgSchema.passkeyCredentials),
    scrubPii,
    (doc) => {
      const r = toPasskey(doc);
      return knownUserIds.has(r.userId) ? r : null;
    },
    async (chunk) =>
      (
        await db
          .insert(pgSchema.passkeyCredentials)
          .values(chunk)
          .onConflictDoNothing()
          .returning({ id: pgSchema.passkeyCredentials.id })
      ).length,
  );
  sourceCounts.passkey_credentials = pkRes.seen;

  return { auth_sessions: sessRes.skipped, passkey_credentials: pkRes.skipped };
}

async function loadDxnetRoutingControl(
  db: MigrationDb,
  src: DocSource,
  scrubPii: boolean,
): Promise<number> {
  type RoutingInsert = typeof pgSchema.dxnetRoutingControl.$inferInsert;
  let routingSeen = 0;
  for await (const raw of src.streamCollection('dxnet_routing_control')) {
    const r = scrubMongoDoc('dxnet_routing_control', raw, scrubPii);
    routingSeen += 1;
    const enabledFlows = (
      Array.isArray(r.enabledClaimFlows)
        ? (r.enabledClaimFlows as unknown[]).map(String)
        : ['manual_update', 'qr_identity']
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
  return routingSeen;
}

function makeStrictInserter(db: MigrationDb) {
  return async <T extends object>(
    table: Parameters<MigrationDb['insert']>[0],
    chunk: T[],
  ): Promise<number> => {
    const rows = await db
      .insert(table)
      .values(chunk as never)
      .onConflictDoNothing()
      .returning();
    return rows.length;
  };
}

export async function loadCoreAndCatalog(
  db: MigrationDb,
  src: DocSource,
  sourceCounts: Record<string, number>,
  batchSize: number,
  scrubPii: boolean,
): Promise<void> {
  const strictInsert = makeStrictInserter(db);
  const load = async <T extends object>(
    coll: string,
    table: Parameters<MigrationDb['insert']>[0],
    mapFn: (d: MongoDoc) => T,
  ) => {
    const res = await streamInsertBatches(
      coll,
      src.streamCollection(coll),
      clampBatchSizeForTable(batchSize, table),
      scrubPii,
      mapFn,
      (chunk) => strictInsert(table, chunk),
    );
    sourceCounts[coll] = res.seen;
  };

  await load('qr_login_attempts', pgSchema.qrLoginAttempts, toQrLoginAttempt);
  await load('musics', pgSchema.musics, toMusic);
  await load('music_aliases', pgSchema.musicAliases, toMusicAlias);
  await load('bot_statuses', pgSchema.botStatuses, toBotStatus);
  await load(
    'android_app_releases',
    pgSchema.androidAppReleases,
    toAndroidAppRelease,
  );
  await load(
    'android_app_release_policies',
    pgSchema.androidAppReleasePolicies,
    toAndroidAppReleasePolicy,
  );
  await load(
    'daily_product_metrics',
    pgSchema.dailyProductMetrics,
    toDailyProductMetrics,
  );
  await load('stats_card_shares', pgSchema.statsCardShares, toStatsCardShare);
  await load(
    'stats_card_artifacts',
    pgSchema.statsCardArtifacts,
    toStatsCardArtifact,
  );
  sourceCounts.dxnet_routing_control = await loadDxnetRoutingControl(
    db,
    src,
    scrubPii,
  );
}

export async function loadOpsTables(
  db: MigrationDb,
  src: DocSource,
  sourceCounts: Record<string, number>,
  batchSize: number,
  options: { skipEphemeralQueues: boolean; scrubPii: boolean },
): Promise<Record<string, number>> {
  const skippedEphemeralQueues: Record<string, number> = {};
  const strictInsert = makeStrictInserter(db);
  const countSkipped = async (coll: string) => {
    let seen = 0;
    for await (const _doc of src.streamCollection(coll)) {
      void _doc;
      seen += 1;
    }
    sourceCounts[coll] = seen;
    if (seen > 0) {
      skippedEphemeralQueues[coll] = seen;
    }
  };
  const load = async <T extends object>(
    coll: string,
    table: Parameters<MigrationDb['insert']>[0],
    mapFn: (d: MongoDoc) => T,
  ) => {
    const res = await streamInsertBatches(
      coll,
      src.streamCollection(coll),
      clampBatchSizeForTable(batchSize, table),
      options.scrubPii,
      mapFn,
      (chunk) => strictInsert(table, chunk),
    );
    sourceCounts[coll] = res.seen;
  };
  if (options.skipEphemeralQueues) {
    for (const q of [
      'jobs',
      'sdgb_jobs',
      'prober_export_jobs',
      'auto_update_tasks',
    ]) {
      await countSkipped(q);
    }
  } else {
    await load('jobs', pgSchema.jobs, toJob);
    await load('sdgb_jobs', pgSchema.sdgbJobs, toSdgbJob);
    await load(
      'prober_export_jobs',
      pgSchema.proberExportJobs,
      toProberExportJob,
    );
    await load('auto_update_tasks', pgSchema.autoUpdateTasks, toAutoUpdateTask);
  }
  await load(
    'prober_export_states',
    pgSchema.proberExportStates,
    toProberExportState,
  );
  await load(
    'auto_update_probe_states',
    pgSchema.autoUpdateProbeStates,
    toAutoUpdateProbeState,
  );
  await load('auto_update_runs', pgSchema.autoUpdateRuns, toAutoUpdateRun);
  return skippedEphemeralQueues;
}
