import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getTableColumns } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool, PoolClient } from 'pg';

import { pgSchema } from '../../common/pg/schema';
import { runDeployReadiness } from '../migrate-dxnet-routing-indexes';
import {
  MAX_MIGRATE_BATCH_SIZE,
  parseMigrateArgs,
  validateMigrationOptions,
} from '../migrate-mongo-to-pg';
import { parseBulkCliArgs, preflightBulkArchiveLoad } from './bulk-copy-loader';
import { verifyBulkPgCounts } from './bulk-copy-verify';
import { clampBatchSizeForTable, MAX_PG_BIND_PARAMS } from './drizzle-loaders';
import {
  acquireMigrationLifecycleLock,
  beginDestructiveReload,
  E2E_DISPOSABLE_DB_MARKER_KEY,
  finalizeMigrationMarkers,
  isSafeTestDatabaseName,
  MONGO_TO_PG_CUTOVER_KEY,
} from './migration-safety';
import { crc64Ecma, validateFullMongoArchive } from './mongo-archive-reader';
import { jsonClean, toJob, toScoreChange, toUser } from './transform';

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

function buildArchiveWithMandatoryColls(opts: {
  emptyCollections?: boolean;
  oplogDocs?: Record<string, unknown>[];
}): Buffer {
  const parts: Buffer[] = [
    magicBuf(),
    bsonDoc({ version: '0.1', server_version: '7.0.14' }),
    bsonDoc({ db: 'maimai', collection: 'userentities', size: 1 }),
    bsonDoc({ db: 'maimai', collection: 'syncs', size: 1 }),
    bsonDoc({ db: 'maimai', collection: 'musics', size: 1 }),
  ];
  if (opts.oplogDocs) {
    parts.push(bsonDoc({ db: '', collection: 'oplog', type: 'collection' }));
  }
  parts.push(termBuf());

  const colls: Array<[string, Record<string, unknown>]> = [
    ['userentities', { _id: '675000000000000000000001', friendCode: '111' }],
    ['syncs', { id: 's1', friendCode: '111', scores: [] }],
    ['musics', { id: '100', title: 'Track', type: 'DX' }],
  ];
  for (const [coll, sampleDoc] of colls) {
    let crc = 0n;
    if (!opts.emptyCollections) {
      const raw = bsonDoc(sampleDoc);
      crc = crc64Ecma(raw);
      parts.push(bsonDoc({ db: 'maimai', collection: coll }), raw, termBuf());
    }
    parts.push(
      bsonDoc({
        db: 'maimai',
        collection: coll,
        EOF: true,
        CRC: crcLong(crc),
      }),
      termBuf(),
    );
  }

  if (opts.oplogDocs) {
    let opCrc = 0n;
    if (opts.oplogDocs.length > 0) {
      parts.push(bsonDoc({ db: '', collection: 'oplog' }));
      for (const d of opts.oplogDocs) {
        const raw = bsonDoc(d);
        opCrc = crc64Ecma(raw, opCrc);
        parts.push(raw);
      }
      parts.push(termBuf());
    }
    parts.push(
      bsonDoc({ db: '', collection: 'oplog', EOF: true, CRC: crcLong(opCrc) }),
      termBuf(),
    );
  }
  return Buffer.concat(parts);
}

