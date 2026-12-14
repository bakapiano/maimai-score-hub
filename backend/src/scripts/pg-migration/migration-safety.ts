/**
 * Shared safety primitives for MongoDB -> PostgreSQL migration and deploy
 * readiness gates (A-R2-01, A-R2-02, A-R2-03, A-R2-07, A-R2-10, A-R2-12).
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

import type { MongoDoc } from './transform';

export const MONGO_TO_PG_CUTOVER_KEY = 'mongo-to-pg-cutover';
export const PG_FRESH_BOOTSTRAP_KEY = 'pg-fresh-bootstrap';
export const PG_MIGRATION_IN_PROGRESS_KEY = 'mongo-to-pg-in-progress';
export const DXNET_V2_CUTOVER_KEY = 'dxnet-routing-v2-cutover';
export const E2E_DISPOSABLE_DB_MARKER_KEY = 'e2e-disposable-db';
export const MIGRATION_CUTOVER_LOCK_NAME = 'mongo-to-pg-cutover-lifecycle';

const FORBIDDEN_DISPOSABLE_DB_NAMES = new Set([
  'maimai_web',
  'postgres',
  'template0',
  'template1',
  'prod',
  'production',
  'staging',
  'main',
]);
const FORBIDDEN_DISPOSABLE_SEGMENT_RE =
  /(?:^|[_-])(prod|production|staging|live)(?:$|[_-])/i;
const REQUIRED_DISPOSABLE_SEGMENT_RE =
  /(?:^|[_-])(test|e2e|spec|ci|tmp|temp|sandbox|sample)(?:$|[_-])/i;

/**
 * Returns true only for explicitly disposable test/e2e/sample database names
 * (e.g. `maimai_test`, `maimai_migration_e2e`, `maimai_sample`). Always
 * rejects `maimai_web`, `postgres`, and production/staging names (A-R4-04).
 */
export function isSafeTestDatabaseName(dbName: string): boolean {
  const trimmed = dbName.trim();
  if (!trimmed || !/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  if (FORBIDDEN_DISPOSABLE_DB_NAMES.has(lower)) {
    return false;
  }
  if (FORBIDDEN_DISPOSABLE_SEGMENT_RE.test(lower)) {
    return false;
  }
  return REQUIRED_DISPOSABLE_SEGMENT_RE.test(lower);
}

export const REQUIRED_CUTOVER_COLLECTIONS = [
  'userentities',
  'syncs',
  'musics',
] as const;

export const REQUIRED_CUTOVER_PG_TABLES = [
  'users',
  'sync_states',
  'musics',
] as const;

export const KNOWN_MIGRATION_COLLECTIONS: ReadonlySet<string> = new Set([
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
]);

export const ALL_APP_PG_TABLES = [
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
  'stats_card_shares',
  'stats_card_artifacts',
  'sync_states',
  'user_scores',
  'score_changes',
  'sync_source_receipts',
  'jobs',
  'sdgb_jobs',
  'prober_export_jobs',
  'prober_export_states',
  'auto_update_tasks',
  'auto_update_probe_states',
  'auto_update_runs',
  'auto_update_fcfs_staged',
] as const;

/**
 * Shared strict CLI option value reader (A-R2-03): rejects missing, blank, or
 * flag-shaped (`--foo`) values so trailing `--pg-url` never falls back to
 * implicit `PGHOST`/`PGDATABASE` defaults.
 */
export function requireFlagValue(
  argv: string[],
  flagIndex: number,
  flag: string,
): string {
  const next = argv[flagIndex + 1];
  if (next === undefined || next.trim().length === 0 || next.startsWith('-')) {
    throw new Error(`Missing or invalid value for CLI flag ${flag}`);
  }
  return next.trim();
}

export interface ParsedCliFlags {
  values: Map<string, string>;
  booleans: Set<string>;
}

/**
 * Strict CLI flag parser (A-R3-01): normalizes `--flag=value` for known value
 * flags, rejects unknown flags, positional args, `--bool-flag=value`, missing/
 * flag-shaped values, and duplicate value flags.
 */
export function parseStrictCliFlags(
  argv: string[],
  valueFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>,
  aliases: Readonly<Record<string, string>> = {},
): ParsedCliFlags {
  const values = new Map<string, string>();
  const booleans = new Set<string>();

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (!raw.startsWith('--') || raw === '--') {
      throw new Error(`Unexpected or unknown CLI argument: '${raw}'`);
    }
    const eqIdx = raw.indexOf('=');
    const rawName = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx >= 0 ? raw.slice(eqIdx + 1) : undefined;
    const canonical = aliases[rawName] ?? rawName;

    if (boolFlags.has(canonical)) {
      if (inlineVal !== undefined) {
        throw new Error(`CLI flag ${rawName} does not accept a value`);
      }
      booleans.add(canonical);
      continue;
    }

    if (!valueFlags.has(canonical)) {
      throw new Error(`Unknown CLI flag: ${rawName}`);
    }

    if (values.has(canonical)) {
      throw new Error(`Duplicate CLI flag: ${rawName}`);
    }

    let val: string;
    if (inlineVal !== undefined) {
      const trimmed = inlineVal.trim();
      if (trimmed.length === 0 || trimmed.startsWith('-')) {
        throw new Error(`Missing or invalid value for CLI flag ${rawName}`);
      }
      val = trimmed;
    } else {
      val = requireFlagValue(argv, i, rawName);
      i += 1;
    }
    values.set(canonical, val);
  }

  return { values, booleans };
}

