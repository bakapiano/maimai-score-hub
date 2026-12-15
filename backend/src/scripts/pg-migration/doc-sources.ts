/**
 * Streaming document readers for sample JSONL(.gz) and live MongoDB cursors,
 * with preflight validation and explicit source-database enforcement
 * (A-R2-04, A-R2-11).
 */
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';

import {
  KNOWN_MIGRATION_COLLECTIONS,
  REQUIRED_CUTOVER_COLLECTIONS,
} from './migration-safety';
import { detectGzipHeader } from './mongo-archive-reader';
import type { MongoDoc } from './transform';

export interface DocSource {
  readonly sourceDatabase?: string;
  streamCollection(name: string): AsyncIterable<MongoDoc>;
  close(): Promise<void>;
}

function unwrapSingleEjsonKey(
  key: string,
  val: unknown,
): { matched: true; value: unknown } | { matched: false } {
  if (key === '$oid' && typeof val === 'string') {
    return { matched: true, value: val };
  }
  if (key === '$date') {
    if (typeof val === 'string' || typeof val === 'number') {
      return { matched: true, value: new Date(val) };
    }
    if (val && typeof val === 'object' && '$numberLong' in val) {
      return {
        matched: true,
        value: new Date(Number((val as { $numberLong: string }).$numberLong)),
      };
    }
  }
  if (
    key === '$numberLong' ||
    key === '$numberInt' ||
    key === '$numberDouble'
  ) {
    return { matched: true, value: Number(val) };
  }
  if (key === '$binary' && val && typeof val === 'object') {
    const b64 = (val as { base64?: string }).base64;
    if (typeof b64 === 'string') {
      return { matched: true, value: Buffer.from(b64, 'base64') };
    }
  }
  return { matched: false };
}

function unwrapEjson(val: unknown): unknown {
  if (val === null || val === undefined || typeof val !== 'object') {
    return val;
  }
  if (Array.isArray(val)) {
    return val.map(unwrapEjson);
  }
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 1) {
    const unwrapped = unwrapSingleEjsonKey(keys[0], obj[keys[0]]);
    if (unwrapped.matched) {
      return unwrapped.value;
    }
  }
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    out[k] = unwrapEjson(obj[k]);
  }
  return out;
}

function resolveSampleFile(pathArg: string): string {
  if (!existsSync(pathArg)) {
    throw new Error(`Sample path not found: ${pathArg}`);
  }
  if (statSync(pathArg).isDirectory()) {
    const match = readdirSync(pathArg).find(
      (f) => f.endsWith('.jsonl.gz') || f.endsWith('.jsonl'),
    );
    if (!match) {
      throw new Error(`No .jsonl or .jsonl.gz sample found in ${pathArg}`);
    }
    return join(pathArg, match);
  }
  return pathArg;
}

/**
 * Full preflight validation of a JSONL(.gz) file BEFORE destructive `TRUNCATE`
 * (A-R2-04): decompresses completely and validates JSON syntax on every record.
 */
export async function validateJsonlSource(
  samplePath: string,
  options: { allowEmptySource?: boolean } = {},
): Promise<{
  file: string;
  totalLines: number;
  recognizedLines: number;
  counts: Record<string, number>;
}> {
  const file = resolveSampleFile(samplePath);
  const raw = createReadStream(file);
  const isGz = detectGzipHeader(file);
  let stream: NodeJS.ReadableStream = raw;
  if (isGz) {
    const gunzip = createGunzip();
    raw.on('error', (err) => gunzip.destroy(err));
    stream = raw.pipe(gunzip);
  }
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  const counts: Record<string, number> = {};
  let totalLines = 0;
  let recognizedLines = 0;
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    totalLines += 1;
    const parsed = JSON.parse(trimmed) as { c?: unknown; d?: unknown };
    if (
      typeof parsed.c !== 'string' ||
      !parsed.d ||
      typeof parsed.d !== 'object'
    ) {
      throw new Error(
        `Malformed JSONL record at line ${totalLines} in ${file}: expected { c: string, d: object }`,
      );
    }
    counts[parsed.c] = (counts[parsed.c] ?? 0) + 1;
    if (KNOWN_MIGRATION_COLLECTIONS.has(parsed.c)) {
      recognizedLines += 1;
    }
  }
  if (!options.allowEmptySource) {
    if (totalLines === 0) {
      throw new Error(
        `Sample JSONL source '${file}' contains 0 records; refusing import (pass --allow-empty-source for empty test fixtures)`,
      );
    }
    if (recognizedLines === 0) {
      const seenColls = Object.keys(counts).sort().join(', ');
      throw new Error(
        `Sample JSONL source '${file}' contains no recognized application collections (found only: ${seenColls})`,
      );
    }
  }
  return { file, totalLines, recognizedLines, counts };
}

