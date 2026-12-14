import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Pool, PoolClient } from 'pg';

import { assertSafeTestDatabase } from '../../../test/e2e-db-guard';
import { runMongoToPgMigration } from '../migrate-mongo-to-pg';
import { preflightBulkArchiveLoad } from './bulk-copy-loader';
import {
  assertEmptyDestinationTables,
  beginDestructiveReload,
  E2E_DISPOSABLE_DB_MARKER_KEY,
  markMigrationInProgress,
  PG_MIGRATION_IN_PROGRESS_KEY,
} from './migration-safety';
import { crc64Ecma, validateFullMongoArchive } from './mongo-archive-reader';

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

describe('Round 5 non-test DB guards & prototype-safe oplog tracking (A-R5-01..A-R5-05)', () => {
  it('A-R5-01 + A-R5-02: rejects sample-jsonl and archive --mark-disposable-e2e on maimai_web BEFORE touching PG', async () => {
    await expect(
      runMongoToPgMigration({
        fromSample: '/nonexistent-sample.jsonl',
        pgUrl: 'postgres://maimai:secret@127.0.0.1:55432/maimai_web',
        truncate: true,
        confirmTruncate: true,
      }),
    ).rejects.toThrow(/non-test database 'maimai_web'/);

    const queryFn = jest.fn();
    await expect(
      preflightBulkArchiveLoad(
        {
          archivePath: '/nonexistent.archive.gz',
          pgUrl: 'postgres://maimai:secret@127.0.0.1:55432/maimai_web',
          markDisposableE2eDb: true,
          truncate: true,
          confirmTruncate: true,
        },
        'psql',
        { query: queryFn } as unknown as Pool,
      ),
    ).rejects.toThrow(/non-test database 'maimai_web'/);
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('A-R5-03: handles prototype-inherited DB names (constructor, toString, __proto__) in oplogMutationsByDb & docCountsByNamespace', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'r5-proto-db-'));
    try {
      const u = bsonDoc({ _id: 'u1', friendCode: '1' });
      const s = bsonDoc({ id: 's1', friendCode: '1', scores: [] });
      const m = bsonDoc({ id: '1', title: 'T', type: 'DX' });
      const op1 = bsonDoc({ op: 'd', ns: 'constructor.userentities', o: {} });
      const op2 = bsonDoc({ op: 'u', ns: 'toString.syncs', o: {} });
      const op3 = bsonDoc({ op: 'i', ns: '__proto__.musics', o: {} });
      const opCrc = crc64Ecma(op3, crc64Ecma(op2, crc64Ecma(op1)));
      const archivePath = join(tempDir, 'proto-db.archive');
      writeFileSync(
        archivePath,
        Buffer.concat([
          magicBuf(),
          bsonDoc({ version: '0.1', server_version: '7.0.14' }),
          bsonDoc({ db: 'constructor', collection: 'userentities', size: 1 }),
          bsonDoc({ db: 'constructor', collection: 'syncs', size: 1 }),
          bsonDoc({ db: 'constructor', collection: 'musics', size: 1 }),
          bsonDoc({ db: '', collection: 'oplog', type: 'collection' }),
          termBuf(),
          bsonDoc({ db: 'constructor', collection: 'userentities' }),
          u,
          termBuf(),
          bsonDoc({
            db: 'constructor',
            collection: 'userentities',
            EOF: true,
            CRC: crcLong(crc64Ecma(u)),
          }),
          termBuf(),
          bsonDoc({ db: 'constructor', collection: 'syncs' }),
          s,
          termBuf(),
          bsonDoc({
            db: 'constructor',
            collection: 'syncs',
            EOF: true,
            CRC: crcLong(crc64Ecma(s)),
          }),
          termBuf(),
          bsonDoc({ db: 'constructor', collection: 'musics' }),
          m,
          termBuf(),
          bsonDoc({
            db: 'constructor',
            collection: 'musics',
            EOF: true,
            CRC: crcLong(crc64Ecma(m)),
          }),
          termBuf(),
          bsonDoc({ db: '', collection: 'oplog' }),
          op1,
          op2,
          op3,
          termBuf(),
          bsonDoc({
            db: '',
            collection: 'oplog',
            EOF: true,
            CRC: crcLong(opCrc),
          }),
          termBuf(),
        ]),
      );

      const res = await validateFullMongoArchive(archivePath);
      expect(Object.getPrototypeOf(res.summary.oplogMutationsByDb)).toBeNull();
      expect(Object.getPrototypeOf(res.docCountsByNamespace)).toBeNull();
      const mutations = res.summary.oplogMutationsByDb;
      expect(
        Object.getOwnPropertyDescriptor(mutations, 'constructor')?.value,
      ).toBe(1);
      expect(
        Object.getOwnPropertyDescriptor(mutations, 'toString')?.value,
      ).toBe(1);
      expect(
        Object.getOwnPropertyDescriptor(mutations, '__proto__')?.value,
      ).toBe(1);

      await expect(
        preflightBulkArchiveLoad(
          {
            archivePath,
            pgUrl: 'postgres://u:p@127.0.0.1:55432/maimai_test',
            truncate: false,
          },
          'psql',
          { query: jest.fn() } as unknown as Pool,
        ),
      ).rejects.toThrow(/unapplied oplog mutation.*constructor/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Round 5 disposable marker clearing & canonical routing emptiness check (A-R5-04, A-R5-05)', () => {
  it('A-R5-04 + A-R5-05: clears e2e-disposable-db on reload start, rejects in-progress in E2E guard, and rejects stale dxnet_routing_control on non-truncate import', async () => {
    const deleteCalls: unknown[][] = [];
    const client = {
      query: jest.fn((sql: string, params?: unknown[]) => {
        if (sql.includes('DELETE FROM schema_migrations WHERE key IN')) {
          deleteCalls.push(params ?? []);
        }
        return Promise.resolve({ rows: [{ key: 'ok' }], rowCount: 1 });
      }),
      release: jest.fn(),
    } as unknown as PoolClient;

    await beginDestructiveReload(client, ['users'], 'sample-jsonl', 'r5-1');
    await markMigrationInProgress(client, 'sample-jsonl', 'r5-2');
    expect(deleteCalls).toHaveLength(2);
    for (const args of deleteCalls) {
      expect(args).toContain(E2E_DISPOSABLE_DB_MARKER_KEY);
    }

    const interruptedPool = {
      query: jest
        .fn()
        .mockResolvedValueOnce({ rows: [{ db: 'maimai_migration_e2e' }] })
        .mockResolvedValueOnce({ rows: [{ reg: 'schema_migrations' }] })
        .mockResolvedValueOnce({
          rows: [
            { key: E2E_DISPOSABLE_DB_MARKER_KEY },
            { key: PG_MIGRATION_IN_PROGRESS_KEY },
          ],
        }),
    } as unknown as Parameters<typeof assertSafeTestDatabase>[0];
    await expect(
      assertSafeTestDatabase(interruptedPool, 'maimai_migration_e2e', {
        requireDisposableMarker: true,
      }),
    ).rejects.toThrow(new RegExp(PG_MIGRATION_IN_PROGRESS_KEY));

    // A-R5-05: canonical singleton passes, stale non-canonical routing rejects
    const canonicalPool = {
      query: jest.fn((sql: string) => {
        if (sql.includes('FROM dxnet_routing_control')) {
          return Promise.resolve({
            rows: [
              {
                key: 'singleton',
                epoch: 0,
                bot_allowlist: null,
                enabled_claim_flows: ['manual_update', 'qr_identity'],
                claim_canary_by_flow: {},
              },
            ],
          });
        }
        return Promise.resolve({ rows: [{ c: '0' }] });
      }),
    } as unknown as Pool;
    await expect(
      assertEmptyDestinationTables(canonicalPool),
    ).resolves.toBeUndefined();

    const staleRoutingPool = {
      query: jest.fn((sql: string) => {
        if (sql.includes('FROM dxnet_routing_control')) {
          return Promise.resolve({
            rows: [
              {
                key: 'singleton',
                epoch: 3,
                bot_allowlist: ['bot-only-1'],
                enabled_claim_flows: ['manual_update'],
                claim_canary_by_flow: {},
              },
            ],
          });
        }
        return Promise.resolve({ rows: [{ c: '0' }] });
      }),
    } as unknown as Pool;
    await expect(
      assertEmptyDestinationTables(staleRoutingPool),
    ).rejects.toThrow(/non-canonical routing configuration/);
  });
});

describe('Round 6 strict routing singleton & canary object checks (A-R6-01, A-R6-02)', () => {
  it('rejects 0-row dxnet_routing_control and non-object claim_canary_by_flow values', async () => {
    const missingRoutingPool = {
      query: jest.fn((sql: string) =>
        Promise.resolve({
          rows: sql.includes('FROM dxnet_routing_control') ? [] : [{ c: '0' }],
        }),
      ),
    } as unknown as Pool;
    await expect(
      assertEmptyDestinationTables(missingRoutingPool),
    ).rejects.toThrow(
      /must contain exactly 1 canonical singleton row \(found 0\)/,
    );

    for (const badCanary of [null, [], '[]', 0, false]) {
      const badCanaryPool = {
        query: jest.fn((sql: string) => {
          if (sql.includes('FROM dxnet_routing_control')) {
            return Promise.resolve({
              rows: [
                {
                  key: 'singleton',
                  epoch: 0,
                  bot_allowlist: null,
                  enabled_claim_flows: ['manual_update', 'qr_identity'],
                  claim_canary_by_flow: badCanary,
                },
              ],
            });
          }
          return Promise.resolve({ rows: [{ c: '0' }] });
        }),
      } as unknown as Pool;
      await expect(assertEmptyDestinationTables(badCanaryPool)).rejects.toThrow(
        /non-canonical routing configuration/,
      );
    }
  });
});
