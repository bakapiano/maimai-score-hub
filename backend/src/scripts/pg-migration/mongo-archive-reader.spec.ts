import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import {
  type ArchiveCollectionMeta,
  streamMongoArchive,
} from './mongo-archive-reader';

type BsonSerialize = {
  serialize: (doc: Record<string, unknown>) => Uint8Array;
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const bson = require('bson') as BsonSerialize;

function buildSyntheticArchive(): Buffer {
  const magic = Buffer.alloc(4);
  magic.writeUInt32LE(0x8199e26d, 0);
  const term = Buffer.alloc(4);
  term.writeInt32LE(-1, 0);

  const parts: Buffer[] = [
    magic,
    Buffer.from(bson.serialize({ version: '0.1', concurrent_collections: 2 })),
    Buffer.from(
      bson.serialize({ db: 'maimai', collection: 'userentities', size: 2 }),
    ),
    Buffer.from(
      bson.serialize({ db: 'maimai', collection: 'musics', size: 1 }),
    ),
    term,
    // Chunk 1: userentities doc 1
    Buffer.from(bson.serialize({ db: 'maimai', collection: 'userentities' })),
    Buffer.from(bson.serialize({ _id: 'u1', friendCode: '111' })),
    term,
    // Chunk 2 (interleaved): musics doc 1 + per-collection EOF marker
    Buffer.from(bson.serialize({ db: 'maimai', collection: 'musics' })),
    Buffer.from(bson.serialize({ id: '100', title: 'Track A' })),
    term,
    Buffer.from(
      bson.serialize({ db: 'maimai', collection: 'musics', EOF: true, CRC: 1 }),
    ),
    term,
    // Chunk 3: userentities doc 2 (MUST still be read after musics EOF!)
    Buffer.from(bson.serialize({ db: 'maimai', collection: 'userentities' })),
    Buffer.from(bson.serialize({ _id: 'u2', friendCode: '222' })),
    term,
    Buffer.from(
      bson.serialize({
        db: 'maimai',
        collection: 'userentities',
        EOF: true,
        CRC: 2,
      }),
    ),
    term,
  ];
  return Buffer.concat(parts);
}

describe('streamMongoArchive', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'mongo-archive-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('streams prelude metadata and interleaved gzipped collection chunks', async () => {
    const filePath = join(tempDir, 'sample.archive.gz');
    writeFileSync(filePath, gzipSync(buildSyntheticArchive()));

    let prelude: ArchiveCollectionMeta[] = [];
    const seen: Array<{ collection: string; doc: Record<string, unknown> }> =
      [];

    for await (const entry of streamMongoArchive(filePath, {
      onPrelude: (metas) => {
        prelude = metas;
      },
    })) {
      seen.push({ collection: entry.collection, doc: entry.doc });
    }

    expect(prelude).toEqual([
      { db: 'maimai', collection: 'userentities', size: 2 },
      { db: 'maimai', collection: 'musics', size: 1 },
    ]);
    expect(seen).toEqual([
      { collection: 'userentities', doc: { _id: 'u1', friendCode: '111' } },
      { collection: 'musics', doc: { id: '100', title: 'Track A' } },
      { collection: 'userentities', doc: { _id: 'u2', friendCode: '222' } },
    ]);
  });

  it('respects filterCollections without deserializing unwanted chunks', async () => {
    const filePath = join(tempDir, 'sample.archive');
    writeFileSync(filePath, buildSyntheticArchive());

    const seen: string[] = [];
    for await (const entry of streamMongoArchive(filePath, {
      gzip: false,
      filterCollections: new Set(['musics']),
    })) {
      seen.push(`${entry.collection}:${String(entry.doc.id)}`);
    }
    expect(seen).toEqual(['musics:100']);
  });

  it('forwards read-stream ENOENT cleanly when gzip mode is enabled', async () => {
    const missing = join(tempDir, 'does-not-exist.archive.gz');
    const consume = async () => {
      for await (const _entry of streamMongoArchive(missing, { gzip: true })) {
        void _entry;
      }
    };
    await expect(consume()).rejects.toThrow(/ENOENT/);
  });
});