export function openJsonlSource(samplePath: string): DocSource {
  const file = resolveSampleFile(samplePath);
  const isGz = detectGzipHeader(file);
  return {
    async *streamCollection(target: string): AsyncGenerator<MongoDoc> {
      const raw = createReadStream(file);
      let stream: NodeJS.ReadableStream = raw;
      if (isGz) {
        const gunzip = createGunzip();
        raw.on('error', (err) => gunzip.destroy(err));
        stream = raw.pipe(gunzip);
      }
      const rl = createInterface({ input: stream, crlfDelay: Infinity });
      for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        const parsed = JSON.parse(trimmed) as { c?: string; d?: unknown };
        if (parsed.c === target && parsed.d) {
          yield unwrapEjson(parsed.d) as MongoDoc;
        }
      }
    },
    async close() {
      // Nothing to close for file streams
    },
  };
}

/**
 * Extracts an explicit MongoDB database name from URI path or `--mongo-db`,
 * using the official MongoDB `ConnectionString` parser so replica-set seed
 * lists (`mongodb://a:27017,b:27017/maimai_web?replicaSet=rs0`) and
 * `mongodb+srv://` URIs are accepted cleanly (A-R2-11, A-R3-19).
 */
export function resolveExplicitMongoDb(
  mongoUri: string,
  sourceDatabase?: string,
): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { ConnectionString } = require('mongodb-connection-string-url') as {
    ConnectionString: new (uri: string) => { pathname: string };
  };
  let parsed: { pathname: string };
  try {
    parsed = new ConnectionString(mongoUri);
  } catch (error) {
    throw new Error(
      `Invalid MongoDB URI: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
  const explicit = sourceDatabase?.trim();
  if (explicit) {
    return explicit;
  }
  const fromPath = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  if (!fromPath) {
    throw new Error(
      'Live MongoDB migration requires an explicit database name in --mongo-uri path or --mongo-db <name>',
    );
  }
  return fromPath;
}

export async function openMongoSource(
  mongoUri: string,
  options: {
    sourceDatabase?: string;
    requiredCollections?: readonly string[];
    allowMissingCollections?: boolean;
  } = {},
): Promise<DocSource> {
  const dbName = resolveExplicitMongoDb(mongoUri, options.sourceDatabase);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { MongoClient } = require('mongodb') as {
    MongoClient: new (uri: string) => {
      connect: () => Promise<void>;
      db: (name: string) => {
        collection: (name: string) => {
          find: (q: object) => AsyncIterable<MongoDoc>;
          countDocuments: (
            q: object,
            opts?: { limit?: number },
          ) => Promise<number>;
        };
        listCollections: () => {
          toArray: () => Promise<Array<{ name: string }>>;
        };
      };
      close: () => Promise<void>;
    };
  };
  const client = new MongoClient(mongoUri);
  await client.connect();
  try {
    const db = client.db(dbName);
    const existing = new Set(
      (await db.listCollections().toArray()).map((c) => c.name),
    );
    if (!options.allowMissingCollections) {
      const required =
        options.requiredCollections ?? REQUIRED_CUTOVER_COLLECTIONS;
      const missing = required.filter((c) => !existing.has(c));
      if (missing.length > 0) {
        throw new Error(
          `MongoDB database '${dbName}' is missing mandatory collection(s): ${missing.join(', ')}`,
        );
      }
      const empty: string[] = [];
      for (const coll of required) {
        const hasDoc = await db
          .collection(coll)
          .countDocuments({}, { limit: 1 });
        if (hasDoc === 0) {
          empty.push(coll);
        }
      }
      if (empty.length > 0) {
        throw new Error(
          `MongoDB database '${dbName}' has empty mandatory collection(s): ${empty.join(', ')}`,
        );
      }
    }
    return {
      sourceDatabase: dbName,
      async *streamCollection(target: string): AsyncGenerator<MongoDoc> {
        if (!existing.has(target)) {
          return;
        }
        for await (const doc of db.collection(target).find({})) {
          yield doc;
        }
      },
      async close() {
        await client.close();
      },
    };
  } catch (err) {
    await client.close().catch(() => undefined);
    throw err;
  }
}
