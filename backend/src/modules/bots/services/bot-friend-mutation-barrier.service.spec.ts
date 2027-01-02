/* eslint-disable max-lines-per-function */
import type { RedisService } from '../../../common/redis/redis.service';
import { DxnetBotAssignmentBusyException } from '../../job/dxnet-job.exceptions';
import { BotFriendMutationBarrierService } from './bot-friend-mutation-barrier.service';

const BOT = '336560109012350';

function createFakeRedis(): RedisService {
  const store = new Map<string, string>();
  return {
    key: (name: string) => `test:${name}`,
    compareAndDelete: jest.fn((key: string, expected: string) => {
      if (store.get(key) === expected) {
        store.delete(key);
        return Promise.resolve(true);
      }
      return Promise.resolve(false);
    }),
    evalScript: jest.fn((script: string, keys: string[], args: string[]) => {
      if (script.includes("return redis.call('EXISTS', KEYS[1])")) {
        return Promise.resolve(store.has(keys[0]) ? 1 : 0);
      }
      if (script.includes("tonumber(redis.call('GET', KEYS[1])) or 0")) {
        if (script.includes('DECR')) {
          const cur = Number(store.get(keys[0]) ?? 0);
          if (cur <= 1) {
            store.delete(keys[0]);
            return Promise.resolve(0);
          }
          store.set(keys[0], String(cur - 1));
          return Promise.resolve(cur - 1);
        }
        return Promise.resolve(Number(store.get(keys[0]) ?? 0));
      }
      if (script.includes('INCR')) {
        if (store.has(keys[0])) {
          return Promise.resolve(-1);
        }
        const next = Number(store.get(keys[1]) ?? 0) + 1;
        store.set(keys[1], String(next));
        return Promise.resolve(next);
      }
      if (script.includes("redis.call('SET', KEYS[1], ARGV[1]")) {
        const cur = store.get(keys[0]);
        if (!cur || cur === args[0]) {
          store.set(keys[0], args[0]);
          return Promise.resolve(1);
        }
        return Promise.resolve(0);
      }
      return Promise.resolve(0);
    }),
  } as unknown as RedisService;
}

