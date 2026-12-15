import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Writable } from 'node:stream';

import type { Pool, PoolClient } from 'pg';

import {
  assertSafeTestDatabase,
  configureIsolatedE2ePgEnv,
  E2E_DISPOSABLE_DB_MARKER_KEY,
  isSafeTestDatabaseName,
} from '../../../test/e2e-db-guard';
import { runDeployReadiness } from '../migrate-dxnet-routing-indexes';
import {
  parseMigrateArgs,
  runMongoToPgMigration,
} from '../migrate-mongo-to-pg';
import { parseBulkCliArgs, preflightBulkArchiveLoad } from './bulk-copy-loader';
import { mapScoreChangeLine } from './bulk-copy-mappers';
import { resolveExplicitMongoDb, validateJsonlSource } from './doc-sources';
import {
  acquireMigrationLifecycleLock,
  assertEmptyDestinationTables,
  backfillSyncSourceReceipts,
  beginDestructiveReload,
  finalizeMigrationMarkers,
  markMigrationInProgress,
  MONGO_TO_PG_CUTOVER_KEY,
  PG_FRESH_BOOTSTRAP_KEY,
  PG_MIGRATION_IN_PROGRESS_KEY,
} from './migration-safety';
import {
  crc64Ecma,
  streamMongoArchive,
  validateFullMongoArchive,
} from './mongo-archive-reader';
import { PsqlCopyPipe } from './psql-copy-pipe';
import { parseScoreChange, toScoreChange } from './transform';

type BsonModule = {
  serialize: (doc: Record<string, unknown>) => Uint8Array;
  Long: { fromBigInt: (v: bigint, unsigned?: boolean) => unknown };
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const bson = require('bson') as BsonModule;

function bsonDoc(doc: Record<string, unknown>): Buffer {
  return Buffer.from(bson.serialize(doc));
}

function magicBuf(): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(0x8199e26d, 0);
  return b;
}

function termBuf(): Buffer {
  const b = Buffer.alloc(4);
  b.writeInt32LE(-1, 0);
  return b;
}

function crcLong(v: bigint): unknown {
  return bson.Long.fromBigInt(BigInt.asIntN(64, v));
}