/** Validates that a PG connection URL is complete (scheme + host + database) (A-R2-03). */
export function validateCompletePgUrl(
  rawUrl: string | undefined,
  label = '--pg-url',
): string {
  if (!rawUrl || rawUrl.trim().length === 0) {
    throw new Error(`${label} must be a complete PostgreSQL connection URL`);
  }
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} is not a valid URL`);
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(
      `${label} must use postgres:// or postgresql:// scheme (got ${parsed.protocol})`,
    );
  }
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  if (!parsed.hostname || !dbName) {
    throw new Error(`${label} must specify both hostname and database name`);
  }
  return trimmed;
}

/** Verifies `current_database()` matches the URL database (and optional confirmDb) (A-R2-03). */
export async function verifyConfirmedDestDatabase(
  pool: Pool,
  pgUrl: string,
  confirmDb?: string,
): Promise<string> {
  const parsed = new URL(validateCompletePgUrl(pgUrl));
  const urlDb = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  const { rows } = await pool.query<{ db: string }>(
    `SELECT current_database() AS db`,
  );
  const actualDb = rows[0]?.db ?? '';
  if (actualDb !== urlDb) {
    throw new Error(
      `Connected PostgreSQL database '${actualDb}' does not match URL database '${urlDb}'`,
    );
  }
  if (confirmDb !== undefined && actualDb !== confirmDb) {
    throw new Error(
      `Connected PostgreSQL database '${actualDb}' does not match --confirm-db '${confirmDb}'`,
    );
  }
  return actualDb;
}

type PoolOrClient = Pool | PoolClient;

function isPoolClient(target: PoolOrClient): target is PoolClient {
  return typeof (target as PoolClient).release === 'function';
}

export interface MigrationLifecycleLock {
  readonly client: PoolClient;
  readonly runId: string;
  release: () => Promise<void>;
}

/**
 * Acquires a dedicated session-level PostgreSQL advisory lock covering the
 * ENTIRE migration lifecycle (preflight -> emptiness check -> truncate/marker
 * -> load -> verify -> finalize) so concurrent migrations cannot interleave
 * or certify another run's truncated database (A-R3-02).
 */
