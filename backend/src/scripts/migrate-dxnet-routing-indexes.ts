/**
 * PostgreSQL schema migration, Mongo->PG cutover fence, and DXNet routing-v2
 * readiness script (A01, A17, A-R2-01, A-R2-02, A-R2-09, A-R2-12).
 */
import { Pool, type PoolClient } from 'pg';

import { buildPgRuntimeOptions } from '../common/pg/pg.config';
import { runPgMigrations } from '../common/pg/pg-migrator';
import { ensureScoreChangePartitions } from '../common/pg/score-change-partitions';
import {
  acquireMigrationLifecycleLock,
  ALL_APP_PG_TABLES,
  DXNET_V2_CUTOVER_KEY,
  MONGO_TO_PG_CUTOVER_KEY,
  PG_FRESH_BOOTSTRAP_KEY,
  PG_MIGRATION_IN_PROGRESS_KEY,
} from './pg-migration/migration-safety';

export { DXNET_V2_CUTOVER_KEY };

export interface DeployReadinessResult {
  migrationsApplied: number;
  partitionsCreated: number;
  cutoverMode: 'verified_migration' | 'fresh_bootstrap';
  canceledLegacyJobs: number;
  dxnetV2CutoverRecordedNow: boolean;
}

interface CutoverDetails {
  mode?: unknown;
  verified?: unknown;
}

function isValidProductionCutoverDetails(
  details: CutoverDetails | null,
): boolean {
  if (!details || details.verified !== true) {
    return false;
  }
  return details.mode === 'archive-copy' || details.mode === 'live-mongo';
}

