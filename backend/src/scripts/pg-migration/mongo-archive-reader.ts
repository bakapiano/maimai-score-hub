/**
 * Constant-memory streaming reader for `mongodump --archive` (and `--archive --gzip`).
 *
 * Wire layout (`mongo-tools/common/archive`):
 *   1. 4-byte LE uint32 magic = 0x8199e26d
 *   2. Prelude:
 *        - Header BSON document (`version`, `concurrent_collections`, `server_version`, ...)
 *        - 0..N CollectionMetadata BSON documents (`db`, `collection`, `type`, `size`, ...)
 *        - 4-byte terminator `0xffffffff` (-1)
 *   3. Body (repeating chunks until EOF):
 *        - NamespaceHeader BSON document (`db`, `collection`, `EOF?`, `CRC?`)
 *        - 0..K raw BSON documents belonging to that collection
 *        - 4-byte terminator `0xffffffff` (-1)
 *
 * Hardening (A03, A-R2-04, A-R2-06, A-R2-14, A-R2-15, A-R2-16):
 *   - Detects gzip via first 2 magic bytes (`0x1f 0x8b`), not filename extension.
 *   - Enforces strict per-namespace state machine (`open` -> `eof`), rejecting
 *     post-EOF chunks, duplicate EOFs, undeclared namespaces, standalone `-1`
 *     terminators, and trailing bytes after global EOF.
 *   - Computes CRC64-ECMA over raw BSON bytes per namespace (including filtered
 *     collections) and validates against `ns.CRC` at namespace EOF.
 *   - Handles time-series collections (`system.buckets.<coll>`) and top-level
 *     `oplog.rs` cleanly.
 */
import { closeSync, createReadStream, openSync, readSync } from 'node:fs';
import type { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';

import type { MongoDoc } from './transform';

const ARCHIVE_MAGIC = 0x8199e26d;
const TERMINATOR = -1;
const TOP_LEVEL_OPLOG_COLLECTIONS = new Set(['oplog', 'oplog.rs']);

function isTopLevelOplog(dbName: string, collection: string): boolean {
  return dbName === '' && TOP_LEVEL_OPLOG_COLLECTIONS.has(collection);
}

function isMongoServerAtLeast83(serverVersion: string): boolean {
  const match = /^(\d+)\.(\d+)/.exec(serverVersion.trim());
  if (!match) {
    return false;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 8 || (major === 8 && minor >= 3);
}

// Go `hash/crc64` ECMA reflected polynomial (`0xC96C5795D7870F42`), matching
// `mongo-tools/common/archive/multiplexer.go`.
const CRC64_ECMA_POLY = 0xc96c5795d7870f42n;
const CRC64_TABLE: readonly bigint[] = (() => {
  const table: bigint[] = new Array<bigint>(256);
  for (let i = 0; i < 256; i += 1) {
    let crc = BigInt(i);
    for (let j = 0; j < 8; j += 1) {
      crc = (crc & 1n) === 1n ? (crc >> 1n) ^ CRC64_ECMA_POLY : crc >> 1n;
    }
    table[i] = crc;
  }
  return table;
})();

/** Computes Go-compatible CRC64-ECMA over raw bytes (A-R2-06). */
export function crc64Ecma(data: Uint8Array, initial = 0n): bigint {
  let crc = BigInt.asUintN(64, ~initial);
  for (let i = 0; i < data.length; i += 1) {
    const idx = Number((crc ^ BigInt(data[i])) & 0xffn);
    crc = CRC64_TABLE[idx] ^ (crc >> 8n);
  }
  return BigInt.asUintN(64, ~crc);
}

function normalizeCrc64(raw: unknown): bigint | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw === 'bigint') {
    return BigInt.asUintN(64, raw);
  }
  if (typeof raw === 'object') {
    const obj = raw as {
      _bsontype?: unknown;
      toBigInt?: () => bigint;
      low?: unknown;
      high?: unknown;
    };
    if (obj._bsontype === 'Long' && typeof obj.toBigInt === 'function') {
      return BigInt.asUintN(64, obj.toBigInt());
    }
    if (
      obj._bsontype === 'Long' &&
      typeof obj.low === 'number' &&
      typeof obj.high === 'number'
    ) {
      return (BigInt(obj.high >>> 0) << 32n) | BigInt(obj.low >>> 0);
    }
  }
  return null;
}