export async function acquireMigrationLifecycleLock(
  pool: Pool,
  runId: string = randomUUID(),
): Promise<MigrationLifecycleLock> {
  const client = await pool.connect();
  let released = false;
  let destroyClient = false;
  try {
    const { rows } = await client.query<{ locked: boolean }>(
      `SELECT pg_try_advisory_lock(hashtext($1)) AS locked`,
      [MIGRATION_CUTOVER_LOCK_NAME],
    );
    if (!rows[0]?.locked) {
      client.release(false);
      released = true;
      throw new Error(
        `Another migration or cutover check currently holds '${MIGRATION_CUTOVER_LOCK_NAME}'`,
      );
    }
  } catch (error) {
    if (!released) {
      client.release(true);
      released = true;
    }
    throw error;
  }

  return {
    client,
    runId,
    release: async () => {
      if (released) {
        return;
      }
      released = true;
      try {
        await client.query(`SELECT pg_advisory_unlock(hashtext($1))`, [
          MIGRATION_CUTOVER_LOCK_NAME,
        ]);
      } catch {
        destroyClient = true;
      } finally {
        client.release(destroyClient);
      }
    },
  };
}

function isCanonicalRoutingSingleton(row: {
  key: string;
  epoch: number;
  bot_allowlist: string[] | null;
  enabled_claim_flows: string[] | null;
  claim_canary_by_flow: unknown;
}): boolean {
  const flows = Array.isArray(row.enabled_claim_flows)
    ? row.enabled_claim_flows
    : [];
  const canary = row.claim_canary_by_flow;
  const isEmptyCanaryObject =
    canary !== null &&
    typeof canary === 'object' &&
    !Array.isArray(canary) &&
    Object.keys(canary as Record<string, unknown>).length === 0;
  return (
    row.key === 'singleton' &&
    Number(row.epoch) === 0 &&
    row.bot_allowlist === null &&
    flows.length === 2 &&
    flows[0] === 'manual_update' &&
    flows[1] === 'qr_identity' &&
    isEmptyCanaryObject
  );
}

/**
 * Shared destination emptiness check invoked under the migration lifecycle
 * lock by BOTH archive COPY and Drizzle loaders before marker creation or
 * deferred index drops (A-R3-07, A-R5-05, A-R6-01, A-R6-02). Also verifies
 * `dxnet_routing_control` holds exactly the 1 canonical seeded singleton row.
 */
