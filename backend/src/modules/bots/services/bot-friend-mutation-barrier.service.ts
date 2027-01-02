import { Injectable, Logger } from '@nestjs/common';

import { RedisService } from '../../../common/redis/redis.service';
import { DxnetBotAssignmentBusyException } from '../../job/dxnet-job.exceptions';

export const DEFAULT_FRIEND_SCAN_FREEZE_TTL_MS = 15_000;
export const DEFAULT_FRIEND_SCAN_FREEZE_WAIT_MS = 10_000;
export const DEFAULT_FRIEND_SCAN_DRAIN_TIMEOUT_MS = 3_000;
export const DEFAULT_INTERACTIVE_FREEZE_WAIT_MS = 8_000;
const IN_FLIGHT_SAFETY_TTL_SECONDS = 30;
const DEFAULT_POLL_MS = 150;

const LUA_TRY_ACQUIRE_MUTATION_SLOT = `
if redis.call('EXISTS', KEYS[1]) == 1 then
  return -1
end
local n = redis.call('INCR', KEYS[2])
redis.call('EXPIRE', KEYS[2], tonumber(ARGV[1]))
return n
`.trim();

const LUA_RELEASE_MUTATION_SLOT = `
local cur = tonumber(redis.call('GET', KEYS[1])) or 0
if cur <= 1 then
  redis.call('DEL', KEYS[1])
  return 0
end
return redis.call('DECR', KEYS[1])
`.trim();

const LUA_ACQUIRE_FREEZE = `
local cur = redis.call('GET', KEYS[1])
if not cur or cur == ARGV[1] then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', tonumber(ARGV[2]))
  return 1
end
return 0
`.trim();

export interface AcquireFriendScanFreezeOptions {
  ttlMs?: number;
  waitTimeoutMs?: number;
  drainTimeoutMs?: number;
  pollMs?: number;
}

export interface AcquireFriendScanFreezeResult {
  acquired: boolean;
  drained: boolean;
  inFlightRemaining: number;
}

export interface RunWithMutationSlotOptions {
  interactiveWaitMs?: number;
  pollMs?: number;
}

/**
 * Per-Bot linearizable Freeze + Drain barrier preventing concurrent DXNet
 * friend mutations (`addRival` / `removeFriend`) from shifting Wahlap's live
 * OFFSET pagination during `get_full_friend_list` scans.
 *
 * - Normal mutations (`lane='background'` or `'interactive'`) run concurrently
 *   with zero mutual exclusion via a single atomic Lua check-and-increment.
 * - While frozen (`bot:friend-freeze:<botFc>`, hard TTL 15s):
 *   - `background` mutations fail fast with `DxnetBotAssignmentBusyException`
 *     so NATS delays and retries them after the 4-6s scan finishes.
 *   - `interactive` mutations perform a bounded short poll wait (default 8s)
 *     so user actions succeed seamlessly once the scan unfreezes.
 *   - `claimEvictions` yields empty immediately.
 * - Acquiring the freeze waits up to `drainTimeoutMs` (default 3s) for any
 *   already-in-flight `addRival` calls to complete before pagination starts.
 */
@Injectable()
export class BotFriendMutationBarrierService {
  private readonly logger = new Logger(BotFriendMutationBarrierService.name);

  constructor(private readonly redis: RedisService) {}

  private freezeKey(botFriendCode: string): string {
    return this.redis.key(`bot:friend-freeze:${botFriendCode}`);
  }

  private inFlightKey(botFriendCode: string): string {
    return this.redis.key(`bot:friend-inflight:${botFriendCode}`);
  }

  async isScanFrozen(botFriendCode: string): Promise<boolean> {
    try {
      const val = await this.redis.evalScript<number>(
        "return redis.call('EXISTS', KEYS[1])",
        [this.freezeKey(botFriendCode)],
        [],
      );
      return Number(val) === 1;
    } catch (error) {
      this.logger.debug(
        `Friend scan freeze check failed bot=${botFriendCode}, failing open: ${errorMessage(error)}`,
      );
      return false;
    }
  }

  async getInFlightMutations(botFriendCode: string): Promise<number> {
    try {
      const val = await this.redis.evalScript<number>(
        "return tonumber(redis.call('GET', KEYS[1])) or 0",
        [this.inFlightKey(botFriendCode)],
        [],
      );
      return Math.max(0, Number(val) || 0);
    } catch {
      return 0;
    }
  }

