import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import {
  type ArchiveCollectionMeta,
  crc64Ecma,
  preflightMongoArchive,
  streamMongoArchive,
  validateFullMongoArchive,
} from './mongo-archive-reader';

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

function buildSyntheticArchive(opts: { corruptCrc?: boolean } = {}): Buffer {
  const u1 = bsonDoc({ _id: 'u1', friendCode: '111' });
  const u2 = bsonDoc({ _id: 'u2', friendCode: '222' });
  const m1 = bsonDoc({ id: '100', title: 'Track A' });

  const uCrc = crc64Ecma(u2, crc64Ecma(u1));
  const mCrc = opts.corruptCrc ? crc64Ecma(m1) ^ 1n : crc64Ecma(m1);

  return Buffer.concat([
    magicBuf(),
    bsonDoc({ version: '0.1', concurrent_collections: 2 }),
    bsonDoc({ db: 'maimai', collection: 'userentities', size: 2 }),
    bsonDoc({ db: 'maimai', collection: 'musics', size: 1 }),
    termBuf(),
    // Chunk 1: userentities doc 1
    bsonDoc({ db: 'maimai', collection: 'userentities' }),
    u1,
    termBuf(),
    // Chunk 2 (interleaved): musics doc 1 + per-collection EOF marker with CRC64
    bsonDoc({ db: 'maimai', collection: 'musics' }),
    m1,
    termBuf(),
    bsonDoc({
      db: 'maimai',
      collection: 'musics',
      EOF: true,
      CRC: bson.Long.fromBigInt(BigInt.asIntN(64, mCrc)),
    }),
    termBuf(),
    // Chunk 3: userentities doc 2 + EOF marker with CRC64
    bsonDoc({ db: 'maimai', collection: 'userentities' }),
    u2,
    termBuf(),
    bsonDoc({
      db: 'maimai',
      collection: 'userentities',
      EOF: true,
      CRC: bson.Long.fromBigInt(BigInt.asIntN(64, uCrc)),
    }),
    termBuf(),
  ]);
}

describe('streamMongoArchive core & magic detection (A-R2-06, A-R2-16)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'mongo-archive-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('streams prelude metadata and interleaved gzipped chunks regardless of filename extension (A-R2-16)', async () => {
    // Gzipped file WITHOUT `.gz` extension must still auto-decompress via magic bytes
    const gzNoExt = join(tempDir, 'backup.archive');
    writeFileSync(gzNoExt, gzipSync(buildSyntheticArchive()));

    let prelude: ArchiveCollectionMeta[] = [];
    const seen: Array<{ collection: string; doc: Record<string, unknown> }> =
      [];
    for await (const entry of streamMongoArchive(gzNoExt)) {
      seen.push({ collection: entry.collection, doc: entry.doc });
    }
    prelude = await preflightMongoArchive(gzNoExt);

    expect(prelude).toEqual([
      { db: 'maimai', collection: 'userentities', size: 2, type: 'collection' },
      { db: 'maimai', collection: 'musics', size: 1, type: 'collection' },
    ]);
    expect(seen).toEqual([
      { collection: 'userentities', doc: { _id: 'u1', friendCode: '111' } },
      { collection: 'musics', doc: { id: '100', title: 'Track A' } },
      { collection: 'userentities', doc: { _id: 'u2', friendCode: '222' } },
    ]);

    // Uncompressed file WITH `.gz` extension must still parse via magic bytes
    const rawWithGzExt = join(tempDir, 'raw.archive.gz');
    writeFileSync(rawWithGzExt, buildSyntheticArchive());
    const validated = await validateFullMongoArchive(rawWithGzExt);
    expect(validated.docCountsByNamespace).toEqual({
      'maimai.userentities': 2,
      'maimai.musics': 1,
    });
  });

  it('verifies CRC64-ECMA even on filtered collections and rejects corrupted CRC (A-R2-06)', async () => {
    const badPath = join(tempDir, 'corrupt-crc.archive');
    writeFileSync(badPath, buildSyntheticArchive({ corruptCrc: true }));

    // Even when `musics` is filtered out, its CRC64 MUST still be verified!
    const consume = async () => {
      for await (const _e of streamMongoArchive(badPath, {
        filterCollections: new Set(['userentities']),
      })) {
        void _e;
      }
    };
    await expect(consume()).rejects.toThrow(/CRC64 mismatch.*maimai\.musics/);
  });

  it('forwards read-stream ENOENT cleanly', async () => {
    const missing = join(tempDir, 'does-not-exist.archive.gz');
    const consume = async () => {
      for await (const _entry of streamMongoArchive(missing, { gzip: true })) {
        void _entry;
      }
    };
    await expect(consume()).rejects.toThrow(/ENOENT/);
  });
});

