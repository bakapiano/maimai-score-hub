/**
 * Pure string/JSON sanitization helpers and O(1)-memory streaming digest
 * extracted from `transform.ts` to keep each module focused and concise.
 */
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';

import type { NewUserScoreRow } from '../../common/pg/schema';

/** ObjectId | string | null -> 24-hex string | null */
export function oid(value: unknown): string | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (typeof value === 'string') {
    return value;
  }
  const v = value as { toHexString?: () => string; $oid?: string };
  if (typeof v.toHexString === 'function') {
    return v.toHexString();
  }
  if (typeof v.$oid === 'string') {
    return v.$oid;
  }
  return String(value as string);
}

export function date(value: unknown): Date | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  const d = new Date(value as string);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function dateOr(value: unknown, fallback: Date): Date {
  return date(value) ?? fallback;
}

export function num(value: unknown): number | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const n =
    typeof value === 'object' && value !== null && 'toNumber' in value
      ? (value as { toNumber: () => number }).toNumber()
      : Number(value);
  return Number.isFinite(n) ? n : null;
}

export function int(value: unknown): number | null {
  const n = num(value);
  return n === null ? null : Math.trunc(n);
}

const BSON_NUMERIC_TYPES = new Set(['Int32', 'Long', 'Double', 'Decimal128']);

function extractRawInteger(
  value: unknown,
  min: number,
  max: number,
): number | null {
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'bigint') {
    return value >= BigInt(min) && value <= BigInt(max) ? Number(value) : null;
  }
  if (typeof value === 'string') {
    return /^(0|[1-9]\d*)$/.test(value) ? Number(value) : null;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as { _bsontype?: string; toNumber?: () => number };
    if (
      obj._bsontype &&
      BSON_NUMERIC_TYPES.has(obj._bsontype) &&
      typeof obj.toNumber === 'function'
    ) {
      return obj.toNumber();
    }
  }
  return null;
}

/**
 * Strict integer chart-index parser (A-R2-19): accepts ONLY finite integer
 * numbers, safe bigints, BSON numeric wrappers, or canonical decimal strings
 * (`/^(0|[1-9]\d*)$/`). Rejects `' '`, `false`, `[]`, `1.1`, etc.
 */
export function parseStrictChartIndex(
  value: unknown,
  min = 0,
  max = 10,
): number | null {
  const n = extractRawInteger(value, min, max);
  if (n === null || !Number.isInteger(n) || n < min || n > max) {
    return null;
  }
  return n;
}

export function extractBinary(value: unknown): Buffer {
  if (value === null || value === undefined) {
    return Buffer.alloc(0);
  }
  if (Buffer.isBuffer(value)) {
    return value;
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (typeof value === 'object') {
    const v = value as {
      buffer?: unknown;
      position?: unknown;
      value?: (asRaw?: boolean) => Uint8Array | Buffer;
      $binary?: { base64?: unknown };
    };
    if (v.buffer instanceof Uint8Array) {
      const end =
        typeof v.position === 'number' &&
        v.position >= 0 &&
        v.position <= v.buffer.byteLength
          ? v.position
          : v.buffer.byteLength;
      return Buffer.from(v.buffer.subarray(0, end));
    }
    if (typeof v.value === 'function') {
      const raw = v.value(true);
      return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    }
    if (v.$binary && typeof v.$binary.base64 === 'string') {
      return Buffer.from(v.$binary.base64, 'base64');
    }
  }
  throw new Error(
    `Unsupported binary value shape in Mongo migration: ${typeof value}`,
  );
}

/** "100.5000%" -> 1005000 ; null when unparseable. */
export function parseAchievement(score: unknown): number | null {
  if (score === null || score === undefined) {
    return null;
  }
  const n = Number.parseFloat(String(score as string).replace('%', ''));
  return Number.isFinite(n) ? Math.round(n * 10000) : null;
}

/** O(1)-memory single-pass PostgreSQL digest matching `StreamingUserScoresDigest`. */
export async function computePgUserScoresDigest(pool: Pool): Promise<string> {
  const { rows } = await pool.query<{
    cnt: string;
    hi: string;
    lo: string;
  }>(`
    SELECT count(*)::text AS cnt,
           lpad(to_hex(COALESCE(bit_xor(('x' || substr(h, 1, 16))::bit(64)::bigint), 0)), 16, '0') AS hi,
           lpad(to_hex(COALESCE(bit_xor(('x' || substr(h, 17, 16))::bit(64)::bigint), 0)), 16, '0') AS lo
      FROM (
        SELECT md5(
          friend_code || '|' || music_id || '|' || chart_index::text || '|' ||
          coalesce(score, '') || '|' || coalesce(dx_score, '') || '|' ||
          coalesce(fc, '') || '|' || coalesce(fs, '')
        ) AS h
        FROM user_scores
      ) t
  `);
  const r = rows[0];
  return `${r.cnt}:${r.hi}${r.lo}`;
}

const sanitizationStats = {
  stringsSanitized: 0,
  keysSanitized: 0,
};

export function getSanitizationStats(): {
  stringsSanitized: number;
  keysSanitized: number;
} {
  return { ...sanitizationStats };
}

export function resetSanitizationStats(): void {
  sanitizationStats.stringsSanitized = 0;
  sanitizationStats.keysSanitized = 0;
}

/**
 * Strips embedded NUL (`\u0000`) bytes and replaces unpaired UTF-16 surrogates
 * with U+FFFD so PostgreSQL UTF-8 `text` and `jsonb` COPY/INSERT never fail
 * with invalid byte sequence or Unicode escape errors (A09).
 */
export function sanitizePgString(input: string, isKey = false): string {
  let out = '';
  let changed = false;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code === 0) {
      changed = true;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += input[i] + input[i + 1];
        i += 1;
      } else {
        changed = true;
        out += '\uFFFD';
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      changed = true;
      out += '\uFFFD';
      continue;
    }
    out += input[i];
  }
  if (changed) {
    if (isKey) {
      sanitizationStats.keysSanitized += 1;
    } else {
      sanitizationStats.stringsSanitized += 1;
    }
  }
  return changed ? out : input;
}