  async acquireScanFreeze(
    botFriendCode: string,
    holderId: string,
    options: AcquireFriendScanFreezeOptions = {},
  ): Promise<AcquireFriendScanFreezeResult> {
    const ttlMs = clampPositiveInt(
      options.ttlMs,
      DEFAULT_FRIEND_SCAN_FREEZE_TTL_MS,
      1_000,
      30_000,
    );
    const waitTimeoutMs = clampPositiveInt(
      options.waitTimeoutMs,
      DEFAULT_FRIEND_SCAN_FREEZE_WAIT_MS,
      0,
      30_000,
    );
    const drainTimeoutMs = clampPositiveInt(
      options.drainTimeoutMs,
      DEFAULT_FRIEND_SCAN_DRAIN_TIMEOUT_MS,
      0,
      10_000,
    );
    const pollMs = clampPositiveInt(options.pollMs, DEFAULT_POLL_MS, 20, 1_000);

    const freezeKey = this.freezeKey(botFriendCode);
    const waitDeadline = Date.now() + waitTimeoutMs;
    let acquired = false;

    try {
      while (true) {
        const res = await this.redis.evalScript<number>(
          LUA_ACQUIRE_FREEZE,
          [freezeKey],
          [holderId, String(ttlMs)],
        );
        if (Number(res) === 1) {
          acquired = true;
          break;
        }
        if (Date.now() >= waitDeadline) {
          break;
        }
        await sleep(Math.min(pollMs, Math.max(10, waitDeadline - Date.now())));
      }
    } catch (error) {
      this.logger.warn(
        `Friend scan freeze acquire Redis error bot=${botFriendCode}, failing open: ${errorMessage(error)}`,
      );
      return { acquired: true, drained: true, inFlightRemaining: 0 };
    }

    if (!acquired) {
      return {
        acquired: false,
        drained: false,
        inFlightRemaining: await this.getInFlightMutations(botFriendCode),
      };
    }

    const drainDeadline = Date.now() + drainTimeoutMs;
    let inFlight = await this.getInFlightMutations(botFriendCode);
    while (inFlight > 0 && Date.now() < drainDeadline) {
      await sleep(Math.min(100, Math.max(10, drainDeadline - Date.now())));
      inFlight = await this.getInFlightMutations(botFriendCode);
    }

    return {
      acquired: true,
      drained: inFlight === 0,
      inFlightRemaining: inFlight,
    };
  }

  async releaseScanFreeze(
    botFriendCode: string,
    holderId: string,
  ): Promise<boolean> {
    try {
      return await this.redis.compareAndDelete(
        this.freezeKey(botFriendCode),
        holderId,
      );
    } catch (error) {
      this.logger.warn(
        `Friend scan freeze release Redis error bot=${botFriendCode}: ${errorMessage(error)}`,
      );
      return false;
    }
  }

  async runWithMutationSlot<T>(
    botFriendCode: string,
    lane: 'interactive' | 'background',
    fn: () => Promise<T>,
    options: RunWithMutationSlotOptions = {},
  ): Promise<T> {
    const acquiredSlot = await this.acquireMutationSlotOrThrow(
      botFriendCode,
      lane,
      options,
    );
    try {
      return await fn();
    } finally {
      if (acquiredSlot) {
        await this.releaseMutationSlot(botFriendCode);
      }
    }
  }

  private async acquireMutationSlotOrThrow(
    botFriendCode: string,
    lane: 'interactive' | 'background',
    options: RunWithMutationSlotOptions,
  ): Promise<boolean> {
    const freezeKey = this.freezeKey(botFriendCode);
    const inFlightKey = this.inFlightKey(botFriendCode);
    const pollMs = clampPositiveInt(options.pollMs, 250, 20, 1_000);
    const waitMs =
      lane === 'interactive'
        ? clampPositiveInt(
            options.interactiveWaitMs,
            DEFAULT_INTERACTIVE_FREEZE_WAIT_MS,
            0,
            20_000,
          )
        : 0;
    const deadline = Date.now() + waitMs;

    while (true) {
      try {
        const res = await this.redis.evalScript<number>(
          LUA_TRY_ACQUIRE_MUTATION_SLOT,
          [freezeKey, inFlightKey],
          [String(IN_FLIGHT_SAFETY_TTL_SECONDS)],
        );
        if (Number(res) >= 0) {
          return true;
        }
      } catch (error) {
        this.logger.debug(
          `Friend mutation slot Redis error bot=${botFriendCode}, failing open: ${errorMessage(error)}`,
        );
        return false;
      }

      if (lane !== 'interactive' || Date.now() >= deadline) {
        throw new DxnetBotAssignmentBusyException(
          `Bot ${botFriendCode} friend list scan freeze is active; deferring ${lane} friend mutation`,
        );
      }
      await sleep(Math.min(pollMs, Math.max(10, deadline - Date.now())));
    }
  }

  private async releaseMutationSlot(botFriendCode: string): Promise<void> {
    try {
      await this.redis.evalScript<number>(
        LUA_RELEASE_MUTATION_SLOT,
        [this.inFlightKey(botFriendCode)],
        [],
      );
    } catch (error) {
      this.logger.debug(
        `Friend mutation slot release Redis error bot=${botFriendCode}: ${errorMessage(error)}`,
      );
    }
  }
}

function clampPositiveInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
