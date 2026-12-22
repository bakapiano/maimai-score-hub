import { AsyncLocalStorage } from "async_hooks";

import { REQUEST_PRIORITY_MAINTENANCE } from "./request-priority.ts";

const REQUEST_INTERVAL_MS = 834;
const INITIAL_FREEZE_DURATION_MS = getEnvNonNegativeInt(
  "DXNET_INITIAL_FREEZE_MS",
  30_000,
);
const MAX_FREEZE_DURATION_MS = 5 * 60_000;
const DEFAULT_COLD_START_DELAY_MS = getEnvNonNegativeInt(
  "DXNET_COLD_START_DELAY_MS",
  3_000,
);
const DEFAULT_COLD_START_WARMUP_REQUESTS = getEnvNonNegativeInt(
  "DXNET_COLD_START_WARMUP_REQUESTS",
  3,
);
const DEFAULT_COLD_START_INTERVAL_MS = getEnvNonNegativeInt(
  "DXNET_COLD_START_INTERVAL_MS",
  2_000,
);

export interface RequestThrottleColdStartOptions {
  /** Initial silent cooldown after process/throttle creation before the first DXNet request. */
  delayMs?: number;
  /** Number of initial requests paced at warmupIntervalMs (also disables batch bursting). */
  warmupRequests?: number;
  /** Minimum interval (ms) between requests during the cold-start warmup phase. */
  warmupIntervalMs?: number;
}

interface BatchContext {
  count: number;
  label?: string;
}

interface ThrottleQueueEntry {
  priority: number;
  sequence: number;
  batch?: BatchContext;
  resolve: () => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface ThrottleClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const defaultClock: ThrottleClock = {
  now: () => Date.now(),
  sleep,
};

export class RequestThrottle {
  private lastRequestStartTime = Number.NEGATIVE_INFINITY;
  private frozenUntil = 0;
  private readonly coldStartUntil: number;
  private coldStartLogged = false;
  private warmupRequestsRemaining: number;
  private readonly coldStartWarmupIntervalMs: number;
  private throttleSequence = 0;
  private throttlePumpRunning = false;
  private nextFreezeDurationMs: number;
  private readonly batchStorage = new AsyncLocalStorage<BatchContext>();
  private readonly throttleQueue: ThrottleQueueEntry[] = [];
  private readonly clock: ThrottleClock;
  private readonly requestIntervalMs: number;
  private readonly freezeDurationMs: number;
  private readonly maxFreezeDurationMs: number;

  constructor(
    clock: ThrottleClock = defaultClock,
    requestIntervalMs = REQUEST_INTERVAL_MS,
    freezeDurationMs = INITIAL_FREEZE_DURATION_MS,
    maxFreezeDurationMs = MAX_FREEZE_DURATION_MS,
    coldStartOptions: RequestThrottleColdStartOptions = {},
  ) {
    this.clock = clock;
    this.requestIntervalMs = requestIntervalMs;
    this.freezeDurationMs = freezeDurationMs;
    this.maxFreezeDurationMs = maxFreezeDurationMs;
    this.nextFreezeDurationMs = freezeDurationMs;

    const coldStartDelayMs = Math.max(
      0,
      coldStartOptions.delayMs ?? DEFAULT_COLD_START_DELAY_MS,
    );
    this.coldStartUntil = this.clock.now() + coldStartDelayMs;
    this.warmupRequestsRemaining = Math.max(
      0,
      Math.floor(
        coldStartOptions.warmupRequests ?? DEFAULT_COLD_START_WARMUP_REQUESTS,
      ),
    );
    this.coldStartWarmupIntervalMs = Math.max(
      requestIntervalMs,
      coldStartOptions.warmupIntervalMs ?? DEFAULT_COLD_START_INTERVAL_MS,
    );
  }

  async runInBatch<T>(fn: () => Promise<T>, label?: string): Promise<T> {
    const existing = this.batchStorage.getStore();
    if (existing) {
      return fn();
    }

    const ctx = { count: 0, label };
    const batchStart = this.clock.now();
    try {
      return await this.batchStorage.run(ctx, fn);
    } finally {
      if (ctx.count > 0) {
        const charged =
          batchStart + (ctx.count - 1) * this.requestIntervalMs;
        if (charged > this.lastRequestStartTime) {
          this.lastRequestStartTime = charged;
        }
        console.log(
          `[MaimaiClient] batch${label ? ` "${label}"` : ""} done: ${ctx.count} requests in ${this.clock.now() - batchStart}ms; throttle credit ${ctx.count * this.requestIntervalMs}ms`,
        );
      }
    }
  }

