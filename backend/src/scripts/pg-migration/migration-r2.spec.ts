import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Pool, PoolClient } from 'pg';

import {
  DXNET_V2_CUTOVER_KEY,
  runDeployReadiness,
} from '../migrate-dxnet-routing-indexes';
import { parseMigrateArgs } from '../migrate-mongo-to-pg';
import {
  parseBulkCliArgs,
  preflightBulkArchiveLoad,
  resolveArchiveDatabase,
} from './bulk-copy-loader';
import { resolveExplicitMongoDb, validateJsonlSource } from './doc-sources';
import { parseLoadtestArgs } from './loadtest-pg';
import {
  backfillSyncSourceReceipts,
  beginDestructiveReload,
  finalizeMigrationMarkers,
  MONGO_TO_PG_CUTOVER_KEY,
  PG_FRESH_BOOTSTRAP_KEY,
  PG_MIGRATION_IN_PROGRESS_KEY,
} from './migration-safety';
import { PsqlCopyPipe } from './psql-copy-pipe';

function makeR2ReadinessPool(opts: {
  markers: Record<string, Record<string, unknown> | null>;
  activeLegacyJobs?: number;
  nonEmptyTable?: string;
}) {
  const queries: string[] = [];
  const handleQuery = (sql: string) => {
    queries.push(sql.replace(/\s+/g, ' ').trim());
    if (
      sql.includes('pg_try_advisory_lock') ||
      sql.includes('pg_try_advisory_xact_lock')
    ) {
      return Promise.resolve({ rows: [{ locked: true }] });
    }
    if (sql.includes('FROM pg_inherits')) {
      return Promise.resolve({ rows: [] });
    }
    if (sql.includes('to_regclass')) {
      return Promise.resolve({ rows: [{ oid: null }] });
    }
    if (sql.includes('FROM schema_migrations WHERE key IN')) {
      const rows = Object.entries(opts.markers).map(([key, details]) => ({
        key,
        details,
      }));
      return Promise.resolve({ rows });
    }
    if (sql.includes('FROM schema_migrations WHERE key = $1')) {
      return Promise.resolve({
        rows: opts.markers[DXNET_V2_CUTOVER_KEY]
          ? [{ key: DXNET_V2_CUTOVER_KEY }]
          : [],
      });
    }
    if (
      sql.includes('SELECT count(*)::int AS cnt') &&
      sql.includes('FROM jobs')
    ) {
      return Promise.resolve({ rows: [{ cnt: opts.activeLegacyJobs ?? 0 }] });
    }
    if (sql.includes('SELECT count(*)::text AS cnt FROM')) {
      const isNonEmpty =
        opts.nonEmptyTable && sql.includes(`"${opts.nonEmptyTable}"`);
      return Promise.resolve({ rows: [{ cnt: isNonEmpty ? '5' : '0' }] });
    }
    if (sql.includes('UPDATE jobs')) {
      return Promise.resolve({
        rowCount: opts.activeLegacyJobs ?? 0,
        rows: [],
      });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  };
  const client = {
    query: jest.fn(handleQuery),
    release: jest.fn(),
  } as unknown as PoolClient;
  const pool = {
    connect: jest.fn(() => Promise.resolve(client)),
    query: jest.fn(handleQuery),
  } as unknown as Pool;
  return { pool, queries };
}

describe('Round 2 cutover markers & readiness gates (A-R2-01, A-R2-02, A-R2-09, A-R2-12)', () => {
  it('A-R2-01: rejects sample-jsonl / scrubPii / empty tables for --record-cutover and validates marker details', async () => {
    const fakePool = { connect: jest.fn() } as unknown as Pool;
    await expect(
      finalizeMigrationMarkers(fakePool, {
        runId: 'run-r2-1',
        mode: 'sample-jsonl',
        recordCutover: true,
        scrubPii: false,
        allowEmptyCutover: true,
        sourceCounts: {},
        pgCounts: { users: 1, sync_states: 1, musics: 1 },
        userScoresDigest: '0:0',
        receiptsCount: 0,
      }),
    ).rejects.toThrow(/sample-jsonl mode is permanently ineligible/);

    await expect(
      finalizeMigrationMarkers(fakePool, {
        runId: 'run-r2-2',
        mode: 'archive-copy',
        recordCutover: true,
        scrubPii: false,
        allowEmptyCutover: false,
        sourceCounts: {},
        pgCounts: { users: 0, sync_states: 0, musics: 0 },
        userScoresDigest: '0:0',
        receiptsCount: 0,
      }),
    ).rejects.toThrow(/required table\(s\) are empty/);

    // Readiness rejects a non-verified or sample-jsonl cutover marker
    const badMarker = makeR2ReadinessPool({
      markers: {
        [MONGO_TO_PG_CUTOVER_KEY]: { mode: 'sample-jsonl', verified: true },
      },
    });
    await expect(runDeployReadiness(badMarker.pool, {})).rejects.toThrow(
      /not a verified archive-copy\/live-mongo cutover/,
    );
  });

  it('A-R2-02 + A-R2-12: beginDestructiveReload clears markers & sets in-progress; readiness rejects in-progress & non-empty bootstrap', async () => {
    const executed: string[] = [];
    const client = {
      query: jest.fn((sql: string) => {
        executed.push(sql.replace(/\s+/g, ' ').trim());
        return Promise.resolve({ rows: [] });
      }),
      release: jest.fn(),
    } as unknown as PoolClient;
    const pool = {
      connect: jest.fn(() => Promise.resolve(client)),
    } as unknown as Pool;

    await beginDestructiveReload(
      pool,
      ['users', 'sync_states'],
      'archive-copy',
    );
    expect(
      executed.some((s) => s.includes('DELETE FROM schema_migrations')),
    ).toBe(true);
    expect(
      executed.some((s) => s.includes('TRUNCATE TABLE users, sync_states')),
    ).toBe(true);

    const inProg = makeR2ReadinessPool({
      markers: {
        [PG_MIGRATION_IN_PROGRESS_KEY]: { mode: 'archive-copy' },
        [MONGO_TO_PG_CUTOVER_KEY]: { mode: 'archive-copy', verified: true },
      },
    });
    await expect(runDeployReadiness(inProg.pool, {})).rejects.toThrow(
      /mongo-to-pg-in-progress/,
    );

    const nonEmptyBoot = makeR2ReadinessPool({
      markers: {},
      nonEmptyTable: 'users',
    });
    await expect(
      runDeployReadiness(nonEmptyBoot.pool, {
        ALLOW_FRESH_PG_BOOTSTRAP: 'true',
      }),
    ).rejects.toThrow(/non-empty database: table 'users'/);

    const existingBoot = makeR2ReadinessPool({
      markers: {
        [PG_FRESH_BOOTSTRAP_KEY]: {
          mode: 'fresh_bootstrap',
          verifiedEmpty: true,
        },
      },
    });
    const res = await runDeployReadiness(existingBoot.pool, {});
    expect(res.cutoverMode).toBe('fresh_bootstrap');
  });

  it('A-R2-09: always checks active legacy jobs even after dxnet-routing-v2-cutover marker exists', async () => {
    const withExistingV2 = makeR2ReadinessPool({
      markers: {
        [MONGO_TO_PG_CUTOVER_KEY]: { mode: 'archive-copy', verified: true },
        [DXNET_V2_CUTOVER_KEY]: { canceledLegacyJobs: 0 },
      },
      activeLegacyJobs: 2,
    });
    await expect(
      runDeployReadiness(withExistingV2.pool, {
        DXNET_V2_CUTOVER_CONFIRMED: 'false',
      }),
    ).rejects.toThrow(/DXNET_V2_CUTOVER_CONFIRMED=true/);
  });
});

describe('Round 2 CLI, archive DB, receipts, pipe & loadtest guards (A-R2-03..07, 11, 17, 23)', () => {
  it('A-R2-03 + A-R2-05 + A-R2-11 + A-R2-23: rejects missing CLI flag values, multi-DB archives, implicit mongo DB, and prod redis prefix', () => {
    expect(() =>
      parseMigrateArgs(['--from-sample', 's.jsonl', '--pg-url']),
    ).toThrow(/Missing or invalid value for CLI flag --pg-url/);
    expect(() =>
      parseBulkCliArgs(['--archive', 'a.gz', '--pg-url', '--truncate']),
    ).toThrow(/Missing or invalid value for CLI flag --pg-url/);

    expect(() =>
      resolveArchiveDatabase([
        { db: 'prod', collection: 'userentities', size: 1, type: 'collection' },
        {
          db: 'staging',
          collection: 'userentities',
          size: 1,
          type: 'collection',
        },
      ]),
    ).toThrow(/Ambiguous multi-database/);
    expect(
      resolveArchiveDatabase(
        [
          {
            db: 'prod',
            collection: 'userentities',
            size: 1,
            type: 'collection',
          },
          {
            db: 'staging',
            collection: 'userentities',
            size: 1,
            type: 'collection',
          },
        ],
        'prod',
      ),
    ).toBe('prod');

    expect(() => resolveExplicitMongoDb('mongodb://127.0.0.1:27017')).toThrow(
      /explicit database name/,
    );
    expect(resolveExplicitMongoDb('mongodb://127.0.0.1:27017/maimai_web')).toBe(
      'maimai_web',
    );

    expect(() =>
      parseLoadtestArgs([
        '--pg-url',
        'postgres://u:p@127.0.0.1:55432/bench',
        '--redis-prefix',
        'maimai:',
      ]),
    ).toThrow(/production REDIS_KEY_PREFIX/);
    const lt = parseLoadtestArgs([
      '--pg-url',
      'postgres://u:p@127.0.0.1:55432/bench',
    ]);
    expect(lt.redisKeyPrefix).toMatch(/^loadtest:/);
  });

  it('A-R2-04 + A-R2-07: validates full JSONL/archive before truncate and rejects conflicting receipt ownership', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'r2-preflight-'));
    try {
      const badJsonl = join(tmp, 'bad.jsonl');
      writeFileSync(badJsonl, '{"c":"users","d":{"_id":"1"}}\n{broken-json');
      await expect(validateJsonlSource(badJsonl)).rejects.toThrow();

      // Prelude-only archive must fail preflight when truncate=true BEFORE touching PG
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const bson = require('bson') as {
        serialize: (d: Record<string, unknown>) => Uint8Array;
      };
      const magic = Buffer.alloc(4);
      magic.writeUInt32LE(0x8199e26d, 0);
      const term = Buffer.alloc(4);
      term.writeInt32LE(-1, 0);
      const preludeOnly = join(tmp, 'prelude.archive');
      writeFileSync(
        preludeOnly,
        Buffer.concat([
          magic,
          Buffer.from(bson.serialize({ version: '0.1' })),
          Buffer.from(
            bson.serialize({ db: 'prod', collection: 'userentities' }),
          ),
          term,
        ]),
      );
      const queryFn = jest.fn();
      const fakePool = { query: queryFn } as unknown as Pool;
      await expect(
        preflightBulkArchiveLoad(
          {
            archivePath: preludeOnly,
            pgUrl: 'postgres://u:p@127.0.0.1:55432/bench',
            truncate: true,
            confirmTruncate: true,
          },
          'psql',
          fakePool,
        ),
      ).rejects.toThrow(/missing per-collection EOF markers/);
      expect(queryFn).not.toHaveBeenCalled();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    const conflictPool = {
      query: jest.fn(() =>
        Promise.resolve({
          rows: [
            {
              source_type: 'dxnet_update_score',
              source_id: 'j1',
              fc_count: '2',
            },
          ],
        }),
      ),
    } as unknown as Pool;
    await expect(backfillSyncSourceReceipts(conflictPool)).rejects.toThrow(
      /Contradictory sync_source_receipts ownership/,
    );
  });
});