function sanitizeJsonObject(
  obj: Record<string, unknown>,
  ancestors: WeakSet<object>,
  path: string,
): unknown {
  if (ancestors.has(obj)) {
    throw new Error(
      `Circular reference detected during JSON sanitization at ${path}`,
    );
  }
  ancestors.add(obj);
  try {
    const special = obj as Record<string, unknown> & {
      toHexString?: () => string;
      $oid?: unknown;
      toJSON?: () => unknown;
    };
    if (typeof special.toHexString === 'function') {
      return sanitizePgString(special.toHexString());
    }
    if (typeof special.$oid === 'string') {
      return sanitizePgString(special.$oid);
    }
    if (typeof special.toJSON === 'function') {
      const jsonVal = special.toJSON();
      if (jsonVal !== obj) {
        return sanitizeJsonValue(jsonVal, ancestors, path);
      }
    }
    // Ordinary `{}` object keeps Object.prototype for Drizzle's entity check
    // (A-R4-01), while Object.defineProperty preserves literal `__proto__`
    // keys without prototype pollution (A-R2-20).
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === '_id' || k === '__v' || v === undefined) {
        continue;
      }
      const cleanKey = sanitizePgString(k, true);
      if (Object.prototype.hasOwnProperty.call(clean, cleanKey)) {
        throw new Error(
          `Normalized JSON key collision at ${path}: key "${cleanKey}" collided after sanitization`,
        );
      }
      Object.defineProperty(clean, cleanKey, {
        value: sanitizeJsonValue(v, ancestors, `${path}.${cleanKey}`),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return clean;
  } finally {
    ancestors.delete(obj);
  }
}

function sanitizeJsonValue(
  value: unknown,
  ancestors: WeakSet<object>,
  path: string,
): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'string') {
    return sanitizePgString(value);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return Buffer.from(
      value.buffer,
      value.byteOffset,
      value.byteLength,
    ).toString('base64');
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      throw new Error(
        `Circular reference detected during JSON sanitization at ${path}`,
      );
    }
    ancestors.add(value);
    try {
      return value.map((item, idx) =>
        sanitizeJsonValue(item, ancestors, `${path}[${idx}]`),
      );
    } finally {
      ancestors.delete(value);
    }
  }
  if (typeof value === 'object') {
    return sanitizeJsonObject(
      value as Record<string, unknown>,
      ancestors,
      path,
    );
  }
  return null;
}

/**
 * Strips Mongo-internal keys (`_id`, `__v`), converts nested ObjectIds/Dates,
 * recursively removes embedded NULs & lone UTF-16 surrogates, preserves
 * `__proto__` keys safely on plain objects, rejects colliding normalized
 * keys, and rejects circular references deterministically (A09, A-R2-20, A-R4-01).
 */
export function jsonClean<T = unknown>(value: unknown): T {
  if (value === undefined) {
    return null as T;
  }
  return sanitizeJsonValue(value, new WeakSet<object>(), '$') as T;
}

type DigestScoreRow = Pick<
  NewUserScoreRow,
  'friendCode' | 'musicId' | 'chartIndex' | 'score' | 'dxScore' | 'fc' | 'fs'
>;

/**
 * O(1)-memory, order-independent streaming digest of `user_scores` rows.
 *
 * Mirrors the exact native single-pass PostgreSQL aggregate:
 *   `count(*) || ':' || lpad(to_hex(COALESCE(bit_xor(('x'||substr(h,1,16))::bit(64)::bigint), 0)), 16, '0')
 *                    || lpad(to_hex(COALESCE(bit_xor(('x'||substr(h,17,16))::bit(64)::bigint), 0)), 16, '0')`
 */
export class StreamingUserScoresDigest {
  private xorHi = 0n;
  private xorLo = 0n;
  count = 0;

  add(r: DigestScoreRow): void {
    const line = `${r.friendCode}|${r.musicId}|${r.chartIndex}|${r.score ?? ''}|${r.dxScore ?? ''}|${r.fc ?? ''}|${r.fs ?? ''}`;
    const h = createHash('md5').update(line).digest();
    this.xorHi ^= h.readBigInt64BE(0);
    this.xorLo ^= h.readBigInt64BE(8);
    this.count += 1;
  }

  /** Cancels a previously added row (XOR is self-inverse). */
  remove(r: DigestScoreRow): void {
    const line = `${r.friendCode}|${r.musicId}|${r.chartIndex}|${r.score ?? ''}|${r.dxScore ?? ''}|${r.fc ?? ''}|${r.fs ?? ''}`;
    const h = createHash('md5').update(line).digest();
    this.xorHi ^= h.readBigInt64BE(0);
    this.xorLo ^= h.readBigInt64BE(8);
    this.count -= 1;
  }

  digest(): string {
    const hiHex = BigInt.asUintN(64, this.xorHi).toString(16).padStart(16, '0');
    const loHex = BigInt.asUintN(64, this.xorLo).toString(16).padStart(16, '0');
    return `${this.count}:${hiHex}${loHex}`;
  }
}

/** Order-independent digest over an iterable of score rows (convenience wrapper). */
export function userScoresDigest(rows: Iterable<DigestScoreRow>): string {
  const acc = new StreamingUserScoresDigest();
  for (const r of rows) {
    acc.add(r);
  }
  return acc.digest();
}