  freeze(): void {
    const now = this.clock.now();
    if (this.frozenUntil > now) {
      return;
    }
    const freezeDurationMs = this.nextFreezeDurationMs;
    this.frozenUntil = now + freezeDurationMs;
    this.nextFreezeDurationMs = Math.min(
      freezeDurationMs * 2,
      this.maxFreezeDurationMs,
    );
    console.log(
      `[MaimaiClient] 全局冻结 ${freezeDurationMs / 1000} 秒，所有请求将暂停`,
    );
  }

  resetFreezeBackoff(): void {
    this.nextFreezeDurationMs = this.freezeDurationMs;
  }

  waitForSlot(
    priority: number = REQUEST_PRIORITY_MAINTENANCE,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    const batch = this.batchStorage.getStore();
    return new Promise<void>((resolve, reject) => {
      const entry: ThrottleQueueEntry = {
        priority,
        sequence: this.throttleSequence++,
        batch,
        resolve,
        reject,
        signal,
      };
      entry.onAbort = () => {
        const index = this.throttleQueue.indexOf(entry);
        if (index >= 0) {
          this.throttleQueue.splice(index, 1);
          reject(abortError(signal));
        }
      };
      signal?.addEventListener("abort", entry.onAbort, { once: true });
      this.throttleQueue.push(entry);
      this.pumpThrottleQueue();
    });
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (!signal) return this.clock.sleep(ms);
    if (signal.aborted) return Promise.reject(abortError(signal));
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        reject(abortError(signal));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      void this.clock.sleep(ms).then(
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }

  private pumpThrottleQueue(): void {
    if (this.throttlePumpRunning) {
      return;
    }

    this.throttlePumpRunning = true;
    void this.pumpThrottleQueueLoop();
  }

  private async pumpThrottleQueueLoop(): Promise<void> {
    try {
      while (this.throttleQueue.length > 0) {
        const coldStartRemaining = this.coldStartUntil - this.clock.now();
        if (coldStartRemaining > 0) {
          if (!this.coldStartLogged) {
            this.coldStartLogged = true;
            console.log(
              `[MaimaiClient] 冷启动限流保护，等待 ${Math.ceil(coldStartRemaining / 1000)} 秒后开始发送 DXNet 请求`,
            );
          }
          await this.clock.sleep(coldStartRemaining);
          continue;
        }

        const freezeRemaining = this.frozenUntil - this.clock.now();
        if (freezeRemaining > 0) {
          console.log(
            `[MaimaiClient] 请求等待全局冻结解除，剩余 ${Math.ceil(freezeRemaining / 1000)} 秒`,
          );
          await this.clock.sleep(freezeRemaining);
          continue;
        }

        const nextIndex = this.findNextThrottleQueueIndex();
        if (nextIndex < 0) {
          return;
        }

        const next = this.throttleQueue[nextIndex];
        const inWarmup = this.warmupRequestsRemaining > 0;
        const intervalMs = inWarmup
          ? this.coldStartWarmupIntervalMs
          : this.requestIntervalMs;
        const elapsed = this.clock.now() - this.lastRequestStartTime;
        const waitTime = intervalMs - elapsed;
        if ((inWarmup || !next.batch) && waitTime > 0) {
          await this.clock.sleep(waitTime);
          continue;
        }

        const [entry] = this.throttleQueue.splice(nextIndex, 1);
        entry.signal?.removeEventListener("abort", entry.onAbort!);
        if (inWarmup) {
          this.warmupRequestsRemaining--;
          this.lastRequestStartTime = this.clock.now();
          if (entry.batch) {
            entry.batch.count++;
          }
          entry.resolve();
          continue;
        }

        if (entry.batch) {
          entry.batch.count++;
          entry.resolve();
          continue;
        }

        this.lastRequestStartTime = this.clock.now();
        entry.resolve();
      }
    } finally {
      this.throttlePumpRunning = false;
      if (this.throttleQueue.length > 0) {
        this.pumpThrottleQueue();
      }
    }
  }

  private findNextThrottleQueueIndex(): number {
    let bestIndex = -1;
    for (let i = 0; i < this.throttleQueue.length; i++) {
      const current = this.throttleQueue[i];
      if (bestIndex < 0) {
        bestIndex = i;
        continue;
      }

      const best = this.throttleQueue[bestIndex];
      if (
        current.priority > best.priority ||
        (current.priority === best.priority &&
          current.sequence < best.sequence)
      ) {
        bestIndex = i;
      }
    }
    return bestIndex;
  }
}

function abortError(signal?: AbortSignal): Error {
  return signal?.reason instanceof Error
    ? signal.reason
    : new Error("request aborted");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getEnvNonNegativeInt(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0
    ? Math.floor(parsed)
    : fallback;
}
