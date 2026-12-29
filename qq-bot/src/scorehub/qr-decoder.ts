import jpeg from 'jpeg-js';
import jsQRModule from 'jsqr';
import { PNG } from 'pngjs';

import { fetchWithRetry } from '../platform/qq-client.js';

type JsQrFn = (
  data: Uint8ClampedArray,
  width: number,
  height: number,
  options?: {
    inversionAttempts?:
      | 'dontInvert'
      | 'onlyInvert'
      | 'attemptBoth'
      | 'invertFirst';
  },
) => { data: string } | null;

const jsQR: JsQrFn =
  typeof jsQRModule === 'function'
    ? (jsQRModule as unknown as JsQrFn)
    : (jsQRModule as unknown as { default: JsQrFn }).default;

export function normalizeMaimaiQr(raw: string | null | undefined): string | null {
  if (!raw) {return null;}
  const trimmed = raw.trim();
  return /^SGWCMAID/i.test(trimmed) ? trimmed : null;
}

export function decodeQrFromRgba(
  data: Uint8ClampedArray,
  width: number,
  height: number,
): string | null {
  const result = jsQR(data, width, height, {
    inversionAttempts: 'attemptBoth',
  });
  return result?.data ? result.data.trim() : null;
}

export function decodeQrFromImageBuffer(
  buffer: Buffer,
  contentType = '',
): string | null {
  const ct = contentType.toLowerCase();
  const isPng =
    ct.includes('png') ||
    (buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47);
  const isJpeg =
    ct.includes('jpeg') ||
    ct.includes('jpg') ||
    (buffer.length >= 3 &&
      buffer[0] === 0xff &&
      buffer[1] === 0xd8 &&
      buffer[2] === 0xff);

  try {
    if (isPng) {
      const png = PNG.sync.read(buffer);
      return decodeQrFromRgba(
        new Uint8ClampedArray(png.data),
        png.width,
        png.height,
      );
    }
    if (isJpeg) {
      const decoded = jpeg.decode(buffer, { useTArray: true });
      return decodeQrFromRgba(
        new Uint8ClampedArray(decoded.data),
        decoded.width,
        decoded.height,
      );
    }
    // Try PNG then JPEG when magic bytes / content-type are ambiguous
    try {
      const png = PNG.sync.read(buffer);
      return decodeQrFromRgba(
        new Uint8ClampedArray(png.data),
        png.width,
        png.height,
      );
    } catch {
      const decoded = jpeg.decode(buffer, { useTArray: true });
      return decodeQrFromRgba(
        new Uint8ClampedArray(decoded.data),
        decoded.width,
        decoded.height,
      );
    }
  } catch {
    return null;
  }
}

export async function decodeMaimaiQrFromUrl(url: string): Promise<string | null> {
  const res = await fetchWithRetry(url, {}, 2, 12_000);
  if (!res.ok) {
    throw new Error(`Failed to download image attachment (${res.status})`);
  }
  const contentType = res.headers.get('content-type') ?? '';
  const buffer = Buffer.from(await res.arrayBuffer());
  const raw = decodeQrFromImageBuffer(buffer, contentType);
  return normalizeMaimaiQr(raw);
}
