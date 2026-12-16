import type { Pool, PoolClient } from 'pg';

const SCHEMA = 'public';
const PARENT = 'score_changes';
const QUALIFIED_PARENT = `${SCHEMA}.${PARENT}`;
const QUALIFIED_DEFAULT = `${SCHEMA}.${PARENT}_default`;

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
  /** Months after the current month to pre-create (default 2). */
  monthsAhead?: number;
  now?: Date;
  /** Per-attempt DDL lock timeout in milliseconds (default 2000ms). */
  lockTimeoutMs?: number;
  /** Max retries on lock timeout (55P03) / deadlock (40P01) (default 5). */
  maxRetries?: number;
  /** Base backoff delay in ms between retries (default 200ms). */
  retryDelayMs?: number;
}

export interface EnsurePartitionsResult {
  created: string[];
  existing: string[];
  drainedFromDefault: number;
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
 * Self-heals if any rows for the target month previously landed in
 * `score_changes_default` (e.g. clock skew / future timestamp): drains those
 * rows into a transaction-scoped temp table, creates the partition + local
 * unique index, and re-inserts them into the new partition atomically so
 * `CREATE TABLE ... PARTITION OF` never fails with PG `23514`.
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
  let destroyClient = false;
  try {
    return await ensurePartitionsOnClient(db, options, () => {
      destroyClient = true;
    });
  } finally {
    if (isPool(target)) {
      db.release(destroyClient);
    }
  }
}

function isRetryableLockError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === '55P03' || code === '40P01';
}

async function drainStrayDefaultRows(
  db: PoolClient,
  name: string,
  lower: string,
  upper: string,
): Promise<number> {
  const { rows: stray } = await db.query<{ found: number }>(
    `SELECT 1 AS found FROM ${QUALIFIED_DEFAULT}
      WHERE observed_at >= $1::timestamptz AND observed_at < $2::timestamptz
      LIMIT 1`,
    [lower, upper],
  );
  if (stray.length === 0) {
    return 0;
  }
  await db.query(
    `CREATE TEMP TABLE _sc_default_drain (LIKE ${QUALIFIED_PARENT}) ON COMMIT DROP`,
  );
  const moved = await db.query(
    `WITH moved AS (
       DELETE FROM ${QUALIFIED_DEFAULT}
        WHERE observed_at >= $1::timestamptz AND observed_at < $2::timestamptz
        RETURNING *
     )
     INSERT INTO _sc_default_drain SELECT * FROM moved`,
    [lower, upper],
  );
  const drained = moved.rowCount ?? 0;
  if (drained > 0) {
    const { rows: conflicts } = await db.query<{
      source_type: string;
      source_id: string;
      music_id: string;
      chart_index: number;
      cnt: string;
    }>(
      `SELECT source_type, source_id, music_id, chart_index, count(*)::text AS cnt
         FROM _sc_default_drain
        GROUP BY source_type, source_id, music_id, chart_index
       HAVING count(*) > 1
        LIMIT 10`,
    );
    if (conflicts.length > 0) {
      const summary = conflicts
        .map(
          (c) =>
            `${c.source_type}/${c.source_id}/${c.music_id}:${c.chart_index} (x${c.cnt})`,
        )
        .join(', ');
      throw new Error(
        `Refusing to drop conflicting score_changes_default rows while creating ${name}: ${summary}`,
      );
    }
  }
  return drained;
}

