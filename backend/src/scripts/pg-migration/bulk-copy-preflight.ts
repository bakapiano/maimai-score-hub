/**
 * Preflight & CLI argument parsing helpers for `bulk-copy-loader.ts`
 * (A02, A05, A-R2-03, A-R2-04, A-R2-05).
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { Pool } from 'pg';

import { resolvePgConnectionUrl } from '../../common/pg/pg.config';
import {
  isSafeTestDatabaseName,
  KNOWN_MIGRATION_COLLECTIONS,
  parseStrictCliFlags,
  REQUIRED_CUTOVER_COLLECTIONS,
  validateCompletePgUrl,
  verifyConfirmedDestDatabase,
} from './migration-safety';
import {
  type ArchiveCollectionMeta,
  type ArchiveCompletionSummary,
  validateFullMongoArchive,
} from './mongo-archive-reader';

export interface BulkLoadOptions {
  archivePath: string;
  pgUrl: string;
  /** Explicit MongoDB database name inside multi-database archives (A-R2-05). */
  sourceDatabase?: string;
  /** Optional explicit compression override (auto-detected from magic bytes by default). */
  gzip?: boolean;
  /** Optional expected PostgreSQL database name verified against `current_database()` (A-R2-03). */
  confirmDb?: string;
  psqlBin?: string;
  scrubPii?: boolean;
  truncate?: boolean;
  /** Explicit destructive confirmation required whenever `truncate` is true (A02). */
  confirmTruncate?: boolean;
  /** Explicit opt-in to record verified `mongo-to-pg-cutover` marker (A-R2-01). */
  recordCutover?: boolean;
  /** Allow recording cutover or importing even if required collections/tables are empty (tests only). */
  allowEmptyCutover?: boolean;
  /** Record `e2e-disposable-db` marker for disposable E2E databases (A-R4-04). */
  markDisposableE2eDb?: boolean;
  /** Allow partial or empty test fixtures during preflight (tests only, A-R3-06). */
  allowEmptySource?: boolean;
  deferIndexes?: boolean;
  /** Opt-in exclusion of the 4 ephemeral queue collections; logs exact skipped counts (A08). */
  skipEphemeralQueues?: boolean;
  /** Allow rejected malformed charts instead of failing verification (A10). */
  allowRejectedCharts?: boolean;
}

export function resolveArchiveDatabase(
  prelude: ArchiveCollectionMeta[],
  requestedDb?: string,
): string {
  const dbs = [
    ...new Set(prelude.map((m) => m.db).filter((d) => d.length > 0)),
  ].sort();
  const explicit = requestedDb?.trim();
  if (explicit) {
    if (!dbs.includes(explicit)) {
      throw new Error(
        `Requested MongoDB database '${explicit}' not found in archive prelude (available: ${dbs.join(', ') || 'none'})`,
      );
    }
    return explicit;
  }
  if (dbs.length > 1) {
    throw new Error(
      `Ambiguous multi-database MongoDB archive (${dbs.join(', ')}): specify --mongo-db <name>`,
    );
  }
  if (dbs.length === 0) {
    throw new Error('MongoDB archive prelude declares no databases');
  }
  return dbs[0];
}

export function assertNoUnappliedOplogMutations(
  summary: ArchiveCompletionSummary,
  sourceDatabase: string,
): void {
  const dbMutations = summary.oplogMutationsByDb[sourceDatabase] ?? 0;
  const globalMutations = summary.oplogMutationsByDb['*'] ?? 0;
  const total = dbMutations + globalMutations;
  if (total > 0) {
    throw new Error(
      `Refusing archive migration: archive contains ${total} unapplied oplog mutation(s) affecting '${sourceDatabase}'. Use a write-fenced mongodump snapshot or replay the oplog before migrating.`,
    );
  }
}

export function validateArchiveSelectedCollections(
  preludeCollections: ArchiveCollectionMeta[],
  sourceDatabase: string,
  docCountsByNamespace: Record<string, number>,
  options: { allowEmptySource?: boolean; allowEmptyCutover?: boolean } = {},
): void {
  const dbCollections = new Set(
    preludeCollections
      .filter((m) => m.db === sourceDatabase)
      .map((m) => m.collection),
  );
  const recognized = [...dbCollections].filter((c) =>
    KNOWN_MIGRATION_COLLECTIONS.has(c),
  );
  if (recognized.length === 0) {
    throw new Error(
      `MongoDB archive database '${sourceDatabase}' contains no recognized application collections (declared: ${[...dbCollections].sort().join(', ') || 'none'})`,
    );
  }
  if (options.allowEmptySource || options.allowEmptyCutover) {
    return;
  }
  const missing = REQUIRED_CUTOVER_COLLECTIONS.filter(
    (c) => !dbCollections.has(c),
  );
  if (missing.length > 0) {
    throw new Error(
      `MongoDB archive database '${sourceDatabase}' is missing mandatory collection(s): ${missing.join(', ')}`,
    );
  }
  const empty = REQUIRED_CUTOVER_COLLECTIONS.filter(
    (c) => (docCountsByNamespace[`${sourceDatabase}.${c}`] ?? 0) <= 0,
  );
  if (empty.length > 0) {
    throw new Error(
      `MongoDB archive database '${sourceDatabase}' has empty mandatory collection(s): ${empty.join(', ')}`,
    );
  }
}

