import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

const DEFAULT_MAX_DECOMPRESSED_BYTES = 32 * 1024 * 1024;

export function compressZstd(data: Uint8Array | Buffer): Uint8Array {
  const input = Buffer.isBuffer(data)
    ? data
    : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array(zstdCompressSync(input));
}

export function decompressZstd(
  data: Uint8Array | Buffer,
  maxOutputBytes = DEFAULT_MAX_DECOMPRESSED_BYTES,
): Buffer {
  const input = Buffer.isBuffer(data)
    ? data
    : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const output = zstdDecompressSync(input, { maxOutputLength: maxOutputBytes });
  return Buffer.isBuffer(output) ? output : Buffer.from(output);
}

export function compressZstdJson(value: unknown): Uint8Array {
  return compressZstd(Buffer.from(JSON.stringify(value), 'utf8'));
}

export function decompressZstdJson<T>(
  data: Uint8Array | Buffer,
  maxOutputBytes = DEFAULT_MAX_DECOMPRESSED_BYTES,
): T {
  const raw = decompressZstd(data, maxOutputBytes).toString('utf8');
  return JSON.parse(raw) as T;
}