describe('Round 4 Drizzle JSON prototype & batch param safety (A-R4-01, A-R4-07)', () => {
  it('A-R4-01: jsonClean returns plain objects accepted by Drizzle PgInsertBuilder.values() while preserving __proto__', () => {
    const withProto = JSON.parse(
      '{"__proto__":{"polluted":true},"username":"Alice"}',
    ) as Record<string, unknown>;
    const cleaned = jsonClean<Record<string, unknown>>(withProto);
    expect(Object.getPrototypeOf(cleaned)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(JSON.stringify(cleaned)).toBe(
      '{"__proto__":{"polluted":true},"username":"Alice"}',
    );

    const db = drizzle({} as Pool, { schema: pgSchema });
    const userRow = toUser({
      _id: '675000000000000000000001',
      friendCode: '100000000000001',
      profile: { username: 'Alice', rating: 15000 },
    });
    const userSql = db.insert(pgSchema.users).values([userRow]).toSQL();
    expect(userSql.sql).toContain('insert into "users"');

    const scRow = toScoreChange({
      id: 'sc-1',
      friendCode: '100000000000001',
      musicId: '100',
      chartIndex: 3,
      type: 'DX',
    });
    const scSql = db.insert(pgSchema.scoreChanges).values([scRow]).toSQL();
    expect(scSql.sql).toContain('insert into "score_changes"');

    const jobRow = toJob({
      id: 'job-1',
      friendCode: '100000000000001',
      routing: { version: 2 },
      context: { source: 'manual' },
    });
    const jobSql = db.insert(pgSchema.jobs).values([jobRow]).toSQL();
    expect(jobSql.sql).toContain('insert into "jobs"');
  });

  it('A-R4-07: caps --batch-size upfront and clamps per-table Drizzle insert chunks below 65,535 bind params', () => {
    expect(() =>
      parseMigrateArgs([
        '--from-sample=s.jsonl',
        `--batch-size=${MAX_MIGRATE_BATCH_SIZE + 1}`,
      ]),
    ).toThrow(/Invalid --batch-size/);
    expect(() =>
      validateMigrationOptions({
        fromSample: 's.jsonl',
        pgUrl: 'postgres://u:p@127.0.0.1:55432/maimai_test',
        batchSize: 5000,
      }),
    ).toThrow(/Invalid --batch-size/);

    for (const table of [
      pgSchema.users,
      pgSchema.sdgbJobs,
      pgSchema.autoUpdateProbeStates,
      pgSchema.scoreChanges,
    ]) {
      const cols = Object.keys(getTableColumns(table)).length;
      const clamped = clampBatchSizeForTable(5000, table);
      expect(clamped * cols).toBeLessThanOrEqual(MAX_PG_BIND_PARAMS);
      expect(clamped * cols).toBeLessThan(65_535);
    }
  });
});

describe('Round 4 archive oplog rejection & non-truncating empty preflight (A-R4-02, A-R4-05)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'r4-archive-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('A-R4-02: rejects archives with unapplied mutating oplog entries for selected DB (including applyOps) and allows noop-only oplog', async () => {
    const queryFn = jest.fn();
    const fakePool = { query: queryFn } as unknown as Pool;

    const mutatingPath = join(tempDir, 'mutating-oplog.archive');
    writeFileSync(
      mutatingPath,
      buildArchiveWithMandatoryColls({
        oplogDocs: [{ op: 'd', ns: 'maimai.userentities', o: { _id: '1' } }],
      }),
    );
    await expect(
      preflightBulkArchiveLoad(
        {
          archivePath: mutatingPath,
          pgUrl: 'postgres://u:p@127.0.0.1:55432/bench',
          truncate: true,
          confirmTruncate: true,
        },
        'psql',
        fakePool,
      ),
    ).rejects.toThrow(/unapplied oplog mutation.*maimai/);
    expect(queryFn).not.toHaveBeenCalled();

    const applyOpsPath = join(tempDir, 'applyops-oplog.archive');
    writeFileSync(
      applyOpsPath,
      buildArchiveWithMandatoryColls({
        oplogDocs: [
          {
            op: 'c',
            ns: 'admin.$cmd',
            o: {
              applyOps: [{ op: 'u', ns: 'maimai.syncs', o: { $set: {} } }],
            },
          },
        ],
      }),
    );
    const applyRes = await validateFullMongoArchive(applyOpsPath);
    expect(applyRes.summary.oplogMutationsByDb.maimai).toBe(1);

    const noopPath = join(tempDir, 'noop-oplog.archive');
    writeFileSync(
      noopPath,
      buildArchiveWithMandatoryColls({
        oplogDocs: [{ op: 'n', ns: '', o: { msg: 'periodic noop' } }],
      }),
    );
    const noopRes = await validateFullMongoArchive(noopPath);
    expect(noopRes.summary.oplogMutationsByDb.maimai).toBeUndefined();
  });

  it('A-R4-05: non-truncating archive preflight rejects empty mandatory collections before touching PG', async () => {
    const emptyArchive = join(tempDir, 'empty-mandatory.archive');
    writeFileSync(
      emptyArchive,
      buildArchiveWithMandatoryColls({ emptyCollections: true }),
    );
    const queryFn = jest.fn();
    await expect(
      preflightBulkArchiveLoad(
        {
          archivePath: emptyArchive,
          pgUrl: 'postgres://u:p@127.0.0.1:55432/bench',
          truncate: false,
        },
        'psql',
        { query: queryFn } as unknown as Pool,
      ),
    ).rejects.toThrow(/empty mandatory collection\(s\)/);
    expect(queryFn).not.toHaveBeenCalled();
  });
});