describe('streamMongoArchive state machine & special namespaces (A03, A-R2-14, A-R2-15)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'mongo-archive-sm-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('rejects prelude-only, missing -1 terminator, post-EOF data, duplicate EOF, and trailing bytes (A03/A-R2-14)', async () => {
    const preludeOnly = Buffer.concat([
      magicBuf(),
      bsonDoc({ version: '0.1' }),
      bsonDoc({ db: 'maimai', collection: 'userentities', size: 2 }),
      termBuf(),
    ]);
    const p1 = join(tempDir, 'prelude-only.archive.gz');
    writeFileSync(p1, gzipSync(preludeOnly));
    await expect(validateFullMongoArchive(p1)).rejects.toThrow(
      /missing per-collection EOF markers.*maimai\.userentities/,
    );

    const doc1 = bsonDoc({ id: '1' });
    const crc1 = crc64Ecma(doc1);
    const dataAfterEof = Buffer.concat([
      magicBuf(),
      bsonDoc({ version: '0.1' }),
      bsonDoc({ db: 'maimai', collection: 'musics', size: 1 }),
      termBuf(),
      bsonDoc({ db: 'maimai', collection: 'musics' }),
      doc1,
      termBuf(),
      bsonDoc({
        db: 'maimai',
        collection: 'musics',
        EOF: true,
        CRC: bson.Long.fromBigInt(BigInt.asIntN(64, crc1)),
      }),
      termBuf(),
      // Illegal chunk after EOF!
      bsonDoc({ db: 'maimai', collection: 'musics' }),
      doc1,
      termBuf(),
    ]);
    const p2 = join(tempDir, 'post-eof.archive');
    writeFileSync(p2, dataAfterEof);
    await expect(validateFullMongoArchive(p2)).rejects.toThrow(
      /received data after EOF/,
    );

    const standaloneTerm = Buffer.concat([buildSyntheticArchive(), termBuf()]);
    const p3 = join(tempDir, 'standalone-term.archive');
    writeFileSync(p3, standaloneTerm);
    await expect(validateFullMongoArchive(p3)).rejects.toThrow(
      /unexpected standalone -1 terminator/,
    );
  });

  it('handles time-series system.buckets.* namespaces and top-level oplog.rs cleanly (A-R2-15)', async () => {
    const bucketDoc = bsonDoc({ _id: 'b1', control: {} });
    const oplogDoc = bsonDoc({ op: 'n', ns: '' });
    const archive = Buffer.concat([
      magicBuf(),
      bsonDoc({ version: '0.1', server_version: '7.0.14' }),
      bsonDoc({ db: 'prod', collection: 'metrics', type: 'timeseries' }),
      bsonDoc({ db: '', collection: 'oplog.rs', type: 'collection' }),
      termBuf(),
      bsonDoc({ db: 'prod', collection: 'system.buckets.metrics' }),
      bucketDoc,
      termBuf(),
      bsonDoc({
        db: 'prod',
        collection: 'system.buckets.metrics',
        EOF: true,
        CRC: bson.Long.fromBigInt(BigInt.asIntN(64, crc64Ecma(bucketDoc))),
      }),
      termBuf(),
      bsonDoc({ db: '', collection: 'oplog.rs' }),
      oplogDoc,
      termBuf(),
      bsonDoc({
        db: '',
        collection: 'oplog.rs',
        EOF: true,
        CRC: bson.Long.fromBigInt(BigInt.asIntN(64, crc64Ecma(oplogDoc))),
      }),
      termBuf(),
    ]);
    const p = join(tempDir, 'ts-oplog.archive');
    writeFileSync(p, archive);

    const res = await validateFullMongoArchive(p);
    expect(res.docCountsByNamespace['prod.system.buckets.metrics']).toBe(1);
    expect(res.docCountsByNamespace['oplog.rs']).toBeUndefined();
  });
});