async function createPartitionWithDrain(
  db: PoolClient,
  name: string,
  lower: string,
  upper: string,
  lockTimeoutMs: number,
  markDestroy: () => void,
): Promise<{ created: boolean; drained: number }> {
  const safeLockTimeoutMs = Math.max(100, Math.floor(lockTimeoutMs));
  const qualifiedName = `${SCHEMA}.${name}`;
  const checkConstraint = `${name}_observed_at_check`;
  await db.query('BEGIN');
  try {
    await db.query('SET LOCAL statement_timeout = 0');
    await db.query(`SET LOCAL lock_timeout = '${safeLockTimeoutMs}ms'`);
    await db.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
      `${PARENT}:partitions`,
    ]);

    const { rows: attached } = await db.query<{ oid: string | null }>(
      `SELECT c.oid::text AS oid
         FROM pg_inherits i
         JOIN pg_class c ON c.oid = i.inhrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE i.inhparent = '${QUALIFIED_PARENT}'::regclass
          AND n.nspname = '${SCHEMA}'
          AND c.relname = $1`,
      [name],
    );
    if (attached[0]?.oid) {
      await db.query('COMMIT');
      return { created: false, drained: 0 };
    }

    const { rows: detached } = await db.query<{ oid: string | null }>(
      `SELECT to_regclass($1)::text AS oid`,
      [qualifiedName],
    );
    if (detached[0]?.oid) {
      throw new Error(
        `Detached relation ${qualifiedName} already exists and is not attached to ${QUALIFIED_PARENT}; inspect and attach or drop it before retrying`,
      );
    }

    await db.query(
      `LOCK TABLE ONLY ${QUALIFIED_PARENT} IN SHARE UPDATE EXCLUSIVE MODE`,
    );
    await db.query(`LOCK TABLE ${QUALIFIED_DEFAULT} IN ACCESS EXCLUSIVE MODE`);

    const drained = await drainStrayDefaultRows(db, name, lower, upper);

    await db.query(
      `CREATE TABLE ${qualifiedName} (LIKE ${QUALIFIED_PARENT} INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`,
    );
    await db.query(
      `ALTER TABLE ${qualifiedName}
         ADD CONSTRAINT ${checkConstraint}
         CHECK (observed_at >= '${lower}'::timestamptz AND observed_at < '${upper}'::timestamptz)`,
    );
    await db.query(
      `CREATE UNIQUE INDEX ${name}_source_chart_key
         ON ${qualifiedName} (source_type, source_id, music_id, chart_index)`,
    );

    if (drained > 0) {
      const reinserted = await db.query(
        `INSERT INTO ${qualifiedName} SELECT * FROM _sc_default_drain`,
      );
      if ((reinserted.rowCount ?? 0) !== drained) {
        throw new Error(
          `Drain row-count mismatch while creating ${qualifiedName}: drained=${drained}, reinserted=${reinserted.rowCount ?? 0}`,
        );
      }
      await db.query(`DROP TABLE _sc_default_drain`);
    }

    await db.query(
      `ALTER TABLE ${QUALIFIED_PARENT} ATTACH PARTITION ${qualifiedName}
         FOR VALUES FROM ('${lower}') TO ('${upper}')`,
    );
    await db.query(
      `ALTER TABLE ${qualifiedName} DROP CONSTRAINT ${checkConstraint}`,
    );

    await db.query('COMMIT');
    return { created: true, drained };
  } catch (error) {
    try {
      await db.query('ROLLBACK');
    } catch {
      markDestroy();
    }
    throw error;
  }
}

async function createPartitionWithRetry(
  db: PoolClient,
  name: string,
  lower: string,
  upper: string,
  options: { lockTimeoutMs: number; maxRetries: number; retryDelayMs: number },
  markDestroy: () => void,
): Promise<{ created: boolean; drained: number }> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await createPartitionWithDrain(
        db,
        name,
        lower,
        upper,
        options.lockTimeoutMs,
        markDestroy,
      );
    } catch (error) {
      if (!isRetryableLockError(error) || attempt >= options.maxRetries) {
        throw error;
      }
      const backoff =
        options.retryDelayMs * 2 ** (attempt - 1) +
        Math.floor(Math.random() * Math.max(1, options.retryDelayMs));
      await new Promise((resolve) => setTimeout(resolve, backoff));
    }
  }
}

async function ensurePartitionsOnClient(
  db: PoolClient,
  options: EnsurePartitionsOptions,
  markDestroy: () => void,
): Promise<EnsurePartitionsResult> {
  const now = options.now ?? new Date();
  const monthsAhead = options.monthsAhead ?? 2;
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
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE i.inhparent = '${QUALIFIED_PARENT}'::regclass
        AND n.nspname = '${SCHEMA}'`,
  );
  const existingSet = new Set(rows.map((r) => r.relname));

  const created: string[] = [];
  const existing: string[] = [];
  let drainedFromDefault = 0;
  for (const month of months) {
    const name = scoreChangePartitionName(month);
    if (existingSet.has(name)) {
      existing.push(name);
      continue;
    }
    const lower = month.toISOString();
    const upper = addMonthsUtc(month, 1).toISOString();
    const res = await createPartitionWithRetry(
      db,
      name,
      lower,
      upper,
      {
        lockTimeoutMs: options.lockTimeoutMs ?? 2000,
        maxRetries: options.maxRetries ?? 5,
        retryDelayMs: options.retryDelayMs ?? 200,
      },
      markDestroy,
    );
    if (res.created) {
      created.push(name);
      drainedFromDefault += res.drained;
    } else {
      existing.push(name);
    }
  }

  return { created, existing, drainedFromDefault };
}

/** Lists attached monthly partitions with their row estimates (admin/debug helper). */
export async function listScoreChangePartitions(
  db: Queryable,
): Promise<Array<{ name: string; estimatedRows: number }>> {
  const { rows } = await db.query<{ relname: string; reltuples: number }>(
    `SELECT c.relname, c.reltuples
       FROM pg_inherits i
       JOIN pg_class c ON c.oid = i.inhrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE i.inhparent = '${QUALIFIED_PARENT}'::regclass
        AND n.nspname = '${SCHEMA}'
      ORDER BY c.relname`,
  );
  return rows.map((r) => ({
    name: r.relname,
    estimatedRows: Math.max(0, Math.round(Number(r.reltuples))),
  }));
}