function handleMarkerTableQuery(
  markers: Map<string, Record<string, unknown>>,
  norm: string,
  params: unknown[],
): { rows: unknown[]; rowCount?: number } | null {
  if (
    norm.startsWith('SELECT') &&
    norm.includes('FROM schema_migrations WHERE key IN')
  ) {
    const rows = (params as string[])
      .filter((k) => markers.has(k))
      .map((k) => ({ key: k, details: markers.get(k) ?? null }));
    return { rows };
  }
  if (norm.startsWith('DELETE FROM schema_migrations WHERE key IN')) {
    for (const k of params as string[]) {
      markers.delete(k);
    }
    return { rows: [], rowCount: params.length };
  }
  if (
    norm.startsWith('DELETE FROM schema_migrations') &&
    norm.includes("details->>'runId' = $2")
  ) {
    const key = String(params[0]);
    const existing = markers.get(key);
    if (existing && existing.runId === String(params[1])) {
      markers.delete(key);
      return { rows: [{ key }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }
  if (norm.startsWith('DELETE FROM schema_migrations WHERE key = $1')) {
    const existed = markers.delete(String(params[0]));
    return { rows: [], rowCount: existed ? 1 : 0 };
  }
  if (norm.startsWith('INSERT INTO schema_migrations')) {
    const key = String(params[0]);
    const details = JSON.parse(String(params[1])) as Record<string, unknown>;
    if (norm.includes('ON CONFLICT (key) DO NOTHING') && markers.has(key)) {
      return { rows: [], rowCount: 0 };
    }
    markers.set(key, details);
    return { rows: [{ key }], rowCount: 1 };
  }
  return null;
}

function lockKeyFromSql(norm: string, params: unknown[]): string {
  if (params.length > 0 && typeof params[0] === 'string') {
    return params[0];
  }
  const match = /hashtext\('([^']+)'\)/.exec(norm);
  return match ? match[1] : 'default';
}

/** Stateful in-memory PG mock tracking session advisory locks + schema_migrations rows. */
function makeStatefulMarkerPool() {
  const locks = new Map<string, object>();
  const markers = new Map<string, Record<string, unknown>>();
  const handleQuery = (
    clientRef: object,
    sql: string,
    params: unknown[] = [],
  ) => {
    const norm = sql.replace(/\s+/g, ' ').trim();
    if (norm.includes('pg_try_advisory_lock(')) {
      const key = lockKeyFromSql(norm, params);
      const holder = locks.get(key);
      if (holder && holder !== clientRef) {
        return Promise.resolve({ rows: [{ locked: false }] });
      }
      locks.set(key, clientRef);
      return Promise.resolve({ rows: [{ locked: true }] });
    }
    if (norm.includes('pg_advisory_unlock(')) {
      const key = lockKeyFromSql(norm, params);
      if (locks.get(key) === clientRef) {
        locks.delete(key);
      }
      return Promise.resolve({ rows: [{ pg_advisory_unlock: true }] });
    }
    if (norm.includes('pg_try_advisory_xact_lock(')) {
      const key = lockKeyFromSql(norm, params);
      const holder = locks.get(key);
      return Promise.resolve({
        rows: [{ locked: !holder || holder === clientRef }],
      });
    }
    const markerRes = handleMarkerTableQuery(markers, norm, params);
    if (markerRes) {
      return Promise.resolve(markerRes);
    }
    if (norm.includes('to_regclass')) {
      return Promise.resolve({ rows: [{ oid: null }] });
    }
    if (norm.includes('SELECT count(*)::text AS cnt FROM')) {
      return Promise.resolve({ rows: [{ cnt: '0' }] });
    }
    if (norm.includes('SELECT count(*)::int AS cnt FROM jobs')) {
      return Promise.resolve({ rows: [{ cnt: 0 }] });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  };

  const pool = {
    connect: jest.fn(() => {
      const token = {};
      const client = {
        query: jest.fn((sql: string, params?: unknown[]) =>
          handleQuery(token, sql, params),
        ),
        release: jest.fn(() => {
          for (const [k, v] of locks.entries()) {
            if (v === token) {
              locks.delete(k);
            }
          }
        }),
      } as unknown as PoolClient;
      return Promise.resolve(client);
    }),
    query: jest.fn((sql: string, params?: unknown[]) =>
      handleQuery({}, sql, params),
    ),
  } as unknown as Pool;
  return { pool, markers };
}

describe('Round 3 CLI, upfront validation & replica-set URI (A-R3-01, A-R3-10, A-R3-19)', () => {
  it('A-R3-01: normalizes --flag=value and rejects unknown, duplicate, and contradictory CLI flags', () => {
    const mig = parseMigrateArgs([
      '--from-sample=sample.jsonl',
      '--pg-url=postgres://u:p@127.0.0.1:55432/target_db',
      '--confirm-db=target_db',
      '--truncate',
      '--confirm-truncate',
    ]);
    expect(mig.fromSample).toBe('sample.jsonl');
    expect(mig.pgUrl).toBe('postgres://u:p@127.0.0.1:55432/target_db');
    expect(mig.confirmDb).toBe('target_db');

    const bulk = parseBulkCliArgs([
      '--archive=dump.archive.gz',
      '--pg-url=postgres://u:p@127.0.0.1:55432/bench_db',
      '--confirm-db=bench_db',
    ]);
    expect(bulk.archivePath).toBe('dump.archive.gz');
    expect(bulk.pgUrl).toBe('postgres://u:p@127.0.0.1:55432/bench_db');
    expect(bulk.confirmDb).toBe('bench_db');

    expect(() =>
      parseMigrateArgs(['--from-sample', 's.jsonl', '--unknown-flag']),
    ).toThrow(/Unknown CLI flag/);
    expect(() =>
      parseBulkCliArgs(['--archive', 'a.gz', '--typo-url=postgres://a/b']),
    ).toThrow(/Unknown CLI flag/);
    expect(() =>
      parseMigrateArgs(['--from-sample', 's.jsonl', '--truncate=true']),
    ).toThrow(/does not accept a value/);
    expect(() =>
      parseMigrateArgs([
        '--from-sample',
        's.jsonl',
        '--pg-url=postgres://u:p@h:5432/a',
        '--pg-url=postgres://u:p@h:5432/b',
      ]),
    ).toThrow(/Duplicate CLI flag/);
    expect(() =>
      parseMigrateArgs([
        '--from-sample',
        's.jsonl',
        '--from-mongo-archive',
        'a.gz',
      ]),
    ).toThrow(/Contradictory source/);
  });

  it('A-R3-10: archive mode rejects --scrub-pii + --record-cutover upfront before touching PG or archive', async () => {
    await expect(
      runMongoToPgMigration({
        fromMongoArchive: '/nonexistent-should-not-be-opened.archive.gz',
        pgUrl: 'postgres://u:p@127.0.0.1:55432/bench_db',
        scrubPii: true,
        recordCutover: true,
        truncate: true,
        confirmTruncate: true,
      }),
    ).rejects.toThrow(/--scrub-pii imports cannot certify production cutover/);
  });

  it('A-R3-19: resolveExplicitMongoDb supports replica-set seed lists and rejects implicit DB', () => {
    expect(
      resolveExplicitMongoDb(
        'mongodb://a.example:27017,b.example:27017/maimai_web?replicaSet=rs0',
      ),
    ).toBe('maimai_web');
    expect(
      resolveExplicitMongoDb(
        'mongodb+srv://user:pass@cluster.example.net/maimai_prod?retryWrites=true',
      ),
    ).toBe('maimai_prod');
    expect(() =>
      resolveExplicitMongoDb(
        'mongodb://a.example:27017,b.example:27017/?replicaSet=rs0',
      ),
    ).toThrow(/explicit database name/);
  });
});

describe('Round 3 concurrency lock, runId ownership & bootstrap invalidation (A-R3-02, A-R3-07, A-R3-08)', () => {
  it('A-R3-02: session lock blocks concurrent runs, readiness checks, and stale-runId finalization', async () => {
    const { pool, markers } = makeStatefulMarkerPool();
    const lockA = await acquireMigrationLifecycleLock(pool, 'run-A');

    // Concurrent migration B cannot acquire the session lifecycle lock
    await expect(acquireMigrationLifecycleLock(pool, 'run-B')).rejects.toThrow(
      /currently holds/,
    );
    // Deploy readiness fails fast while session lock is held
    await expect(runDeployReadiness(pool, {})).rejects.toThrow(
      /currently holds/,
    );

    await beginDestructiveReload(
      lockA.client,
      ['users'],
      'archive-copy',
      lockA.runId,
    );
    expect(markers.get(PG_MIGRATION_IN_PROGRESS_KEY)?.runId).toBe('run-A');

    // Even if another caller tries to finalize with wrong runId, rowCount===0 rejects it!
    await expect(
      finalizeMigrationMarkers(lockA.client, {
        runId: 'stale-run-X',
        mode: 'archive-copy',
        recordCutover: true,
        scrubPii: false,
        allowEmptyCutover: true,
        sourceCounts: {},
        pgCounts: { users: 1, sync_states: 1, musics: 1 },
        userScoresDigest: '0:0',
        receiptsCount: 0,
      }),
    ).rejects.toThrow(/owned by another migration run/);
    expect(markers.has(PG_MIGRATION_IN_PROGRESS_KEY)).toBe(true);
    expect(markers.has(MONGO_TO_PG_CUTOVER_KEY)).toBe(false);

    // Matching runId succeeds and writes verified cutover
    await expect(
      finalizeMigrationMarkers(lockA.client, {
        runId: lockA.runId,
        mode: 'archive-copy',
        recordCutover: true,
        scrubPii: false,
        allowEmptyCutover: true,
        sourceCounts: {},
        pgCounts: { users: 1, sync_states: 1, musics: 1 },
        userScoresDigest: '0:0',
        receiptsCount: 0,
      }),
    ).resolves.toBe(true);
    await lockA.release();

    const readiness = await runDeployReadiness(pool, {});
    expect(readiness.cutoverMode).toBe('verified_migration');
  });

  it('A-R3-08: non-truncating sample import invalidates pre-existing pg-fresh-bootstrap certificate', async () => {
    const { pool, markers } = makeStatefulMarkerPool();
    // 1. Fresh bootstrap succeeds
    const bootRes = await runDeployReadiness(pool, {
      ALLOW_FRESH_PG_BOOTSTRAP: 'true',
    });
    expect(bootRes.cutoverMode).toBe('fresh_bootstrap');
    expect(markers.has(PG_FRESH_BOOTSTRAP_KEY)).toBe(true);

    // 2. Non-truncating sample import starts -> clears pg-fresh-bootstrap atomically
    const lock = await acquireMigrationLifecycleLock(pool, 'sample-run-1');
    await markMigrationInProgress(lock.client, 'sample-jsonl', lock.runId);
    expect(markers.has(PG_FRESH_BOOTSTRAP_KEY)).toBe(false);

    // 3. Uncertified sample finalize clears in-progress marker only
    await finalizeMigrationMarkers(lock.client, {
      runId: lock.runId,
      mode: 'sample-jsonl',
      recordCutover: false,
      scrubPii: false,
      allowEmptyCutover: false,
      sourceCounts: {},
      pgCounts: { users: 1 },
      userScoresDigest: '0:0',
      receiptsCount: 0,
    });
    await lock.release();

    // 4. Readiness MUST now refuse without ALLOW_FRESH_PG_BOOTSTRAP (no surviving bootstrap!)
    await expect(runDeployReadiness(pool, {})).rejects.toThrow(
      /mongo-to-pg-cutover.*missing/i,
    );
  });

  it('A-R3-07: shared assertEmptyDestinationTables rejects non-empty table', async () => {
    const nonEmptyPool = {
      query: jest.fn((sql: string) =>
        Promise.resolve({
          rows: [{ c: sql.includes('"musics"') ? '3' : '0' }],
        }),
      ),
    } as unknown as Pool;
    await expect(assertEmptyDestinationTables(nonEmptyPool)).rejects.toThrow(
      /Destination table 'musics' is non-empty \(3 rows\)/,
    );
  });
});

describe('Round 3 PsqlCopyPipe real backpressure (A-R3-05)', () => {
  it('completes without deadlock on a real Writable with tiny highWaterMark=16', async () => {
    const received: string[] = [];
    const slowStdin = new Writable({
      highWaterMark: 16,
      write(chunk: Buffer, _enc, cb) {
        received.push(chunk.toString('utf8'));
        setTimeout(() => cb(), 5);
      },
    });
    const fakeProc = Object.assign(new EventEmitter(), {
      stdin: slowStdin,
      stderr: new EventEmitter(),
      kill: () => undefined,
    }) as unknown as ChildProcessWithoutNullStreams;
    slowStdin.on('finish', () => {
      setImmediate(() => fakeProc.emit('close', 0));
    });

    const pipe = new PsqlCopyPipe(
      'psql',
      'postgres://u:p@127.0.0.1:5432/db',
      'user_scores',
      ['a', 'b'],
      () => fakeProc,
    );
    for (let i = 0; i < 40; i += 1) {
      await pipe.writeLine([`row-${i}`, 'x'.repeat(64)]);
      await pipe.flush();
    }
    await pipe.close();
    expect(pipe.rows).toBe(40);
    expect(pipe.acknowledgedRows).toBe(40);
    expect(received.join('').split('\n').filter(Boolean)).toHaveLength(40);
  });

  it('completes without deadlock with a real Node child process consuming > 262,145 bytes', async () => {
    const pipe = new PsqlCopyPipe(
      process.execPath,
      'unused',
      'user_scores',
      ['k', 'v'],
      (bin) =>
        spawn(bin, ['-e', 'process.stdin.resume();'], {
          stdio: ['pipe', 'pipe', 'pipe'],
        }),
    );
    const payload = 'z'.repeat(1024);
    for (let i = 0; i < 320; i += 1) {
      await pipe.writeLine([`u-${i}`, payload]);
    }
    await pipe.close();
    expect(pipe.rows).toBe(320);
    expect(pipe.acknowledgedRows).toBe(320);
  });
});

describe('Round 3 archive & JSONL preflight, oplog, TS 8.3+, strict CRC & score_changes (A-R3-06, 09, 13..16)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'r3-archive-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('A-R3-06: rejects unrelated admin-only archives and empty/unknown-collection JSONL before PG', async () => {
    const emptyJsonl = join(tempDir, 'empty.jsonl');
    writeFileSync(emptyJsonl, '   \n\n');
    await expect(validateJsonlSource(emptyJsonl)).rejects.toThrow(/0 records/);

    const unknownJsonl = join(tempDir, 'unknown.jsonl');
    writeFileSync(unknownJsonl, '{"c":"unknown_collection","d":{"_id":"1"}}\n');
    await expect(validateJsonlSource(unknownJsonl)).rejects.toThrow(
      /no recognized application collections/,
    );

    const adminDoc = bsonDoc({ _id: 'admin.root', user: 'root' });
    const adminArchive = join(tempDir, 'admin-only.archive');
    writeFileSync(
      adminArchive,
      Buffer.concat([
        magicBuf(),
        bsonDoc({ version: '0.1', server_version: '7.0.14' }),
        bsonDoc({ db: 'admin', collection: 'system.users', size: 1 }),
        termBuf(),
        bsonDoc({ db: 'admin', collection: 'system.users' }),
        adminDoc,
        termBuf(),
        bsonDoc({
          db: 'admin',
          collection: 'system.users',
          EOF: true,
          CRC: crcLong(crc64Ecma(adminDoc)),
        }),
        termBuf(),
      ]),
    );
    const queryFn = jest.fn();
    await expect(
      preflightBulkArchiveLoad(
        {
          archivePath: adminArchive,
          pgUrl: 'postgres://u:p@127.0.0.1:55432/bench',
          truncate: true,
          confirmTruncate: true,
        },
        'psql',
        { query: queryFn } as unknown as Pool,
      ),
    ).rejects.toThrow(/no recognized application collections/);
    expect(queryFn).not.toHaveBeenCalled();
  });
});

describe('Round 3 archive oplog, TS 8.3+ & strict CRC (A-R3-13..15)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'r3-archive-crc-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('A-R3-13 + A-R3-14 + A-R3-15: handles upstream db=""/oplog, Mongo 8.3 viewless TS, and rejects missing/malformed CRCs', async () => {
    // 1. Upstream mongodump --oplog (db="", collection="oplog") + MongoDB 8.3 viewless time-series
    const tsDoc = bsonDoc({ _id: 'ts1', value: 42 });
    const opDoc = bsonDoc({ op: 'n', ns: '' });
    const m83Archive = join(tempDir, 'mongo83-oplog.archive');
    writeFileSync(
      m83Archive,
      Buffer.concat([
        magicBuf(),
        bsonDoc({ version: '0.1', server_version: '8.3.0' }),
        bsonDoc({ db: 'main', collection: 'metrics', type: 'timeseries' }),
        bsonDoc({ db: '', collection: 'oplog', type: 'collection' }),
        termBuf(),
        bsonDoc({ db: 'main', collection: 'metrics' }),
        tsDoc,
        termBuf(),
        bsonDoc({
          db: 'main',
          collection: 'metrics',
          EOF: true,
          CRC: crcLong(crc64Ecma(tsDoc)),
        }),
        termBuf(),
        bsonDoc({ db: '', collection: 'oplog' }),
        opDoc,
        termBuf(),
        bsonDoc({
          db: '',
          collection: 'oplog',
          EOF: true,
          CRC: crcLong(crc64Ecma(opDoc)),
        }),
        termBuf(),
      ]),
    );
    const valid83 = await validateFullMongoArchive(m83Archive);
    expect(valid83.docCountsByNamespace['main.metrics']).toBe(1);
    expect(valid83.summary.crcByNamespace.oplog).toBeDefined();

    // 2. Missing CRC (misspelled field) and string CRC MUST fail even when filtered
    const doc = bsonDoc({ id: '1' });
    for (const [label, eofFields] of [
      ['missing-crc', { db: 'm', collection: 'musics', EOF: true, crc: 0 }],
      [
        'string-crc',
        { db: 'm', collection: 'musics', EOF: true, CRC: '12345' },
      ],
      ['int32-crc', { db: 'm', collection: 'musics', EOF: true, CRC: 123 }],
    ] as const) {
      const p = join(tempDir, `${label}.archive`);
      writeFileSync(
        p,
        Buffer.concat([
          magicBuf(),
          bsonDoc({ version: '0.1' }),
          bsonDoc({ db: 'm', collection: 'musics', size: 1 }),
          termBuf(),
          bsonDoc({ db: 'm', collection: 'musics' }),
          doc,
          termBuf(),
          bsonDoc({ ...eofFields }),
          termBuf(),
        ]),
      );
      const consumeFiltered = async () => {
        for await (const _e of streamMongoArchive(p, {
          filterCollections: new Set(['userentities']),
        })) {
          void _e;
        }
      };
      await expect(consumeFiltered()).rejects.toThrow(
        /missing or invalid BSON int64 CRC/,
      );
    }
  });
});

describe('Round 3 score_changes strict chartIndex & receipt verification (A-R3-09, A-R3-16)', () => {
  it('A-R3-16 + A-R3-09: score_changes enforces parseStrictChartIndex and receipt verification catches owner mismatch', async () => {
    for (const bad of [false, ' ', 1.9, 11, -1, null, undefined]) {
      const doc = {
        id: 'sc-bad',
        friendCode: '1',
        musicId: '100',
        chartIndex: bad,
        type: 'DX',
      };
      expect(parseScoreChange(doc).ok).toBe(false);
      expect(mapScoreChangeLine(doc).ok).toBe(false);
      expect(() => toScoreChange(doc)).toThrow(
        /Invalid score_changes document/,
      );
    }
    const ok = parseScoreChange({
      id: 'sc-ok',
      friendCode: '1',
      musicId: '100',
      chartIndex: '10',
      type: 'DX',
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.row.chartIndex).toBe(10);
    }

    const mismatchPool = {
      query: jest
        .fn()
        .mockResolvedValueOnce({ rows: [] }) // conflicts check
        .mockResolvedValueOnce({ rows: [] }) // insert
        .mockResolvedValueOnce({
          rows: [
            {
              source_type: 'dxnet_update_score',
              source_id: 'j9',
              expected_fc: 'B',
              actual_fc: 'A',
            },
          ],
        }),
    } as unknown as Pool;
    await expect(backfillSyncSourceReceipts(mismatchPool)).rejects.toThrow(
      /ownership verification mismatch/,
    );
  });
});

describe('Round 3 deploy YAML, Compose dotenv escaping & E2E DB guard (A-R3-03, 04, 11, 18)', () => {
  it('A-R3-03 + A-R3-04 + A-R3-18: deploy-backend.yml parses cleanly with js-yaml, checks ps -aq, and quotes dotenv safely', () => {
    const repoRoot = resolve(__dirname, '../../../..');
    const ymlPath = join(repoRoot, '.github/workflows/deploy-backend.yml');
    const remoteShPath = join(
      repoRoot,
      'scripts/deploy/remote-deploy-backend.sh',
    );
    const ymlText = readFileSync(ymlPath, 'utf8');
    const remoteShText = readFileSync(remoteShPath, 'utf8');

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const yaml = require('js-yaml') as {
      load: (src: string) => Record<string, unknown>;
    };
    const parsed = yaml.load(ymlText);
    expect(parsed).toBeDefined();
    expect(parsed.name).toBe('deploy backend');

    // Both deploy entry points enumerate ALL containers (-aq) and force-recreate on cutover
    for (const scriptText of [ymlText, remoteShText]) {
      expect(scriptText).toContain('ps -aq backend');
      expect(scriptText).toContain(
        '--force-recreate --scale backend=2 backend',
      );
      expect(scriptText).not.toContain('ps -q backend || true');
    }

    // Verify Compose dotenv quoting round-trips apostrophes, trailing backslashes, $, spaces, #
    const composeQuote = (val: string): string => {
      if (!val.includes("'") && !val.includes('\n') && !val.includes('\r')) {
        return `'${val}'`;
      }
      const escaped = val
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\$/g, '\\$')
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r');
      return `"${escaped}"`;
    };
    const parseComposeValue = (quoted: string): string => {
      if (quoted.startsWith("'") && quoted.endsWith("'")) {
        return quoted.slice(1, -1);
      }
      const inner = quoted.slice(1, -1);
      return inner.replace(/\\(["\\$nr])/g, (_m, ch: string) => {
        if (ch === 'n') {
          return '\n';
        }
        if (ch === 'r') {
          return '\r';
        }
        return ch;
      });
    };
    expect(ymlText).not.toContain(`'"'"'`);
    for (const sample of [
      `p@ss$word # with spaces\\`,
      `it's a $secret "quoted" # trailing\\`,
      `line1\nline2'end`,
    ]) {
      const encoded = composeQuote(sample);
      expect(parseComposeValue(encoded)).toBe(sample);
    }
  });

  it('A-R3-11: e2e-db-guard strips inherited DATABASE_URL/PG_URL, rejects maimai_web, and verifies current_database()', async () => {
    expect(isSafeTestDatabaseName('maimai_test')).toBe(true);
    expect(isSafeTestDatabaseName('maimai_migration_e2e')).toBe(true);
    expect(isSafeTestDatabaseName('maimai_web')).toBe(false);
    expect(isSafeTestDatabaseName('maimai_prod_test')).toBe(false);

    const env: NodeJS.ProcessEnv = {
      DATABASE_URL: 'postgres://maimai:prod@prod-host:5432/maimai_web',
      PG_URL: 'postgres://maimai:prod@prod-host:5432/maimai_web',
    };
    const cfg = configureIsolatedE2ePgEnv('maimai_test', { env });
    expect(cfg.expectedDatabase).toBe('maimai_test');
    expect(env.DATABASE_URL).toContain('/maimai_test');
    expect(env.PG_URL).toBeUndefined();

    expect(() => configureIsolatedE2ePgEnv('maimai_web', { env: {} })).toThrow(
      /non-test PostgreSQL database/,
    );

    const badPool = {
      query: jest.fn(() => Promise.resolve({ rows: [{ db: 'maimai_web' }] })),
    } as unknown as Parameters<typeof assertSafeTestDatabase>[0];
    await expect(
      assertSafeTestDatabase(badPool, 'maimai_test'),
    ).rejects.toThrow(/non-test PostgreSQL database/);

    const prodCutoverPool = {
      query: jest
        .fn()
        .mockResolvedValueOnce({ rows: [{ db: 'maimai_test' }] })
        .mockResolvedValueOnce({ rows: [{ reg: 'schema_migrations' }] })
        .mockResolvedValueOnce({ rows: [{ key: MONGO_TO_PG_CUTOVER_KEY }] }),
    };
    await expect(
      assertSafeTestDatabase(prodCutoverPool, 'maimai_test'),
    ).rejects.toThrow(/production cutover certificate/);

    const disposableOkPool = {
      query: jest
        .fn()
        .mockResolvedValueOnce({ rows: [{ db: 'maimai_migration_e2e' }] })
        .mockResolvedValueOnce({ rows: [{ reg: 'schema_migrations' }] })
        .mockResolvedValueOnce({
          rows: [{ key: E2E_DISPOSABLE_DB_MARKER_KEY }],
        }),
    };
    await expect(
      assertSafeTestDatabase(disposableOkPool, 'maimai_migration_e2e', {
        requireDisposableMarker: true,
      }),
    ).resolves.toBe('maimai_migration_e2e');
  });
});