describe('Round 4 readiness lock continuity, disposable E2E marker, --allow-non-empty removal & routing reset (A-R4-03, 04, 06, 08)', () => {
  it('A-R4-03: runDeployReadiness holds ONE session lifecycle lock continuously across cutover fence and DXNet gate', async () => {
    const locks = new Map<string, object>();
    let concurrentBlockedDuringDxnet = false;

    const handleQuery = (
      clientRef: object,
      sql: string,
      params: unknown[] = [],
    ) => {
      const norm = sql.replace(/\s+/g, ' ').trim();
      const key =
        typeof params[0] === 'string'
          ? params[0]
          : (/hashtext\('([^']+)'\)/.exec(norm)?.[1] ?? 'default');
      if (norm.includes('pg_try_advisory_lock(')) {
        const holder = locks.get(key);
        if (holder && holder !== clientRef) {
          return Promise.resolve({ rows: [{ locked: false }] });
        }
        locks.set(key, clientRef);
        return Promise.resolve({ rows: [{ locked: true }] });
      }
      if (norm.includes('pg_advisory_unlock(')) {
        if (locks.get(key) === clientRef) {
          locks.delete(key);
        }
        return Promise.resolve({ rows: [] });
      }
      if (norm.includes('FROM schema_migrations WHERE key IN')) {
        return Promise.resolve({
          rows: [
            {
              key: MONGO_TO_PG_CUTOVER_KEY,
              details: { mode: 'archive-copy', verified: true },
            },
          ],
        });
      }
      if (norm.includes('SELECT count(*)::int AS cnt FROM jobs')) {
        // Verify the lifecycle lock is STILL held while DXNet gate executes!
        concurrentBlockedDuringDxnet =
          locks.get('mongo-to-pg-cutover-lifecycle') === clientRef;
        return Promise.resolve({ rows: [{ cnt: 0 }] });
      }
      if (norm.includes('to_regclass')) {
        return Promise.resolve({ rows: [{ oid: null }] });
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
          release: jest.fn(),
        } as unknown as PoolClient;
        return Promise.resolve(client);
      }),
    } as unknown as Pool;

    const res = await runDeployReadiness(pool, {});
    expect(res.cutoverMode).toBe('verified_migration');
    expect(concurrentBlockedDuringDxnet).toBe(true);
    // Released cleanly after runDeployReadiness completes
    const postLock = await acquireMigrationLifecycleLock(pool, 'after-ready');
    await postLock.release();
  });
});

describe('Round 4 disposable E2E marker, --allow-non-empty removal & routing reset (A-R4-04, 06, 08)', () => {
  it('A-R4-04 + A-R4-06 + A-R4-08: allows maimai_sample, records disposable marker safely, removes --allow-non-empty, and resets dxnet_routing_control', async () => {
    expect(isSafeTestDatabaseName('maimai_sample')).toBe(true);
    expect(isSafeTestDatabaseName('maimai_migration_e2e')).toBe(true);
    expect(isSafeTestDatabaseName('maimai_web')).toBe(false);

    expect(() =>
      parseMigrateArgs(['--from-sample=s.jsonl', '--allow-non-empty']),
    ).toThrow(/Unknown CLI flag: --allow-non-empty/);
    expect(() =>
      parseBulkCliArgs(['--archive=a.gz', '--allow-non-empty']),
    ).toThrow(/Unknown CLI flag: --allow-non-empty/);

    const executed: string[] = [];
    const client = {
      query: jest.fn((sql: string) => {
        executed.push(sql.replace(/\s+/g, ' ').trim());
        if (sql.includes("details->>'runId'")) {
          return Promise.resolve({
            rows: [{ key: 'in-progress' }],
            rowCount: 1,
          });
        }
        return Promise.resolve({ rows: [], rowCount: 1 });
      }),
      release: jest.fn(),
    } as unknown as PoolClient;

    // A-R4-08: beginDestructiveReload resets dxnet_routing_control to canonical defaults
    await beginDestructiveReload(client, ['users'], 'archive-copy', 'run-r4');
    expect(executed).toContain('DELETE FROM dxnet_routing_control');
    expect(
      executed.some(
        (s) =>
          s.includes('INSERT INTO dxnet_routing_control') &&
          s.includes("ARRAY['manual_update','qr_identity']::text[]"),
      ),
    ).toBe(true);

    // A-R4-04: finalizeMigrationMarkers writes e2e-disposable-db only on safe test/sample DBs
    await finalizeMigrationMarkers(client, {
      runId: 'run-r4',
      mode: 'sample-jsonl',
      recordCutover: false,
      scrubPii: false,
      allowEmptyCutover: false,
      sourceCounts: {},
      pgCounts: { users: 1 },
      userScoresDigest: '0:0',
      receiptsCount: 0,
      markDisposableE2eDb: true,
      targetDatabase: 'maimai_sample',
    });
    expect(
      executed.some((s) => s.includes('INSERT INTO schema_migrations')),
    ).toBe(true);
    await expect(
      finalizeMigrationMarkers(client, {
        runId: 'run-r4',
        mode: 'sample-jsonl',
        recordCutover: false,
        scrubPii: false,
        allowEmptyCutover: false,
        sourceCounts: {},
        pgCounts: { users: 1 },
        userScoresDigest: '0:0',
        receiptsCount: 0,
        markDisposableE2eDb: true,
        targetDatabase: 'maimai_web',
      }),
    ).rejects.toThrow(new RegExp(E2E_DISPOSABLE_DB_MARKER_KEY));

    // A-R4-08: verifyBulkPgCounts fails if dxnet_routing_control singleton count != 1
    const zeroRoutingPool = {
      query: jest.fn(() => Promise.resolve({ rows: [{ c: '0' }] })),
    } as unknown as Pool;
    await expect(
      verifyBulkPgCounts(
        zeroRoutingPool,
        {},
        { auth_sessions: 0, passkey_credentials: 0 },
        {},
        0,
        0,
        0,
      ),
    ).rejects.toThrow(/dxnet_routing_control: expected=1 actual=0/);
  });
});