describe('Round 2 PsqlCopyPipe delivery integrity (A-R2-17)', () => {
  it('A-R2-17: PsqlCopyPipe fails close() when stdin hits EPIPE + close even if child exits 0', async () => {
    const fakeProc = Object.assign(new EventEmitter(), {
      stdin: Object.assign(new EventEmitter(), {
        destroyed: false,
        writable: true,
        writableEnded: false,
        write: (_chunk: string, cb?: (err?: Error | null) => void) => {
          setImmediate(() => {
            const epipe = Object.assign(new Error('write EPIPE'), {
              code: 'EPIPE',
            });
            fakeProc.stdin.emit('error', epipe);
            fakeProc.stdin.emit('close');
            cb?.(epipe);
            fakeProc.emit('close', 0);
          });
          return false;
        },
        end: (cb?: () => void) => cb?.(),
        destroy: () => undefined,
      }),
      stderr: new EventEmitter(),
      kill: () => undefined,
    }) as unknown as ChildProcessWithoutNullStreams;

    const pipe = new PsqlCopyPipe(
      'psql',
      'postgres://u:p@127.0.0.1:5432/db',
      'users',
      ['id'],
      () => fakeProc,
    );
    await pipe.writeLine(['u1']);
    await expect(pipe.close()).rejects.toThrow(/EPIPE/);
    expect(pipe.acknowledgedRows).toBe(0);
  });
});