export async function assertEmptyDestinationTables(
  target: PoolOrClient,
): Promise<void> {
  for (const table of ALL_APP_PG_TABLES) {
    const { rows } = await target.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM "${table}"`,
    );
    const count = Number(rows[0]?.c ?? 0);
    if (count > 0) {
      throw new Error(
        `Destination table '${table}' is non-empty (${count} rows); pass --truncate --confirm-truncate to replace it cleanly`,
      );
    }
  }
  const { rows: routingRows } = await target.query<{
    key: string;
    epoch: number;
    bot_allowlist: string[] | null;
    enabled_claim_flows: string[] | null;
    claim_canary_by_flow: unknown;
  }>(
    `SELECT key, epoch, bot_allowlist, enabled_claim_flows, claim_canary_by_flow
       FROM dxnet_routing_control`,
  );
  if (routingRows.length !== 1) {
    throw new Error(
      `Destination table 'dxnet_routing_control' must contain exactly 1 canonical singleton row (found ${routingRows.length}); pass --truncate --confirm-truncate to re-seed it cleanly`,
    );
  }
  if (!isCanonicalRoutingSingleton(routingRows[0])) {
    throw new Error(
      `Destination table 'dxnet_routing_control' contains non-canonical routing configuration; pass --truncate --confirm-truncate to reset it cleanly`,
    );
  }
}

async function runInMarkerTx<T>(
  target: PoolOrClient,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const ownsClient = !isPoolClient(target);
  const client = ownsClient ? await target.connect() : target;
  let destroyClient = false;
  try {
    await client.query('BEGIN');
    if (ownsClient) {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        MIGRATION_CUTOVER_LOCK_NAME,
      ]);
    }
    const res = await fn(client);
    await client.query('COMMIT');
    return res;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      destroyClient = true;
    }
    throw error;
  } finally {
    if (ownsClient) {
      client.release(destroyClient);
    }
  }
}

/**
 * Atomically clears stale cutover/bootstrap markers, records a runId-owned
 * in-progress fence (explicitly replacing any abandoned run's marker since
 * all app tables are truncated in the same tx), and truncates destination
 * tables in ONE transaction under the migration lifecycle lock (A-R2-02, A-R3-02).
 */
export async function beginDestructiveReload(
  target: PoolOrClient,
  tablesToTruncate: readonly string[],
  mode: string,
  runId: string = randomUUID(),
): Promise<string> {
  await runInMarkerTx(target, async (client) => {
    await client.query(
      `DELETE FROM schema_migrations WHERE key IN ($1, $2, $3, $4)`,
      [
        MONGO_TO_PG_CUTOVER_KEY,
        DXNET_V2_CUTOVER_KEY,
        PG_FRESH_BOOTSTRAP_KEY,
        E2E_DISPOSABLE_DB_MARKER_KEY,
      ],
    );
    await client.query(
      `INSERT INTO schema_migrations (key, applied_at, details)
       VALUES ($1, now(), $2::jsonb)
       ON CONFLICT (key) DO UPDATE SET
         applied_at = EXCLUDED.applied_at,
         details = EXCLUDED.details`,
      [
        PG_MIGRATION_IN_PROGRESS_KEY,
        JSON.stringify({ runId, mode, startedAt: new Date().toISOString() }),
      ],
    );
    await client.query(
      `TRUNCATE TABLE ${tablesToTruncate.join(', ')} RESTART IDENTITY CASCADE`,
    );
    // A-R4-08: Reset dxnet_routing_control to canonical defaults inside the
    // destructive reload tx so stale bot allowlists or disabled claim flows
    // never survive when the source has no dxnet_routing_control document.
    await client.query(`DELETE FROM dxnet_routing_control`);
    await client.query(
      `INSERT INTO dxnet_routing_control (key, epoch, bot_allowlist, enabled_claim_flows, claim_canary_by_flow)
       VALUES ('singleton', 0, NULL, ARRAY['manual_update','qr_identity']::text[], '{}'::jsonb)`,
    );
  });
  return runId;
}

/**
 * Atomically invalidates pre-existing bootstrap/cutover certificates and
 * records a runId-owned in-progress fence for non-truncating imports (A-R3-02,
 * A-R3-08). Refuses to overwrite an existing abandoned in-progress marker;
 * abandoned runs must be recovered explicitly via `--truncate --confirm-truncate`.
 */
export async function markMigrationInProgress(
  target: PoolOrClient,
  mode: string,
  runId: string = randomUUID(),
): Promise<string> {
  await runInMarkerTx(target, async (client) => {
    await client.query(
      `DELETE FROM schema_migrations WHERE key IN ($1, $2, $3, $4)`,
      [
        MONGO_TO_PG_CUTOVER_KEY,
        DXNET_V2_CUTOVER_KEY,
        PG_FRESH_BOOTSTRAP_KEY,
        E2E_DISPOSABLE_DB_MARKER_KEY,
      ],
    );
    const ins = await client.query<{ key: string }>(
      `INSERT INTO schema_migrations (key, applied_at, details)
       VALUES ($1, now(), $2::jsonb)
       ON CONFLICT (key) DO NOTHING
       RETURNING key`,
      [
        PG_MIGRATION_IN_PROGRESS_KEY,
        JSON.stringify({ runId, mode, startedAt: new Date().toISOString() }),
      ],
    );
    const affected = ins.rowCount ?? ins.rows.length;
    if (affected !== 1) {
      throw new Error(
        `Refusing non-truncating import: '${PG_MIGRATION_IN_PROGRESS_KEY}' marker already exists (active or abandoned migration). Recover cleanly with --truncate --confirm-truncate.`,
      );
    }
  });
  return runId;
}

/**
 * Clears `mongo-to-pg-in-progress` ONLY if owned by `params.runId`
 * (`rowCount === 1`), and optionally writes a verified `mongo-to-pg-cutover`
 * marker ONLY when explicitly requested (`recordCutover`), eligible
 * (`archive-copy` or `live-mongo`, never `sample-jsonl` or `scrubPii`), and
 * required tables are populated (A-R2-01, A-R2-02, A-R3-02).
 */
export async function finalizeMigrationMarkers(
  target: PoolOrClient,
  params: {
    runId: string;
    mode: 'archive-copy' | 'live-mongo' | 'sample-jsonl';
    recordCutover: boolean;
    scrubPii: boolean;
    allowEmptyCutover: boolean;
    sourceCounts: Record<string, number>;
    pgCounts: Record<string, number>;
    userScoresDigest: string;
    receiptsCount: number;
    sourceDatabase?: string;
    /** Record `e2e-disposable-db` marker when targeting an allowlisted disposable test/sample DB (A-R4-04). */
    markDisposableE2eDb?: boolean;
    /** Verified target DB name (required when `markDisposableE2eDb` is true). */
    targetDatabase?: string;
  },
): Promise<boolean> {
  if (!params.runId || params.runId.trim().length === 0) {
    throw new Error('finalizeMigrationMarkers requires a non-empty runId');
  }
  if (params.markDisposableE2eDb && params.recordCutover) {
    throw new Error(
      'Refusing to combine --record-cutover with --mark-disposable-e2e',
    );
  }
  if (params.markDisposableE2eDb) {
    const dbName = params.targetDatabase?.trim() ?? '';
    if (!isSafeTestDatabaseName(dbName)) {
      throw new Error(
        `Refusing to mark non-test database '${dbName}' with '${E2E_DISPOSABLE_DB_MARKER_KEY}'`,
      );
    }
  }
  if (params.recordCutover) {
    if (params.mode === 'sample-jsonl') {
      throw new Error(
        'Refusing --record-cutover: sample-jsonl mode is permanently ineligible for production cutover certification',
      );
    }
    if (params.scrubPii) {
      throw new Error(
        'Refusing --record-cutover: --scrub-pii imports cannot certify production cutover',
      );
    }
    if (!params.allowEmptyCutover) {
      const emptyRequired = REQUIRED_CUTOVER_PG_TABLES.filter(
        (t) => (params.pgCounts[t] ?? 0) <= 0,
      );
      if (emptyRequired.length > 0) {
        throw new Error(
          `Refusing --record-cutover: required table(s) are empty (${emptyRequired.join(', ')})`,
        );
      }
    }
  }

  return runInMarkerTx(target, async (client) => {
    const del = await client.query<{ key: string }>(
      `DELETE FROM schema_migrations
        WHERE key = $1
          AND details->>'runId' = $2
       RETURNING key`,
      [PG_MIGRATION_IN_PROGRESS_KEY, params.runId],
    );
    const affected = del.rowCount ?? del.rows.length;
    if (affected !== 1) {
      throw new Error(
        `Refusing to finalize migration: '${PG_MIGRATION_IN_PROGRESS_KEY}' marker for runId='${params.runId}' is missing or owned by another migration run`,
      );
    }
    if (params.recordCutover) {
      await client.query(
        `DELETE FROM schema_migrations WHERE key IN ($1, $2)`,
        [PG_FRESH_BOOTSTRAP_KEY, E2E_DISPOSABLE_DB_MARKER_KEY],
      );
      await client.query(
        `INSERT INTO schema_migrations (key, applied_at, details)
         VALUES ($1, now(), $2::jsonb)
         ON CONFLICT (key) DO UPDATE SET
           applied_at = EXCLUDED.applied_at,
           details = EXCLUDED.details`,
        [
          MONGO_TO_PG_CUTOVER_KEY,
          JSON.stringify({
            runId: params.runId,
            mode: params.mode,
            verified: true,
            sourceDatabase: params.sourceDatabase ?? null,
            sourceCounts: params.sourceCounts,
            pgCounts: params.pgCounts,
            userScoresDigest: params.userScoresDigest,
            receiptsCount: params.receiptsCount,
            completedAt: new Date().toISOString(),
          }),
        ],
      );
    } else if (params.markDisposableE2eDb) {
      await client.query(
        `INSERT INTO schema_migrations (key, applied_at, details)
         VALUES ($1, now(), $2::jsonb)
         ON CONFLICT (key) DO UPDATE SET
           applied_at = EXCLUDED.applied_at,
           details = EXCLUDED.details`,
        [
          E2E_DISPOSABLE_DB_MARKER_KEY,
          JSON.stringify({
            mode: params.mode,
            database: params.targetDatabase,
            recordedAt: new Date().toISOString(),
          }),
        ],
      );
    }
    return params.recordCutover;
  });
}

/**
 * Backfills `sync_source_receipts` from migrated `score_changes` and
 * `sync_states.(last_source_type, last_source_id)` after duplicate resolution,
 * rejecting contradictory multi-friendCode ownership across BOTH source tables
 * and any existing `sync_source_receipts` rows, and verifying exact key-to-owner
 * correspondence post-backfill (A-R2-07 / A-R3-09).
 */
export async function backfillSyncSourceReceipts(pool: Pool): Promise<number> {
  const { rows: conflicts } = await pool.query<{
    source_type: string;
    source_id: string;
    fc_count: string;
  }>(`
    WITH combined AS (
      SELECT source_type, source_id, friend_code
        FROM score_changes
       WHERE source_type <> '' AND source_id <> ''
      UNION ALL
      SELECT last_source_type AS source_type, last_source_id AS source_id, friend_code
        FROM sync_states
       WHERE last_source_type IS NOT NULL AND last_source_type <> ''
         AND last_source_id IS NOT NULL AND last_source_id <> ''
      UNION ALL
      SELECT source_type, source_id, friend_code
        FROM sync_source_receipts
       WHERE source_type <> '' AND source_id <> ''
    )
    SELECT source_type, source_id, count(DISTINCT friend_code)::text AS fc_count
      FROM combined
     GROUP BY source_type, source_id
    HAVING count(DISTINCT friend_code) > 1
     LIMIT 10
  `);
  if (conflicts.length > 0) {
    const desc = conflicts
      .map((c) => `${c.source_type}/${c.source_id} (${c.fc_count} users)`)
      .join(', ');
    throw new Error(
      `Contradictory sync_source_receipts ownership across migrated data: ${desc}`,
    );
  }

  await pool.query(`
    INSERT INTO sync_source_receipts (source_type, source_id, friend_code, committed_at)
    SELECT source_type, source_id, MIN(friend_code), COALESCE(MIN(committed_at), now())
      FROM (
        SELECT source_type, source_id, friend_code, observed_at AS committed_at
          FROM score_changes
         WHERE source_type <> '' AND source_id <> ''
        UNION ALL
        SELECT last_source_type AS source_type,
               last_source_id AS source_id,
               friend_code,
               COALESCE(last_merged_at, updated_at, now()) AS committed_at
          FROM sync_states
         WHERE last_source_type IS NOT NULL AND last_source_type <> ''
           AND last_source_id IS NOT NULL AND last_source_id <> ''
      ) combined
     GROUP BY source_type, source_id
    ON CONFLICT (source_type, source_id) DO NOTHING
  `);

  const { rows: mismatches } = await pool.query<{
    source_type: string;
    source_id: string;
    expected_fc: string;
    actual_fc: string | null;
  }>(`
    WITH expected_owners AS (
      SELECT DISTINCT source_type, source_id, friend_code
        FROM score_changes
       WHERE source_type <> '' AND source_id <> ''
      UNION
      SELECT DISTINCT last_source_type AS source_type, last_source_id AS source_id, friend_code
        FROM sync_states
       WHERE last_source_type IS NOT NULL AND last_source_type <> ''
         AND last_source_id IS NOT NULL AND last_source_id <> ''
    )
    SELECT e.source_type,
           e.source_id,
           e.friend_code AS expected_fc,
           r.friend_code AS actual_fc
      FROM expected_owners e
      LEFT JOIN sync_source_receipts r
        ON r.source_type = e.source_type
       AND r.source_id = e.source_id
     WHERE r.friend_code IS DISTINCT FROM e.friend_code
     LIMIT 10
  `);
  if (mismatches.length > 0) {
    const desc = mismatches
      .map(
        (m) =>
          `${m.source_type}/${m.source_id} (expected=${m.expected_fc}, actual=${m.actual_fc ?? 'missing'})`,
      )
      .join(', ');
    throw new Error(
      `sync_source_receipts ownership verification mismatch: ${desc}`,
    );
  }

  const { rows: countRows } = await pool.query<{ actual: string }>(
    `SELECT count(*)::text AS actual FROM sync_source_receipts`,
  );
  return Number(countRows[0]?.actual ?? 0);
}

const NON_PII_COLLECTIONS = new Set([
  'musics',
  'music_aliases',
  'android_app_releases',
  'android_app_release_policies',
  'daily_product_metrics',
  'dxnet_routing_control',
  'stats_card_artifacts',
  'syncs',
  'score_changes',
  'auto_update_probe_states',
  'auto_update_runs',
]);

function scrubProberProviders(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') {
    return raw;
  }
  const providers = { ...(raw as Record<string, unknown>) };
  for (const key of ['divingFish', 'lxns']) {
    const entry = providers[key];
    if (entry && typeof entry === 'object') {
      providers[key] = {
        ...(entry as Record<string, unknown>),
        error: null,
        result: null,
      };
    }
  }
  return providers;
}

function extractRawId(doc: MongoDoc): string {
  if (typeof doc._id === 'string') {
    return doc._id;
  }
  const obj = doc._id as { toHexString?: () => string; $oid?: string } | null;
  return obj?.toHexString?.() ?? obj?.$oid ?? 'sess';
}

const PII_SCRUBBERS: Record<string, (doc: MongoDoc) => MongoDoc> = {
  userentities: (doc) => ({
    ...doc,
    passwordHash: null,
    divingFishImportToken: doc.divingFishImportToken
      ? 'redacted-df-token'
      : null,
    lxnsImportToken: doc.lxnsImportToken ? 'redacted-lxns-token' : null,
    profile:
      doc.profile && typeof doc.profile === 'object'
        ? {
            ...(doc.profile as Record<string, unknown>),
            username: 'redacted-user',
            avatarUrl: null,
          }
        : null,
  }),
  auth_sessions: (doc) => ({
    ...doc,
    tokenHash: `redacted-${extractRawId(doc)}`,
    previousTokenHash: null,
    deviceLabel: 'redacted-device',
    userAgent: null,
  }),
  passkey_credentials: (doc) => ({
    ...doc,
    publicKey: Buffer.from('redacted-passkey-pub'),
    name: 'Redacted Passkey',
  }),
  qr_login_attempts: (doc) => ({
    ...doc,
    token: null,
    refreshToken: null,
    rivalName: null,
    error: null,
  }),
  sdgb_jobs: (doc) => ({
    ...doc,
    payload: { redacted: true },
    result: null,
    resultRef: null,
    resultSummary: null,
    error: null,
  }),
  jobs: (doc) => ({ ...doc, profile: null, result: null, error: null }),
  prober_export_jobs: (doc) => ({ ...doc, result: null, error: null }),
  prober_export_states: (doc) => ({
    ...doc,
    providers: scrubProberProviders(doc.providers),
  }),
  bot_statuses: (doc) => ({
    ...doc,
    friends: Array.isArray(doc.friends)
      ? (doc.friends as Record<string, unknown>[]).map((f) =>
          f && typeof f === 'object' ? { ...f, userName: null } : f,
        )
      : [],
    remark: null,
  }),
  stats_card_shares: (doc) => ({ ...doc, code: null }),
  auto_update_tasks: (doc) => ({ ...doc, lastError: null }),
};

function scrubPiiCollectionDoc(collection: string, doc: MongoDoc): MongoDoc {
  const scrubber = PII_SCRUBBERS[collection];
  if (!scrubber) {
    throw new Error(
      `Refusing --scrub-pii on collection '${collection}' without an established redaction policy`,
    );
  }
  return scrubber(doc);
}

/**
 * Centralized collection-level PII redaction applied before transformation
 * across ALL migration modes (archive COPY, live Mongo, sample JSONL) (A-R2-10).
 */
export function scrubMongoDoc(
  collection: string,
  doc: MongoDoc,
  scrubPii: boolean,
): MongoDoc {
  if (!scrubPii || NON_PII_COLLECTIONS.has(collection)) {
    return doc;
  }
  return scrubPiiCollectionDoc(collection, doc);
}
