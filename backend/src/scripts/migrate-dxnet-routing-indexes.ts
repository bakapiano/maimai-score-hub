/**
 * PostgreSQL schema migration & DXNet routing-v2 readiness script.
 *
 * Replaces the former MongoDB `migrate-dxnet-routing-indexes.ts` deploy hook:
 *   1. Applies pending forward-only PG migrations (`runPgMigrations`).
 *   2. Ensures `score_changes` monthly partitions exist (`ensureScoreChangePartitions`).
 *   3. Records the `dxnet-routing-v2-cutover` marker in `schema_migrations`
 *      and cancels any legacy non-v2 active jobs.
 */
import { Pool } from 'pg';

import { buildPgRuntimeOptions } from '../common/pg/pg.config';
import { runPgMigrations } from '../common/pg/pg-migrator';
import { ensureScoreChangePartitions } from '../common/pg/score-change-partitions';

async function main(): Promise<void> {
  const options = buildPgRuntimeOptions({
    get: <T>(key: string) => process.env[key] as T | undefined,
  });
  const pool = new Pool(options.pool);
  try {
    const mig = await runPgMigrations(pool);
    const parts = await ensureScoreChangePartitions(pool, {
      monthsAhead: options.partitionMonthsAhead,
    });
    const cutover = await pool.query(
      `UPDATE jobs
          SET status = 'canceled',
              run_at = NULL,
              error = 'Canceled during routing-v2 cutover',
              updated_at = now()
        WHERE status IN ('queued', 'processing')
          AND coalesce(routing_version, 0) <> 2`,
    );
    await pool.query(
      `INSERT INTO schema_migrations (key, applied_at)
       VALUES ('dxnet-routing-v2-cutover', now())
       ON CONFLICT (key) DO NOTHING`,
    );
    console.log(
      `PG migrations applied=${mig.applied.length}, partitions created=${parts.created.length}, canceled ${cutover.rowCount ?? 0} pre-v2 jobs`,
    );
  } finally {
    await pool.end();
  }
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