export async function preflightBulkArchiveLoad(
  options: BulkLoadOptions,
  psqlBin: string,
  pool: Pool,
): Promise<{
  database: string;
  sourceDatabase: string;
  preludeCollections: ArchiveCollectionMeta[];
}> {
  validateCompletePgUrl(options.pgUrl, '--pg-url');
  if (options.recordCutover && options.scrubPii) {
    throw new Error(
      'Refusing --record-cutover: --scrub-pii imports cannot certify production cutover',
    );
  }
  if (options.recordCutover && options.markDisposableE2eDb) {
    throw new Error(
      'Refusing to combine --record-cutover with --mark-disposable-e2e',
    );
  }
  if (options.markDisposableE2eDb) {
    const urlDb = decodeURIComponent(
      new URL(options.pgUrl).pathname.replace(/^\/+/, ''),
    );
    if (!isSafeTestDatabaseName(urlDb)) {
      throw new Error(
        `Refusing --mark-disposable-e2e against non-test database '${urlDb}'`,
      );
    }
  }
  if (options.truncate && !options.confirmTruncate) {
    throw new Error(
      'Refusing destructive --truncate without explicit confirmation (--confirm-truncate / confirmTruncate: true)',
    );
  }
  if (!existsSync(options.archivePath)) {
    throw new Error(`MongoDB archive not found: ${options.archivePath}`);
  }
  // A-R4-02 + A-R4-05: Always validate full archive integrity, unapplied oplog
  // mutations, and mandatory collection doc counts BEFORE marker mutation in
  // BOTH truncating and non-truncating modes.
  const full = await validateFullMongoArchive(options.archivePath, {
    gzip: options.gzip,
  });
  const sourceDatabase = resolveArchiveDatabase(
    full.prelude,
    options.sourceDatabase,
  );
  assertNoUnappliedOplogMutations(full.summary, sourceDatabase);
  validateArchiveSelectedCollections(
    full.prelude,
    sourceDatabase,
    full.docCountsByNamespace,
    {
      allowEmptySource: options.allowEmptySource,
      allowEmptyCutover: options.allowEmptyCutover,
    },
  );
  const psqlCheck = spawnSync(psqlBin, ['--version'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (psqlCheck.error || psqlCheck.status !== 0) {
    throw new Error(
      `psql binary unavailable (${psqlBin}): ${
        psqlCheck.error?.message ?? psqlCheck.stderr.trim()
      }`,
    );
  }
  const database = await verifyConfirmedDestDatabase(
    pool,
    options.pgUrl,
    options.confirmDb,
  );
  if (options.markDisposableE2eDb && !isSafeTestDatabaseName(database)) {
    throw new Error(
      `Refusing --mark-disposable-e2e against non-test database '${database}'`,
    );
  }
  return { database, sourceDatabase, preludeCollections: full.prelude };
}

const BULK_VALUE_FLAGS = new Set([
  '--archive',
  '--mongo-db',
  '--pg-url',
  '--confirm-db',
]);

const BULK_BOOL_FLAGS = new Set([
  '--scrub-pii',
  '--truncate',
  '--confirm-truncate',
  '--record-cutover',
  '--allow-empty-cutover',
  '--mark-disposable-e2e',
  '--allow-empty-source',
  '--no-defer-indexes',
  '--skip-ephemeral-queues',
  '--allow-rejected-charts',
]);

export function parseBulkCliArgs(argv: string[]): BulkLoadOptions {
  const parsed = parseStrictCliFlags(argv, BULK_VALUE_FLAGS, BULK_BOOL_FLAGS);
  const archivePath = parsed.values.get('--archive') ?? '';
  if (!archivePath) {
    throw new Error(
      'Usage: --archive <path.archive.gz> [--mongo-db <name>] [--pg-url <url>] [--confirm-db <db>] [--scrub-pii] [--truncate --confirm-truncate] [--skip-ephemeral-queues]',
    );
  }
  const pgUrl =
    parsed.values.get('--pg-url') ??
    resolvePgConnectionUrl(process.env, {
      host: '127.0.0.1',
      port: 55432,
      database: 'maimai_bench',
      user: 'maimai',
      password: 'maimai-local-dev',
    });
  validateCompletePgUrl(pgUrl, '--pg-url');
  return {
    archivePath,
    sourceDatabase: parsed.values.get('--mongo-db'),
    confirmDb: parsed.values.get('--confirm-db'),
    pgUrl,
    scrubPii: parsed.booleans.has('--scrub-pii'),
    truncate: parsed.booleans.has('--truncate'),
    confirmTruncate: parsed.booleans.has('--confirm-truncate'),
    recordCutover: parsed.booleans.has('--record-cutover'),
    allowEmptyCutover: parsed.booleans.has('--allow-empty-cutover'),
    markDisposableE2eDb: parsed.booleans.has('--mark-disposable-e2e'),
    allowEmptySource: parsed.booleans.has('--allow-empty-source'),
    deferIndexes: !parsed.booleans.has('--no-defer-indexes'),
    skipEphemeralQueues: parsed.booleans.has('--skip-ephemeral-queues'),
    allowRejectedCharts: parsed.booleans.has('--allow-rejected-charts'),
  };
}