type BsonModule = {
  deserialize: (
    buf: Uint8Array,
    options?: { promoteLongs?: boolean },
  ) => Record<string, unknown>;
};

export function loadBson(): BsonModule {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('bson') as BsonModule;
}

function strField(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  return typeof val === 'string' ? val : '';
}

/** Detects gzip magic bytes (`0x1f 0x8b`) from the file header (A-R2-16). */
export function detectGzipHeader(filePath: string): boolean {
  const fd = openSync(filePath, 'r');
  try {
    const head = Buffer.alloc(2);
    const bytesRead = readSync(fd, head, 0, 2, 0);
    return bytesRead === 2 && head[0] === 0x1f && head[1] === 0x8b;
  } finally {
    closeSync(fd);
  }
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

  async hasMoreBytes(): Promise<boolean> {
    return this.ensure(1);
  }

  async peekInt32LE(): Promise<number | null> {
    if (!(await this.ensure(4))) {
      if (this.total > 0) {
        throw new Error(
          `Truncated MongoDB archive: ${this.total} trailing byte(s) at EOF`,
        );
      }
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
  type: string;
}

export interface ArchiveEntry {
  db: string;
  collection: string;
  doc: MongoDoc;
}

export interface ArchiveCompletionSummary {
  expectedNamespaces: string[];
  completedNamespaces: string[];
  crcByNamespace: Record<string, string>;
  /** Count of mutating oplog operations (i/u/d/c) keyed by target DB name (A-R4-02). */
  oplogMutationsByDb: Record<string, number>;
}

function isOplogNamespace(dbName: string, collection: string): boolean {
  return (
    isTopLevelOplog(dbName, collection) ||
    (dbName === 'local' && collection === 'oplog.rs')
  );
}

function dbFromOplogNs(ns: unknown): string {
  if (typeof ns !== 'string' || ns.length === 0) {
    return '';
  }
  const dot = ns.indexOf('.');
  return dot >= 0 ? ns.slice(0, dot) : ns;
}

function recordOplogMutation(
  doc: Record<string, unknown>,
  mutationsByDb: Record<string, number>,
): void {
  const op = typeof doc.op === 'string' ? doc.op : '';
  if (op === 'n') {
    return;
  }
  const payload =
    doc.o && typeof doc.o === 'object'
      ? (doc.o as Record<string, unknown>)
      : null;
  if (op === 'c' && payload && Array.isArray(payload.applyOps)) {
    for (const nested of payload.applyOps) {
      if (nested && typeof nested === 'object') {
        recordOplogMutation(nested as Record<string, unknown>, mutationsByDb);
      }
    }
    return;
  }
  const targetDb = dbFromOplogNs(doc.ns);
  if (targetDb) {
    mutationsByDb[targetDb] = (mutationsByDb[targetDb] ?? 0) + 1;
  } else {
    mutationsByDb['*'] = (mutationsByDb['*'] ?? 0) + 1;
  }
  if (op === 'c' && payload) {
    for (const field of ['renameCollection', 'to']) {
      const refDb = dbFromOplogNs(payload[field]);
      if (refDb && refDb !== targetDb) {
        mutationsByDb[refDb] = (mutationsByDb[refDb] ?? 0) + 1;
      }
    }
  }
}

async function readArchivePrelude(
  reader: BufferedByteReader,
  bson: BsonModule,
): Promise<{ serverVersion: string; metas: ArchiveCollectionMeta[] }> {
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
  const headerDoc = bson.deserialize(await reader.readBytes(preludeHeaderLen));
  const serverVersion = strField(headerDoc, 'server_version');

  const metas: ArchiveCollectionMeta[] = [];
  for (;;) {
    const nextLen = await reader.peekInt32LE();
    if (nextLen === null) {
      throw new Error('Unexpected EOF inside MongoDB archive prelude');
    }
    if (nextLen === TERMINATOR) {
      await reader.readBytes(4);
      return { serverVersion, metas };
    }
    if (nextLen < 5) {
      throw new Error(`Invalid prelude metadata BSON length: ${nextLen}`);
    }
    const metaBuf = await reader.readBytes(nextLen);
    const meta = bson.deserialize(metaBuf);
    metas.push({
      db: strField(meta, 'db'),
      collection: strField(meta, 'collection'),
      size: Number(meta.size ?? 0),
      type: strField(meta, 'type') || 'collection',
    });
  }
}

function namespaceKey(dbName: string, collection: string): string {
  return dbName ? `${dbName}.${collection}` : collection;
}

function buildExpectedNamespaces(
  metas: ArchiveCollectionMeta[],
  serverVersion: string,
): Set<string> {
  const viewlessTimeSeries = isMongoServerAtLeast83(serverVersion);
  const expected = new Set<string>();
  for (const m of metas) {
    if (!m.collection) {
      continue;
    }
    if (isTopLevelOplog(m.db, m.collection)) {
      expected.add(m.collection);
      continue;
    }
    if (!m.db) {
      continue;
    }
    if (
      m.type === 'timeseries' &&
      !viewlessTimeSeries &&
      !m.collection.startsWith('system.buckets.')
    ) {
      expected.add(`${m.db}.system.buckets.${m.collection}`);
    } else {
      expected.add(`${m.db}.${m.collection}`);
    }
  }
  return expected;
}

function openArchiveStream(
  filePath: string,
  gzip?: boolean,
): { raw: Readable; stream: Readable } {
  const isGz = gzip ?? detectGzipHeader(filePath);
  const raw = createReadStream(filePath, { highWaterMark: 1024 * 1024 });
  if (!isGz) {
    return { raw, stream: raw };
  }
  const gunzip = createGunzip({ chunkSize: 1024 * 1024 });
  raw.on('error', (err) => gunzip.destroy(err));
  const stream = raw.pipe(gunzip);
  return { raw, stream };
}

async function* readNamespaceChunk(
  reader: BufferedByteReader,
  bson: BsonModule,
  dbName: string,
  collection: string,
  nsKey: string,
  wanted: boolean,
  inspectOplog: boolean,
  crcState: Map<string, bigint>,
  oplogMutationsByDb: Record<string, number>,
): AsyncGenerator<ArchiveEntry> {
  let runningCrc = crcState.get(nsKey) ?? 0n;
  for (;;) {
    const docLen = await reader.peekInt32LE();
    if (docLen === null) {
      throw new Error(
        `Unexpected EOF inside MongoDB archive chunk for ${nsKey} (missing -1 terminator)`,
      );
    }
    if (docLen === TERMINATOR) {
      await reader.readBytes(4);
      crcState.set(nsKey, runningCrc);
      return;
    }
    if (docLen < 5) {
      throw new Error(`Invalid document BSON length ${docLen} in ${nsKey}`);
    }
    const docBuf = await reader.readBytes(docLen);
    runningCrc = crc64Ecma(docBuf, runningCrc);
    if (inspectOplog) {
      recordOplogMutation(bson.deserialize(docBuf), oplogMutationsByDb);
    }
    if (wanted) {
      yield {
        db: dbName,
        collection,
        doc: bson.deserialize(docBuf) as MongoDoc,
      };
    }
  }
}

async function consumeEofHeader(params: {
  reader: BufferedByteReader;
  ns: Record<string, unknown>;
  dbName: string;
  collection: string;
  expectedNamespaces: Set<string>;
  nsState: Map<string, 'open' | 'eof'>;
  crcState: Map<string, bigint>;
  crcByNamespace: Record<string, string>;
}): Promise<'stop' | 'continue'> {
  const {
    reader,
    ns,
    dbName,
    collection,
    expectedNamespaces,
    nsState,
    crcState,
    crcByNamespace,
  } = params;
  const nextVal = await reader.peekInt32LE();
  if (nextVal === TERMINATOR) {
    await reader.readBytes(4);
  } else if (dbName || collection) {
    throw new Error(
      `Truncated MongoDB archive: missing -1 terminator after EOF marker for ${namespaceKey(dbName, collection)}`,
    );
  }
  if (!dbName && !collection) {
    if (await reader.hasMoreBytes()) {
      throw new Error(
        'Malformed MongoDB archive: trailing data after terminal archive EOF marker',
      );
    }
    return 'stop';
  }

  const key = namespaceKey(dbName, collection);
  if (!expectedNamespaces.has(key)) {
    throw new Error(
      `Malformed MongoDB archive: undeclared namespace EOF '${key}' not present in prelude`,
    );
  }
  if (nsState.get(key) === 'eof') {
    throw new Error(
      `Malformed MongoDB archive: duplicate EOF marker for namespace '${key}'`,
    );
  }
  const expectedCrc = normalizeCrc64(ns.CRC);
  if (expectedCrc === null) {
    throw new Error(
      `Malformed MongoDB archive: missing or invalid BSON int64 CRC on EOF marker for '${key}'`,
    );
  }
  const computedCrc = crcState.get(key) ?? 0n;
  if (computedCrc !== expectedCrc) {
    throw new Error(
      `MongoDB archive CRC64 mismatch for '${key}': expected 0x${expectedCrc.toString(16).padStart(16, '0')}, computed 0x${computedCrc.toString(16).padStart(16, '0')}`,
    );
  }
  crcByNamespace[key] = computedCrc.toString();
  nsState.set(key, 'eof');
  return 'continue';
}

/** Fast prelude preflight (verifies magic, gzip header, `bson`, and prelude). */
export async function preflightMongoArchive(
  filePath: string,
  options: { gzip?: boolean } = {},
): Promise<ArchiveCollectionMeta[]> {
  const bson = loadBson();
  const { raw, stream } = openArchiveStream(filePath, options.gzip);
  try {
    const reader = new BufferedByteReader(stream);
    const { metas } = await readArchivePrelude(reader, bson);
    return metas;
  } finally {
    stream.destroy();
    if (raw !== stream) {
      raw.destroy();
    }
  }
}

/**
 * Full archive integrity validation pass run BEFORE destructive `TRUNCATE`
 * (A-R2-04): verifies gzip completion, every BSON doc, chunk terminators,
 * per-namespace EOF state machine, and CRC64-ECMA checksums.
 */
export async function validateFullMongoArchive(
  filePath: string,
  options: { gzip?: boolean } = {},
): Promise<{
  prelude: ArchiveCollectionMeta[];
  summary: ArchiveCompletionSummary;
  docCountsByNamespace: Record<string, number>;
}> {
  let prelude: ArchiveCollectionMeta[] = [];
  let summary: ArchiveCompletionSummary = {
    expectedNamespaces: [],
    completedNamespaces: [],
    crcByNamespace: Object.create(null) as Record<string, string>,
    oplogMutationsByDb: Object.create(null) as Record<string, number>,
  };
  const docCountsByNamespace = Object.create(null) as Record<string, number>;
  for await (const entry of streamMongoArchive(filePath, {
    gzip: options.gzip,
    onPrelude: (metas) => {
      prelude = metas;
    },
    onComplete: (done) => {
      summary = done;
    },
  })) {
    const key = namespaceKey(entry.db, entry.collection);
    docCountsByNamespace[key] = (docCountsByNamespace[key] ?? 0) + 1;
  }
  return { prelude, summary, docCountsByNamespace };
}

function validateDataNamespace(
  dbName: string,
  collection: string,
  expectedNamespaces: Set<string>,
  nsState: Map<string, 'open' | 'eof'>,
): { key: string; isOplog: boolean } {
  const isOplog = isTopLevelOplog(dbName, collection);
  if ((!dbName || !collection) && !isOplog) {
    throw new Error(
      'Invalid MongoDB archive namespace header missing db/collection',
    );
  }
  const key = namespaceKey(dbName, collection);
  if (!expectedNamespaces.has(key)) {
    throw new Error(
      `Malformed MongoDB archive: undeclared namespace '${key}' not present in prelude`,
    );
  }
  if (nsState.get(key) === 'eof') {
    throw new Error(
      `Malformed MongoDB archive: received data after EOF for namespace '${key}'`,
    );
  }
  nsState.set(key, 'open');
  return { key, isOplog };
}

export async function* streamMongoArchive(
  filePath: string,
  options: {
    gzip?: boolean;
    onPrelude?: (collections: ArchiveCollectionMeta[]) => void;
    onComplete?: (summary: ArchiveCompletionSummary) => void;
    filterCollections?: Set<string>;
  } = {},
): AsyncGenerator<ArchiveEntry> {
  const bson = loadBson();
  const { raw, stream } = openArchiveStream(filePath, options.gzip);
  const reader = new BufferedByteReader(stream);

  try {
    const { serverVersion, metas } = await readArchivePrelude(reader, bson);
    options.onPrelude?.(metas);

    const expectedNamespaces = buildExpectedNamespaces(metas, serverVersion);
    const nsState = new Map<string, 'open' | 'eof'>();
    const crcState = new Map<string, bigint>();
    const crcByNamespace = Object.create(null) as Record<string, string>;
    const oplogMutationsByDb = Object.create(null) as Record<string, number>;
    for (const ns of expectedNamespaces) {
      nsState.set(ns, 'open');
    }

    for (;;) {
      const hdrLen = await reader.peekInt32LE();
      if (hdrLen === null) {
        break;
      }
      if (hdrLen === TERMINATOR) {
        throw new Error(
          'Malformed MongoDB archive: unexpected standalone -1 terminator between chunks',
        );
      }
      if (hdrLen < 5) {
        throw new Error(`Invalid namespace header BSON length: ${hdrLen}`);
      }
      const ns = bson.deserialize(await reader.readBytes(hdrLen), {
        promoteLongs: false,
      });
      const dbName = strField(ns, 'db');
      const collection = strField(ns, 'collection');
      if (ns.EOF === true) {
        const action = await consumeEofHeader({
          reader,
          ns,
          dbName,
          collection,
          expectedNamespaces,
          nsState,
          crcState,
          crcByNamespace,
        });
        if (action === 'stop') {
          break;
        }
        continue;
      }
      const { key, isOplog } = validateDataNamespace(
        dbName,
        collection,
        expectedNamespaces,
        nsState,
      );
      const inspectOplog = isOplogNamespace(dbName, collection);
      const wanted =
        !isOplog &&
        (!options.filterCollections ||
          options.filterCollections.has(collection));
      yield* readNamespaceChunk(
        reader,
        bson,
        dbName,
        collection,
        key,
        wanted,
        inspectOplog,
        crcState,
        oplogMutationsByDb,
      );
    }

    const missing = [...nsState.entries()]
      .filter(([, state]) => state !== 'eof')
      .map(([ns]) => ns);
    if (missing.length > 0) {
      throw new Error(
        `Incomplete MongoDB archive: missing per-collection EOF markers for ${missing.join(', ')}`,
      );
    }

    options.onComplete?.({
      expectedNamespaces: [...expectedNamespaces],
      completedNamespaces: [...nsState.keys()],
      crcByNamespace,
      oplogMutationsByDb,
    });
  } finally {
    stream.destroy();
    if (raw !== stream) {
      raw.destroy();
    }
  }
}
