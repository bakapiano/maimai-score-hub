import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Pool } from 'pg';

export const PG_MIGRATIONS_DIR = join(__dirname, 'migrations');

export interface PgMigrationFile {
  name: string;
  sql: string;
  checksum: string;
}

export interface PgMigrationResult {
  applied: string[];
  skipped: string[];
}

/** Reads `NNNN_*.sql` files in lexical order. */
export function loadPgMigrations(dir = PG_MIGRATIONS_DIR): PgMigrationFile[] {
  if (!existsSync(dir)) {
    throw new Error(`PG migrations directory not found: ${dir}`);
  }
  return readdirSync(dir)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort()
    .map((name) => {
      // Normalize line endings so Windows (CRLF checkout) and Linux builds
      // produce the same checksum for the same committed migration.
      const sql = readFileSync(join(dir, name), 'utf8').replace(/\r\n/g, '\n');
      return {
        name,
        sql,
        checksum: createHash('sha256').update(sql).digest('hex'),
      };
    });
}

/**
 * Minimal forward-only migrator.
 *
 * - Tracks applied files in `pg_schema_migrations(name, checksum, applied_at)`.
 * - Serialized across replicas with a session advisory lock.
 * - Each file runs inside its own transaction with `SET LOCAL statement_timeout = 0`
 *   so large DDL / index builds are never aborted by the pool's 15s query timeout.
 * - Refuses to start if an applied file's checksum changed (edit = new file).
 * - Destroys the client instead of returning it to the pool if rollback/unlock fails.
 */
export async function runPgMigrations(
  pool: Pool,
  dir = PG_MIGRATIONS_DIR,
): Promise<PgMigrationResult> {
  const files = loadPgMigrations(dir);
  const client = await pool.connect();
  const applied: string[] = [];
  const skipped: string[] = [];
  let lockHeld = false;
  let destroyClient = false;

  try {
    await client.query(
      `SELECT pg_advisory_lock(hashtext('pg_schema_migrations'))`,
    );
    lockHeld = true;

    await client.query(`
      CREATE TABLE IF NOT EXISTS pg_schema_migrations (
        name        text PRIMARY KEY,
        checksum    text NOT NULL,
        applied_at  timestamptz NOT NULL DEFAULT now()
      )`);
    const { rows } = await client.query<{ name: string; checksum: string }>(
      `SELECT name, checksum FROM pg_schema_migrations`,
    );
    const done = new Map(rows.map((r) => [r.name, r.checksum]));

    for (const file of files) {
      const previous = done.get(file.name);
      if (previous) {
        if (previous !== file.checksum) {
          throw new Error(
            `PG migration ${file.name} was modified after being applied ` +
              `(expected ${previous.slice(0, 12)}, got ${file.checksum.slice(0, 12)}). ` +
              `Add a new migration file instead.`,
          );
        }
        skipped.push(file.name);
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query('SET LOCAL statement_timeout = 0');
        await client.query(file.sql);
        await client.query(
          `INSERT INTO pg_schema_migrations (name, checksum) VALUES ($1, $2)`,
          [file.name, file.checksum],
        );
        await client.query('COMMIT');
        applied.push(file.name);
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch {
          destroyClient = true;
        }
        throw new Error(
          `PG migration ${file.name} failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
          { cause: error },
        );
      }
    }
  } finally {
    if (lockHeld && !destroyClient) {
      try {
        await client.query(
          `SELECT pg_advisory_unlock(hashtext('pg_schema_migrations'))`,
        );
      } catch {
        destroyClient = true;
      }
    }
    client.release(destroyClient);
  }
  return { applied, skipped };
}
