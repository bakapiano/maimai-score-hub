import type { Pool, PoolClient } from 'pg';

const PARENT = 'score_changes';

function monthStartUtc(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

function addMonthsUtc(date: Date, months: number): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, 1),
  );
}

/** `score_changes_p2026_07` */
export function scoreChangePartitionName(monthStart: Date): string {
  const y = monthStart.getUTCFullYear();
  const m = String(monthStart.getUTCMonth() + 1).padStart(2, '0');
  return `${PARENT}_p${y}_${m}`;
}

export interface EnsurePartitionsOptions {
  /** Earliest month (inclusive) that must exist; defaults to the current month. */
  from?: Date;
  /** Latest month (inclusive) that must exist; defaults to now + monthsAhead. */
  to?: Date;
  /** Months after the current month to pre-create (default 3). */
  monthsAhead?: number;
  now?: Date;
}

export interface EnsurePartitionsResult {
  created: string[];
  existing: string[];
}

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

function isPool(db: Pool | PoolClient): db is Pool {
  return typeof (db as PoolClient).release !== 'function';
}

/**
 * Idempotently creates monthly RANGE partitions of `score_changes`
 * (`[YYYY-MM-01 UTC, next month)`), each with a LOCAL unique index on
 * `(source_type, source_id, music_id, chart_index)` that backs
 * `INSERT ... ON CONFLICT DO NOTHING` idempotency per source event.
 *
 * Safe to call concurrently from several replicas: serialized through a
 * transaction-scoped advisory lock.
 */
export async function ensureScoreChangePartitions(
  target: Pool | PoolClient,
  options: EnsurePartitionsOptions = {},
): Promise<EnsurePartitionsResult> {
  // BEGIN/COMMIT must run on one dedicated connection.
  const db = isPool(target) ? await target.connect() : target;
  try {
    return await ensurePartitionsOnClient(db, options);
  } finally {
    if (isPool(target)) {
      db.release();
    }
  }
}

async function ensurePartitionsOnClient(
  db: PoolClient,
  options: EnsurePartitionsOptions,
): Promise<EnsurePartitionsResult> {
  const now = options.now ?? new Date();
  const monthsAhead = options.monthsAhead ?? 3;
  const from = monthStartUtc(options.from ?? now);
  const to = monthStartUtc(options.to ?? addMonthsUtc(now, monthsAhead));

  const months: Date[] = [];
  for (let cursor = from; cursor <= to; cursor = addMonthsUtc(cursor, 1)) {
    months.push(cursor);
  }

  const { rows } = await db.query<{ relname: string }>(
    `SELECT c.relname
       FROM pg_inherits i
       JOIN pg_class c ON c.oid = i.inhrelid
       JOIN pg_class p ON p.oid = i.inhparent
      WHERE p.relname = $1`,
    [PARENT],
  );
  const existingSet = new Set(rows.map((r) => r.relname));

  const created: string[] = [];
  const existing: string[] = [];
  for (const month of months) {
    const name = scoreChangePartitionName(month);
    if (existingSet.has(name)) {
      existing.push(name);
      continue;
    }
    const lower = month.toISOString();
    const upper = addMonthsUtc(month, 1).toISOString();
    await db.query('BEGIN');
    try {
      await db.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `${PARENT}:partitions`,
      ]);
      await db.query(
        `CREATE TABLE IF NOT EXISTS ${name} PARTITION OF ${PARENT}
           FOR VALUES FROM ('${lower}') TO ('${upper}')`,
      );
      await db.query(
        `CREATE UNIQUE INDEX IF NOT EXISTS ${name}_source_chart_key
           ON ${name} (source_type, source_id, music_id, chart_index)`,
      );
      await db.query('COMMIT');
      created.push(name);
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    }
  }

  return { created, existing };
}

/** Lists attached monthly partitions with their row estimates (admin/debug helper). */
export async function listScoreChangePartitions(
  db: Queryable,
): Promise<Array<{ name: string; estimatedRows: number }>> {
  const { rows } = await db.query<{ relname: string; reltuples: number }>(
    `SELECT c.relname, c.reltuples
       FROM pg_inherits i
       JOIN pg_class c ON c.oid = i.inhrelid
       JOIN pg_class p ON p.oid = i.inhparent
      WHERE p.relname = $1
      ORDER BY c.relname`,
    [PARENT],
  );
  return rows.map((r) => ({
    name: r.relname,
    estimatedRows: Math.max(0, Math.round(Number(r.reltuples))),
  }));
}