describe('BotFriendMutationBarrierService', () => {
  it('allows concurrent normal mutations and releases in-flight count on completion or error', async () => {
    const barrier = new BotFriendMutationBarrierService(createFakeRedis());

    let releaseFirst!: () => void;
    const firstDone = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const p1 = barrier.runWithMutationSlot(BOT, 'background', async () => {
      await firstDone;
      return 'ok-1';
    });
    const p2 = barrier.runWithMutationSlot(BOT, 'interactive', () =>
      Promise.reject(new Error('boom')),
    );

    await expect(p2).rejects.toThrow('boom');
    await expect(barrier.getInFlightMutations(BOT)).resolves.toBe(1);

    releaseFirst();
    await expect(p1).resolves.toBe('ok-1');
    await expect(barrier.getInFlightMutations(BOT)).resolves.toBe(0);
  });

  it('rejects background mutations immediately while frozen, and lets interactive wait until unfreeze', async () => {
    const barrier = new BotFriendMutationBarrierService(createFakeRedis());

    const freeze = await barrier.acquireScanFreeze(BOT, 'job:1');
    expect(freeze).toEqual({
      acquired: true,
      drained: true,
      inFlightRemaining: 0,
    });
    await expect(barrier.isScanFrozen(BOT)).resolves.toBe(true);

    // Background fails fast immediately so NATS delays it.
    await expect(
      barrier.runWithMutationSlot(BOT, 'background', () =>
        Promise.resolve('nope'),
      ),
    ).rejects.toBeInstanceOf(DxnetBotAssignmentBusyException);

    // Interactive waits and succeeds once unfreeze happens.
    let interactiveRan = false;
    const interactivePromise = barrier.runWithMutationSlot(
      BOT,
      'interactive',
      () => {
        interactiveRan = true;
        return Promise.resolve('ok-after-unfreeze');
      },
      { interactiveWaitMs: 2_000, pollMs: 25 },
    );
    await new Promise((r) => setTimeout(r, 60));
    expect(interactiveRan).toBe(false);

    await expect(barrier.releaseScanFreeze(BOT, 'job:1')).resolves.toBe(true);
    await expect(interactivePromise).resolves.toBe('ok-after-unfreeze');
    expect(interactiveRan).toBe(true);
  });

  it('throws DxnetBotAssignmentBusyException when interactive wait times out during freeze', async () => {
    const barrier = new BotFriendMutationBarrierService(createFakeRedis());
    await barrier.acquireScanFreeze(BOT, 'job:stuck');

    await expect(
      barrier.runWithMutationSlot(
        BOT,
        'interactive',
        () => Promise.resolve('never'),
        { interactiveWaitMs: 60, pollMs: 20 },
      ),
    ).rejects.toBeInstanceOf(DxnetBotAssignmentBusyException);
  });

  it('drains in-flight mutations before acquireScanFreeze returns drained=true', async () => {
    const barrier = new BotFriendMutationBarrierService(createFakeRedis());

    let releaseMutation!: () => void;
    const mutationGate = new Promise<void>((r) => {
      releaseMutation = r;
    });
    const inFlightPromise = barrier.runWithMutationSlot(
      BOT,
      'background',
      async () => {
        await mutationGate;
        return 'done';
      },
    );
    await new Promise((r) => setTimeout(r, 20));
    await expect(barrier.getInFlightMutations(BOT)).resolves.toBe(1);

    let freezeFinished = false;
    const freezePromise = barrier
      .acquireScanFreeze(BOT, 'job:scan', { drainTimeoutMs: 2_000 })
      .then((res) => {
        freezeFinished = true;
        return res;
      });

    await new Promise((r) => setTimeout(r, 60));
    expect(freezeFinished).toBe(false);

    releaseMutation();
    await inFlightPromise;
    await expect(freezePromise).resolves.toEqual({
      acquired: true,
      drained: true,
      inFlightRemaining: 0,
    });
  });

  it('fails open cleanly on Redis errors', async () => {
    const brokenRedis = {
      key: (n: string) => n,
      evalScript: jest.fn(() => Promise.reject(new Error('redis_down'))),
      compareAndDelete: jest.fn(() => Promise.reject(new Error('redis_down'))),
    } as unknown as RedisService;
    const barrier = new BotFriendMutationBarrierService(brokenRedis);

    await expect(barrier.isScanFrozen(BOT)).resolves.toBe(false);
    await expect(barrier.acquireScanFreeze(BOT, 'job:1')).resolves.toEqual({
      acquired: true,
      drained: true,
      inFlightRemaining: 0,
    });
    await expect(
      barrier.runWithMutationSlot(BOT, 'background', () =>
        Promise.resolve('allowed'),
      ),
    ).resolves.toBe('allowed');
    await expect(barrier.releaseScanFreeze(BOT, 'job:1')).resolves.toBe(false);
  });

  it('enforces single holder ownership on acquire/release', async () => {
    const barrier = new BotFriendMutationBarrierService(createFakeRedis());
    await expect(barrier.acquireScanFreeze(BOT, 'holder-a')).resolves.toEqual({
      acquired: true,
      drained: true,
      inFlightRemaining: 0,
    });
    await expect(
      barrier.acquireScanFreeze(BOT, 'holder-b', {
        waitTimeoutMs: 40,
        pollMs: 20,
      }),
    ).resolves.toEqual({
      acquired: false,
      drained: false,
      inFlightRemaining: 0,
    });
    await expect(barrier.releaseScanFreeze(BOT, 'holder-b')).resolves.toBe(
      false,
    );
    await expect(barrier.releaseScanFreeze(BOT, 'holder-a')).resolves.toBe(
      true,
    );
  });
});