async function assertEmptyAppDatabase(client: PoolClient): Promise<void> {
  for (const table of ALL_APP_PG_TABLES) {
    const { rows } = await client.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM "${table}"`,
    );
    const cnt = Number(rows[0]?.cnt ?? 0);
    if (cnt > 0) {
      throw new Error(
        `Refusing ALLOW_FRESH_PG_BOOTSTRAP=true on non-empty database: table '${table}' already contains ${cnt} row(s)`,
      );
    }
  }
}

async function enforceMongoToPgCutoverFence(
  client: PoolClient,
  env: NodeJS.ProcessEnv,
): Promise<'verified_migration' | 'fresh_bootstrap'> {
  await client.query('BEGIN');
  try {
    const { rows: markers } = await client.query<{
      key: string;
      details: CutoverDetails | null;
    }>(`SELECT key, details FROM schema_migrations WHERE key IN ($1, $2, $3)`, [
      PG_MIGRATION_IN_PROGRESS_KEY,
      MONGO_TO_PG_CUTOVER_KEY,
      PG_FRESH_BOOTSTRAP_KEY,
    ]);
    const byKey = new Map(markers.map((m) => [m.key, m.details]));

    // A-R2-02: Never allow rollout while a migration is in progress or aborted mid-run.
    if (byKey.has(PG_MIGRATION_IN_PROGRESS_KEY)) {
      throw new Error(
        `Refusing PostgreSQL backend rollout: '${PG_MIGRATION_IN_PROGRESS_KEY}' marker is present (migration in progress or aborted mid-reload)`,
      );
    }

    // A-R2-01: Production cutover marker must carry verified archive-copy / live-mongo details.
    if (byKey.has(MONGO_TO_PG_CUTOVER_KEY)) {
      const details = byKey.get(MONGO_TO_PG_CUTOVER_KEY) ?? null;
      if (!isValidProductionCutoverDetails(details)) {
        throw new Error(
          `Refusing PostgreSQL backend rollout: '${MONGO_TO_PG_CUTOVER_KEY}' marker is not a verified archive-copy/live-mongo cutover (${JSON.stringify(details)})`,
        );
      }
      await client.query('COMMIT');
      return 'verified_migration';
    }

    // A-R2-12: Existing fresh_bootstrap stays classified as fresh_bootstrap (never promoted to verified_migration).
    if (byKey.has(PG_FRESH_BOOTSTRAP_KEY)) {
      await client.query('COMMIT');
      return 'fresh_bootstrap';
    }

    if (env.ALLOW_FRESH_PG_BOOTSTRAP !== 'true') {
      throw new Error(
        `Refusing PostgreSQL backend rollout: verified '${MONGO_TO_PG_CUTOVER_KEY}' marker is missing from schema_migrations. ` +
          `Complete the fenced MongoDB -> PostgreSQL cutover migration (migrate-mongo-to-pg.ts --record-cutover) first, ` +
          `or set ALLOW_FRESH_PG_BOOTSTRAP=true explicitly for an empty greenfield environment.`,
      );
    }

    // A-R2-12: Verify all application tables are empty before recording fresh bootstrap.
    await assertEmptyAppDatabase(client);
    await client.query(
      `INSERT INTO schema_migrations (key, applied_at, details)
       VALUES ($1, now(), $2::jsonb)
       ON CONFLICT (key) DO NOTHING`,
      [
        PG_FRESH_BOOTSTRAP_KEY,
        JSON.stringify({
          mode: 'fresh_bootstrap',
          verifiedEmpty: true,
          recordedAt: new Date().toISOString(),
        }),
      ],
    );
    await client.query('COMMIT');
    return 'fresh_bootstrap';
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

async function runDxnetV2CutoverGate(
  client: PoolClient,
  env: NodeJS.ProcessEnv,
): Promise<{
  canceledLegacyJobs: number;
  dxnetV2CutoverRecordedNow: boolean;
}> {
  let canceledLegacyJobs = 0;
  let dxnetV2CutoverRecordedNow = false;
  await client.query('BEGIN');
  try {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
      DXNET_V2_CUTOVER_KEY,
    ]);

    const { rows: v2Rows } = await client.query<{ key: string }>(
      `SELECT key FROM schema_migrations WHERE key = $1`,
      [DXNET_V2_CUTOVER_KEY],
    );

    // A-R2-09: ALWAYS query active pre-v2 jobs under the advisory lock even if
    // the cutover marker already exists, so post-rollout sweeps never skip newly
    // created legacy jobs from old replicas.
    const { rows: legacyCountRows } = await client.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt
         FROM jobs
        WHERE status IN ('queued', 'processing')
          AND coalesce(routing_version, 0) <> 2`,
    );
    const activeLegacyJobs = legacyCountRows[0]?.cnt ?? 0;

    if (activeLegacyJobs > 0) {
      if (env.DXNET_V2_CUTOVER_CONFIRMED !== 'true') {
        throw new Error(
          `DXNet routing-v2 cutover requires DXNET_V2_CUTOVER_CONFIRMED=true ` +
            `(${activeLegacyJobs} active pre-v2 job(s) found)`,
        );
      }
      const { rows: onlineBots } = await client.query<{
        friend_code: string;
      }>(
        `SELECT friend_code
           FROM bot_statuses
          WHERE available = true
            AND last_reported_at >= now() - interval '90 seconds'
          ORDER BY friend_code`,
      );
      if (onlineBots.length > 0) {
        throw new Error(
          `DXNet workers still report online: ${onlineBots.map((r) => r.friend_code).join(', ')}`,
        );
      }
      const canceled = await client.query(
        `UPDATE jobs
            SET status = 'canceled',
                run_at = NULL,
                error = 'Canceled during routing-v2 cutover',
                updated_at = now()
          WHERE status IN ('queued', 'processing')
            AND coalesce(routing_version, 0) <> 2`,
      );
      canceledLegacyJobs = canceled.rowCount ?? 0;
    }

    if (v2Rows.length === 0 || canceledLegacyJobs > 0) {
      await client.query(
        `INSERT INTO schema_migrations (key, applied_at, details)
         VALUES ($1, now(), $2::jsonb)
         ON CONFLICT (key) DO UPDATE SET
           applied_at = EXCLUDED.applied_at,
           details = EXCLUDED.details`,
        [
          DXNET_V2_CUTOVER_KEY,
          JSON.stringify({
            canceledLegacyJobs,
            recordedAt: new Date().toISOString(),
          }),
        ],
      );
      dxnetV2CutoverRecordedNow = v2Rows.length === 0;
    }

    await client.query('COMMIT');
    return { canceledLegacyJobs, dxnetV2CutoverRecordedNow };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

export async function runDeployReadiness(
  pool: Pool,
  env: NodeJS.ProcessEnv = process.env,
  partitionMonthsAhead = 3,
): Promise<DeployReadinessResult> {
  const mig = await runPgMigrations(pool);
  const parts = await ensureScoreChangePartitions(pool, {
    monthsAhead: partitionMonthsAhead,
  });
  // A-R4-03: Hold ONE continuous session-level migration lifecycle lock across
  // BOTH cutover validation and the DXNet routing-v2 gate so a concurrent
  // migration cannot truncate the database between the two checks.
  const lifecycleLock = await acquireMigrationLifecycleLock(pool);
  try {
    const cutoverMode = await enforceMongoToPgCutoverFence(
      lifecycleLock.client,
      env,
    );
    const v2 = await runDxnetV2CutoverGate(lifecycleLock.client, env);

    return {
      migrationsApplied: mig.applied.length,
      partitionsCreated: parts.created.length,
      cutoverMode,
      canceledLegacyJobs: v2.canceledLegacyJobs,
      dxnetV2CutoverRecordedNow: v2.dxnetV2CutoverRecordedNow,
    };
  } finally {
    await lifecycleLock.release();
  }
}

async function main(): Promise<void> {
  const options = buildPgRuntimeOptions({
    get: <T>(key: string) => process.env[key] as T | undefined,
  });
  const pool = new Pool(options.pool);
  try {
    const res = await runDeployReadiness(
      pool,
      process.env,
      options.partitionMonthsAhead,
    );
    console.log(
      `PG readiness OK: migrations=${res.migrationsApplied}, partitions=${res.partitionsCreated}, cutoverMode=${res.cutoverMode}, canceledPreV2Jobs=${res.canceledLegacyJobs}`,
    );
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
