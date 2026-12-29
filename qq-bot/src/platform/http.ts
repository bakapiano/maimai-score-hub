import dns from 'node:dns';
import net from 'node:net';

// Windows TUN / dual-stack safety: prefer IPv4 and disable Happy Eyeballs
// to avoid TLS handshake ECONNRESET / timeouts against api.bot.qq.com.
dns.setDefaultResultOrder('ipv4first');
net.setDefaultAutoSelectFamily(false);

export async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  attempts = 5,
  timeoutMs = 12_000,
): Promise<Response> {
  let lastErr: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fetch(url, {
        ...init,
        signal: init.signal ?? AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      lastErr = err;
      if (i < attempts) {
        await new Promise((r) => setTimeout(r, 200 * i));
      }
    }
  }
  throw lastErr;
}

export function sanitizeFixture(value: unknown): unknown {
  if (typeof value === 'string') {
    if (/^[0-9A-F]{32}$/i.test(value)) {
      return `${value.slice(0, 4)}REDACTED${value.slice(-4)}`;
    }
    if (value.length > 64 && /^[A-Za-z0-9_.-]+$/.test(value)) {
      return `${value.slice(0, 8)}...REDACTED`;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeFixture);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (/secret|token|authorization/i.test(k)) {
        out[k] = 'REDACTED';
      } else if (k === 'file_data' && typeof v === 'string') {
        out[k] = `<base64:${v.length}>`;
      } else {
        out[k] = sanitizeFixture(v);
      }
    }
    return out;
  }
  return value;
}
