/**
 * Constant-memory streaming reader for `mongodump --archive` (and `--archive --gzip`).
 *
 * Wire layout (`mongo-tools/common/archive`):
 *   1. 4-byte LE uint32 magic = 0x8199e26d
 *   2. Prelude:
 *        - Header BSON document (`version`, `concurrent_collections`, ...)
 *        - 0..N CollectionMetadata BSON documents (`db`, `collection`, `size`, ...)
 *        - 4-byte terminator `0xffffffff` (-1)
 *   3. Body (repeating chunks until EOF or header with `EOF: true`):
 *        - NamespaceHeader BSON document (`db`, `collection`, `EOF?`, `CRC?`)
 *        - 0..K raw BSON documents belonging to that collection
 *        - 4-byte terminator `0xffffffff` (-1)
 *
 * Handles interleaved chunks from concurrent mongodump workers seamlessly.
 */
import { createReadStream } from 'node:fs';
import type { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';

import type { MongoDoc } from './transform';

const ARCHIVE_MAGIC = 0x8199e26d;
const TERMINATOR = -1;

type BsonModule = {
  deserialize: (buf: Uint8Array) => Record<string, unknown>;
};

function loadBson(): BsonModule {
  // Dynamic require so bson (via mongodb devDependency) is never required at runtime.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('bson') as BsonModule;
}

function strField(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  return typeof val === 'string' ? val : '';
}

class BufferedByteReader {
  private readonly iter: AsyncIterator<Buffer>;
  private chunks: Buffer[] = [];
  private total = 0;
  private eof = false;

  constructor(stream: Readable) {
    this.iter = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  }

  async ensure(needed: number): Promise<boolean> {
    while (this.total < needed && !this.eof) {
      const next = await this.iter.next();
      if (next.done) {
        this.eof = true;
        break;
      }
      const chunk = Buffer.isBuffer(next.value)
        ? next.value
        : Buffer.from(next.value as Uint8Array);
      if (chunk.length > 0) {
        this.chunks.push(chunk);
        this.total += chunk.length;
      }
    }
    return this.total >= needed;
  }

  private compact(): Buffer {
    if (this.chunks.length === 1) {
      return this.chunks[0];
    }
    const merged = Buffer.concat(this.chunks, this.total);
    this.chunks = [merged];
    return merged;
  }

  async peekInt32LE(): Promise<number | null> {
    if (!(await this.ensure(4))) {
      return null;
    }
    if (this.chunks[0].length >= 4) {
      return this.chunks[0].readInt32LE(0);
    }
    return this.compact().readInt32LE(0);
  }

  async readBytes(n: number): Promise<Buffer> {
    if (!(await this.ensure(n))) {
      throw new Error(
        `Unexpected EOF in Mongo archive (wanted ${n} bytes, have ${this.total})`,
      );
    }
    const head = this.chunks[0];
    if (head.length === n) {
      this.chunks.shift();
      this.total -= n;
      return head;
    }
    if (head.length > n) {
      const out = head.subarray(0, n);
      this.chunks[0] = head.subarray(n);
      this.total -= n;
      return out;
    }
    const merged = this.compact();
    const out = merged.subarray(0, n);
    this.chunks[0] = merged.subarray(n);
    this.total -= n;
    return out;
  }
}

export interface ArchiveCollectionMeta {
  db: string;
  collection: string;
  size: number;
}

export interface ArchiveEntry {
  db: string;
  collection: string;
  doc: MongoDoc;
}

async function readArchivePrelude(
  reader: BufferedByteReader,
  bson: BsonModule,
): Promise<ArchiveCollectionMeta[]> {
  const magicBuf = await reader.readBytes(4);
  const magic = magicBuf.readUInt32LE(0);
  if (magic !== ARCHIVE_MAGIC) {
    throw new Error(
      `Invalid MongoDB archive magic: expected 0x${ARCHIVE_MAGIC.toString(16)}, got 0x${magic.toString(16)}`,
    );
  }

  const preludeHeaderLen = await reader.peekInt32LE();
  if (preludeHeaderLen === null || preludeHeaderLen < 5) {
    throw new Error('Malformed MongoDB archive prelude header');
  }
  await reader.readBytes(preludeHeaderLen); // discard archive Header doc

  const metas: ArchiveCollectionMeta[] = [];
  for (;;) {
    const nextLen = await reader.peekInt32LE();
    if (nextLen === null) {
      throw new Error('Unexpected EOF inside MongoDB archive prelude');
    }
    if (nextLen === TERMINATOR) {
      await reader.readBytes(4);
      return metas;
    }
    const metaBuf = await reader.readBytes(nextLen);
    const meta = bson.deserialize(metaBuf);
    metas.push({
      db: strField(meta, 'db'),
      collection: strField(meta, 'collection'),
      size: Number(meta.size ?? 0),
    });
  }
}

async function* readNamespaceChunk(
  reader: BufferedByteReader,
  bson: BsonModule,
  dbName: string,
  collection: string,
  wanted: boolean,
): AsyncGenerator<ArchiveEntry> {
  for (;;) {
    const docLen = await reader.peekInt32LE();
    if (docLen === null) {
      return;
    }
    if (docLen === TERMINATOR) {
      await reader.readBytes(4);
      return;
    }
    if (docLen < 5) {
      throw new Error(
        `Invalid document BSON length ${docLen} in ${dbName}.${collection}`,
      );
    }
    const docBuf = await reader.readBytes(docLen);
    if (wanted) {
      yield {
        db: dbName,
        collection,
        doc: bson.deserialize(docBuf) as MongoDoc,
      };
    }
  }
}

export async function* streamMongoArchive(
  filePath: string,
  options: {
    gzip?: boolean;
    onPrelude?: (collections: ArchiveCollectionMeta[]) => void;
    filterCollections?: Set<string>;
  } = {},
): AsyncGenerator<ArchiveEntry> {
  const bson = loadBson();
  const isGz = options.gzip ?? filePath.endsWith('.gz');
  const raw = createReadStream(filePath, { highWaterMark: 1024 * 1024 });
  let stream: Readable = raw;
  if (isGz) {
    const gunzip = createGunzip({ chunkSize: 1024 * 1024 });
    raw.on('error', (err) => gunzip.destroy(err));
    stream = raw.pipe(gunzip);
  }
  const reader = new BufferedByteReader(stream);

  const metas = await readArchivePrelude(reader, bson);
  options.onPrelude?.(metas);

  for (;;) {
    const hdrLen = await reader.peekInt32LE();
    if (hdrLen === null) {
      break;
    }
    if (hdrLen === TERMINATOR) {
      await reader.readBytes(4);
      continue;
    }
    if (hdrLen < 5) {
      throw new Error(`Invalid namespace header BSON length: ${hdrLen}`);
    }
    const ns = bson.deserialize(await reader.readBytes(hdrLen));
    const dbName = strField(ns, 'db');
    const collection = strField(ns, 'collection');
    if (ns.EOF === true) {
      // Per-collection EOF + CRC marker (followed by -1 terminator); only an
      // empty namespace EOF terminates the whole stream.
      if (!dbName && !collection) {
        break;
      }
      continue;
    }
    const wanted =
      !options.filterCollections || options.filterCollections.has(collection);
    yield* readNamespaceChunk(reader, bson, dbName, collection, wanted);
  }
}
