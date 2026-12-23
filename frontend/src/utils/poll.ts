/**
 * Polling helpers used by login flows (friend code / QR code) and any
 * other long-running async job endpoint.
 *
 *  - Default interval 1s.
 *  - 5xx failures are retried with exponential backoff. Only after
 *    `maxFailures` consecutive 5xx in a row is the poll considered
 *    dead.
 *  - The polled function returns either { done: true, value } to stop
 *    or { done: false } to keep polling.
 *  - Network errors (fetch reject) are treated like 5xx.
 */

export type PollOk<T> = { done: true; value: T };
export type PollWait = { done: false };
export type PollResult<T> = PollOk<T> | PollWait;

export interface PollOptions {
  /** Stable poll interval in ms. Default 1000. */
  intervalMs?: number;
  /** How many consecutive 5xx / network errors to tolerate. Default 5. */
  maxFailures?: number;
  /** Backoff schedule (ms) when a 5xx happens. Indexed by failure count. */
  backoff?: number[];
  /** Hard deadline; throws after this. Default 5 min. */
  timeoutMs?: number;
  /** Cancellation. */
  signal?: AbortSignal;
}

import { formatUserFacingError } from "./errorMessages";

const DEFAULT_BACKOFF = [1_000, 2_000, 4_000, 8_000, 16_000];
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

export class PollAborted extends Error {
  constructor() {
    super("polling aborted");
    this.name = "PollAborted";
  }
}
export class PollTimeout extends Error {
  constructor() {
    super("等待结果超时，请重试");
    this.name = "PollTimeout";
  }
}
export class PollDead extends Error {
  readonly lastError: unknown;
  constructor(lastError: unknown) {
    super("网络连接异常，请检查网络后重试");
    this.name = "PollDead";
    this.lastError = lastError;
  }
}

/**
 * Tag a fetch error so pollWithBackoff knows it was a 5xx vs a 4xx
 * (which should propagate immediately, NOT retry).
 */
export class HttpServerError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpServerError";
    this.status = status;
  }
}
export class HttpClientError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, body: unknown, message: string) {
    super(message);
    this.name = "HttpClientError";
    this.status = status;
    this.body = body;
  }
}

export async function pollWithBackoff<T>(
  fn: () => Promise<PollResult<T>>,
  opts: PollOptions = {},
): Promise<T> {
  const interval = opts.intervalMs ?? 1_000;
  const maxFails = opts.maxFailures ?? 5;
  const backoff = opts.backoff ?? DEFAULT_BACKOFF;
  const deadline = Date.now() + (opts.timeoutMs ?? 5 * 60_000);

  let consecutiveFails = 0;
  let lastErr: unknown = null;

  while (Date.now() < deadline) {
    if (opts.signal?.aborted) {throw new PollAborted();}
    try {
      const r = await fn();
      consecutiveFails = 0; // success resets the counter
      if (r.done) {return r.value;}
      await sleep(interval, opts.signal);
      continue;
    } catch (err) {
      // 4xx → propagate immediately. Caller decides what to do.
      if (err instanceof HttpClientError) {throw err;}

      // 5xx / network → backoff and try again, unless we exhausted.
      lastErr = err;
      consecutiveFails++;
      if (consecutiveFails >= maxFails) {
        throw new PollDead(lastErr);
      }
      const wait = backoff[Math.min(consecutiveFails - 1, backoff.length - 1)];
      await sleep(wait, opts.signal);
    }
  }
  throw new PollTimeout();
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new PollAborted());
      return;
    }
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new PollAborted());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Wraps `fetch` so the caller can plug it into pollWithBackoff. 2xx
 * resolves with the parsed JSON, 4xx throws HttpClientError (no retry),
 * 5xx / network throws HttpServerError (retried).
 */
export async function fetchForPoll(
  input: RequestInfo | URL,
  init?: RequestInit,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<{ status: number; body: unknown }> {
  const controller = new AbortController();
  const onAbort = () => controller.abort(init?.signal?.reason);
  if (init?.signal?.aborted) {
    onAbort();
  } else {
    init?.signal?.addEventListener("abort", onAbort, { once: true });
  }
  const timeout = setTimeout(
    () => controller.abort(new Error("request timed out")),
    Math.max(1, timeoutMs),
  );

  let res: Response;
  let text: string;
  try {
    res = await fetch(input, { ...init, signal: controller.signal });
    text = await res.text();
  } catch (err) {
    // network errors look like 5xx for retry purposes
    throw new HttpServerError(
      0,
      err instanceof Error ? err.message : String(err),
    );
  } finally {
    clearTimeout(timeout);
    init?.signal?.removeEventListener("abort", onAbort);
  }
  const body = text ? safeJson(text) : null;
  if (res.status >= 500) {
    throw new HttpServerError(res.status, `HTTP ${res.status}`);
  }
  if (res.status >= 400) {
    const obj =
      body && typeof body === "object"
        ? (body as { message?: unknown; error?: unknown })
        : null;
    const rawMsg =
      typeof obj?.message === "string"
        ? obj.message
        : typeof obj?.error === "string"
          ? obj.error
          : undefined;
    throw new HttpClientError(
      res.status,
      body,
      formatUserFacingError(rawMsg, { status: res.status }),
    );
  }
  return { status: res.status, body };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
