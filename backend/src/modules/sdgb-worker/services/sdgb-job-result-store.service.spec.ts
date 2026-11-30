import { ConflictException, Logger } from '@nestjs/common';

import { SdgbJobEntity } from '../schemas/sdgb-job.schema';
import { SdgbJobService } from './sdgb-job.service';
import {
  SdgbJobResultExpiredError,
  SdgbJobResultStore,
} from './sdgb-job-result-store.service';
import { toSdgbAdminView, toSdgbJobView } from './sdgb-job.view';
import { SdgbJobDispatcher } from './sdgb-job.dispatcher';

jest.mock('bullmq', () => ({
  Queue: jest.fn().mockImplementation(() => ({ close: jest.fn() })),
  QueueEvents: jest.fn().mockImplementation(() => ({ close: jest.fn() })),
}));

const execution = {
  executionToken: 'token',
  executionWorkerId: 'worker',
  executionMembershipEpoch: 7,
  executionNetworkEpoch: 2,
};
const result = { hash: 'hash', music: [{ musicId: 1 }, { musicId: 2 }] };

function setup(
  overrides: Partial<SdgbJobEntity> = {},
  enabled: string | boolean | null = 'true',
) {
  const row = Object.assign(new SdgbJobEntity(), {
    id: 'job',
    jobType: 'get_rival_hash',
    status: 'processing',
    lane: 'probe',
    payload: {},
    result: null,
    ...execution,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  });
  const values = new Map<string, string>();
  const operations: string[] = [];
  const redis = {
    key: jest.fn((name: string) => `test-prefix:${name}`),
    setJson: jest.fn((key: string, value: unknown) => {
      operations.push('redis-set');
      values.set(key, JSON.stringify(value));
      return Promise.resolve();
    }),
    getJson: jest.fn((key: string) => {
      const raw = values.get(key);
      return Promise.resolve(
        raw === undefined ? null : (JSON.parse(raw) as Record<string, unknown>),
      );
    }),
    getDelJson: jest.fn((key: string) => {
      const raw = values.get(key);
      values.delete(key);
      return Promise.resolve(
        raw === undefined ? null : (JSON.parse(raw) as Record<string, unknown>),
      );
    }),
    del: jest.fn((key: string) => Promise.resolve(Number(values.delete(key)))),
  };
  const config = {
    get: (name: string, fallback?: unknown) =>
      name === 'SDGB_REDIS_RESULT_ENABLED' ? (enabled ?? fallback) : fallback,
  };
  const store = new SdgbJobResultStore(redis as never, config as never);
  const snapshot = () => ({
    ...row,
    toObject: () => ({ ...row }),
    lean: () => Promise.resolve({ ...row }),
  });
  const model = {
    findOne: jest.fn(snapshot),
    findOneAndUpdate: jest.fn(
      (_filter: unknown, update: { $set: Record<string, unknown> }) => {
        operations.push('mongo-update');
        Object.assign(row, update.$set);
        return Promise.resolve(snapshot());
      },
    ),
  };
  const registry = {
    isMembershipActive: jest.fn(() => {
      operations.push('fence');
      return Promise.resolve(true);
    }),
  };
  const service = new SdgbJobService(
    model as never,
    { recordJobTimelineEvent: jest.fn() } as never,
    registry as never,
    {} as never,
    config as never,
    store,
  );
  return { row, values, operations, redis, store, service, model, registry };
}

let warning: jest.SpyInstance;

beforeEach(() => {
  warning = jest
    .spyOn(Logger.prototype, 'warn')
    .mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('SDGB Redis result eligibility and summaries', () => {
  it.each([
    ['get_rival_hash', result, { hash: 'hash', musicCount: 2 }],
    ['get_user_map', { maps: [{ mapId: 1 }] }, { mapCount: 1 }],
    [
      'scan_qr',
      { ...result, cabinetUserId: 42, rivalName: 'Player' },
      { cabinetUserId: 42, hash: 'hash', musicCount: 2 },
    ],
  ] as const)(
    'offloads %s after the execution fence and before Mongo CAS',
    async (jobType, payload, summary) => {
      const { service, redis, model, values, operations, row } = setup({
        jobType,
      });
      await service.patchFromWorker('job', {
        ...execution,
        status: 'completed',
        result: payload,
      });
      expect(operations).toEqual(['fence', 'redis-set', 'mongo-update']);
      const key = `test-prefix:sdgb:job-result:job:${row.resultRef}`;
      expect(row.resultRef).toMatch(/^[a-f0-9-]{36}$/);
      expect(redis.setJson).toHaveBeenCalledWith(key, payload, {
        ttlSeconds: 300,
      });
      expect(JSON.parse(values.get(key)!)).toEqual(payload);
      expect(model.findOneAndUpdate).toHaveBeenCalledWith(
        { id: 'job', status: 'processing', ...execution },
        {
          $set: expect.objectContaining({
            status: 'completed',
            result: null,
            resultStorage: 'redis',
            resultRef: row.resultRef,
            resultSummary: summary,
          }) as unknown,
        },
        { new: true },
      );
      const adminView = toSdgbAdminView(row, Date.now());
      expect(adminView.resultSummary).toEqual(summary);
      expect(adminView.result).toBeNull();
      expect(redis.getJson).not.toHaveBeenCalled();
    },
  );

  it.each([null, false, 'false'])(
    'defaults to inline writes with flag %s',
    async (enabled) => {
      const { service, row, redis } = setup({}, enabled);
      await service.patchFromWorker('job', {
        ...execution,
        status: 'completed',
        result,
      });
      expect(row).toMatchObject({
        result,
        resultStorage: 'inline',
        resultRef: null,
        resultSummary: null,
      });
      expect(redis.setJson).not.toHaveBeenCalled();
    },
  );

  it('accepts a boolean enabled flag', async () => {
    const { store, row } = setup({}, true);
    await expect(
      store.offload(row, { status: 'completed', result }),
    ).resolves.toMatchObject({ resultStorage: 'redis' });
  });

  it.each([
    { status: 'processing', result },
    { status: 'failed', result },
    { status: 'completed' },
    { status: 'completed', result: null },
  ] as const)(
    'retains inline storage for an ineligible patch %j',
    async (body) => {
      const { service, row, redis } = setup();
      await service.patchFromWorker('job', { ...execution, ...body });
      expect(row.resultStorage).not.toBe('redis');
      expect(redis.setJson).not.toHaveBeenCalled();
    },
  );

  it.each(['add_rival', 'get_music_score'] as const)(
    'retains inline results for %s',
    async (jobType) => {
      const { store, row, redis } = setup({ jobType });
      await expect(
        store.offload(row, { status: 'completed', result }),
      ).resolves.toBeNull();
      expect(redis.setJson).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['get_rival_hash', { hash: 'empty' }, { hash: 'empty', musicCount: 0 }],
    ['get_user_map', {}, { mapCount: 0 }],
  ] as const)(
    'summarizes absent legacy arrays in %s',
    async (jobType, payload, summary) => {
      const { store, row } = setup({ jobType });
      await expect(
        store.offload(row, { status: 'completed', result: payload }),
      ).resolves.toMatchObject({ resultSummary: summary });
    },
  );
});

describe('SDGB Redis result write fencing and fallback', () => {
  it('rejects a stale execution token before writing even with active membership', async () => {
    const { service, redis, model } = setup({ executionToken: 'newer-token' });
    await expect(
      service.patchFromWorker('job', {
        ...execution,
        status: 'completed',
        result,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(redis.setJson).not.toHaveBeenCalled();
    expect(model.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('rejects stale execution membership before writing any result', async () => {
    const { service, registry, redis, model } = setup();
    registry.isMembershipActive.mockResolvedValue(false);
    await expect(
      service.patchFromWorker('job', {
        ...execution,
        status: 'completed',
        result,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(redis.setJson).not.toHaveBeenCalled();
    expect(model.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('validates the Mongo patch before writing any result', async () => {
    const { service, redis } = setup({ cleanupStatus: 'succeeded' });
    await expect(
      service.patchFromWorker('job', {
        ...execution,
        status: 'completed',
        result,
        cleanupStatus: 'pending',
      }),
    ).rejects.toThrow('cleanupStatus');
    expect(redis.setJson).not.toHaveBeenCalled();
  });

  it('gives concurrent completions independent references and cleans only the CAS loser', async () => {
    const { service, model, row, values, redis } = setup();
    const snapshot = { ...row };
    model.findOne.mockImplementation(() => ({
      ...snapshot,
      toObject: () => snapshot,
      lean: () => Promise.resolve(snapshot),
    }));
    model.findOneAndUpdate.mockResolvedValueOnce(null as never);
    await expect(
      service.patchFromWorker('job', {
        ...execution,
        status: 'completed',
        result: { ...result, hash: 'loser' },
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    await service.patchFromWorker('job', {
      ...execution,
      status: 'completed',
      result,
    });
    const keys = redis.setJson.mock.calls.map(([key]) => key);
    expect(keys[0]).not.toBe(keys[1]);
    expect(redis.del).toHaveBeenCalledWith(keys[0]);
    expect(values.has(keys[0])).toBe(false);
    expect(values.has(keys[1])).toBe(true);
    expect(row.resultRef).toBe(keys[1].split(':').at(-1));
  });

  it('preserves the conflict error if orphan cleanup also fails', async () => {
    const { service, redis, model } = setup();
    model.findOneAndUpdate.mockResolvedValue(null as never);
    redis.del.mockRejectedValue(new Error('offline'));
    await expect(
      service.patchFromWorker('job', {
        ...execution,
        status: 'completed',
        result,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining('orphan result cleanup failed'),
    );
  });

  it('falls back to inline Mongo results when Redis rejects SET', async () => {
    const { service, row, redis, values } = setup({
      resultRef: 'old',
      resultSummary: { old: true },
    });
    redis.setJson.mockRejectedValue(new Error('OOM'));
    await expect(
      service.patchFromWorker('job', {
        ...execution,
        status: 'completed',
        result,
      }),
    ).resolves.toMatchObject({
      status: 'completed',
      result,
      resultStorage: 'inline',
      resultRef: null,
      resultSummary: null,
    });
    expect(row.result).toEqual(result);
    expect(values.size).toBe(0);
    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining('storing inline'),
    );
  });
});

describe('SDGB Redis result consumption and lookup hydration', () => {
  it.each([false, true])(
    'uses atomic GETDEL for one-shot dispatcher calls and GET for idempotent calls (%s)',
    async (idempotent) => {
      const idempotencyKey = idempotent ? 'request-key' : null;
      const { service, row, redis, values } = setup(
        {
          status: 'completed',
          resultStorage: 'redis',
          resultRef: 'reference',
          idempotencyKey,
        },
        false,
      );
      const key = 'test-prefix:sdgb:job-result:job:reference';
      values.set(key, JSON.stringify(result));
      jest.spyOn(service, 'enqueue').mockResolvedValue(toSdgbJobView(row));
      const dispatcher = new SdgbJobDispatcher(service);
      const run = () =>
        dispatcher.getRivalHash(
          { cabinetUserId: 42 },
          idempotent ? { idempotencyKey: 'request-key' } : undefined,
        );
      await expect(run()).resolves.toEqual(result);
      if (idempotent) {
        await expect(run()).resolves.toEqual(result);
        expect(redis.getJson).toHaveBeenCalledTimes(2);
        expect(redis.getDelJson).not.toHaveBeenCalled();
        expect(values.has(key)).toBe(true);
      } else {
        expect(redis.getDelJson).toHaveBeenCalledWith(key);
        expect(redis.getJson).not.toHaveBeenCalled();
        expect(values.has(key)).toBe(false);
        await expect(run()).rejects.toBeInstanceOf(SdgbJobResultExpiredError);
      }
    },
  );

  it.each(['get', 'getEntity', 'getOwned'] as const)(
    'hydrates %s lookups using GET even while the write gate is disabled',
    async (method) => {
      const { service, values, redis } = setup(
        { status: 'completed', resultStorage: 'redis', resultRef: 'reference' },
        false,
      );
      const key = 'test-prefix:sdgb:job-result:job:reference';
      values.set(key, JSON.stringify(result));
      const lookup = () =>
        method === 'getOwned'
          ? service.getOwned('job', 'owner')
          : service[method]('job');
      await expect(lookup()).resolves.toMatchObject({ result });
      await expect(lookup()).resolves.toMatchObject({ result });
      expect(redis.getJson).toHaveBeenCalledTimes(2);
      expect(values.has(key)).toBe(true);
    },
  );

  it.each([null, 'reference'])(
    'raises a typed expiration error for missing Redis result %s',
    async (resultRef) => {
      const { service } = setup({
        status: 'completed',
        resultStorage: 'redis',
        resultRef,
      });
      await expect(service.waitForCompletion('job')).rejects.toMatchObject({
        name: 'SdgbJobResultExpiredError',
        code: 'SDGB_RESULT_EXPIRED',
        jobId: 'job',
        message: expect.stringContaining('job') as unknown,
      });
    },
  );
});

describe('SDGB Redis result completion waits', () => {
  it.each([null, 'request-key'])(
    'waitForCompletion hydrates with consumption based on the stored idempotency key (%s)',
    async (idempotencyKey) => {
      const { service, values, redis } = setup({
        status: 'completed',
        resultStorage: 'redis',
        resultRef: 'reference',
        idempotencyKey,
      });
      values.set(
        'test-prefix:sdgb:job-result:job:reference',
        JSON.stringify(result),
      );
      await expect(service.waitForCompletion('job')).resolves.toMatchObject({
        result,
      });
      expect(
        idempotencyKey ? redis.getJson : redis.getDelJson,
      ).toHaveBeenCalledTimes(1);
    },
  );

  it('preserves inline legacy results and null results', async () => {
    const { store, row, redis, service } = setup({
      status: 'completed',
      result,
    });
    await expect(
      store.consumeResult(row, { deleteAfterRead: true }),
    ).resolves.toEqual(result);
    await expect(service.waitForCompletion('job')).resolves.toMatchObject({
      result,
    });
    row.result = null;
    await expect(
      store.consumeResult(row, { deleteAfterRead: false }),
    ).resolves.toBeNull();
    expect(redis.getJson).not.toHaveBeenCalled();
    expect(redis.getDelJson).not.toHaveBeenCalled();
  });

  it('polls only stored metadata and hydrates once at completion', async () => {
    const { service, row, redis, model, values } = setup({
      status: 'completed',
      resultStorage: 'redis',
      resultRef: 'reference',
    });
    values.set(
      'test-prefix:sdgb:job-result:job:reference',
      JSON.stringify(result),
    );
    const pending = { ...row, status: 'processing' };
    model.findOne.mockImplementationOnce(() => {
      expect(redis.getDelJson).not.toHaveBeenCalled();
      return {
        ...row,
        toObject: () => pending as SdgbJobEntity,
        lean: () => Promise.resolve(row),
      };
    });
    await expect(
      service.waitForTerminal('job', { pollIntervalMs: 0 }),
    ).resolves.toMatchObject({ result });
    expect(model.findOne).toHaveBeenCalledTimes(2);
    expect(redis.getDelJson).toHaveBeenCalledTimes(1);
  });

  it('allows an explicit non-consuming completion read', async () => {
    const { service, redis, values } = setup({
      status: 'completed',
      resultStorage: 'redis',
      resultRef: 'reference',
    });
    values.set(
      'test-prefix:sdgb:job-result:job:reference',
      JSON.stringify(result),
    );
    await service.waitForCompletion('job', { deleteAfterRead: false });
    expect(redis.getJson).toHaveBeenCalledTimes(1);
    expect(redis.getDelJson).not.toHaveBeenCalled();
  });

  it('preserves failure and timeout semantics', async () => {
    const { service, redis } = setup({
      status: 'failed',
      error: 'worker failed',
      resultStorage: 'redis',
      resultRef: 'reference',
    });
    await expect(service.waitForTerminal('job')).resolves.toMatchObject({
      status: 'failed',
    });
    await expect(service.waitForCompletion('job')).rejects.toThrow(
      'worker failed',
    );
    await expect(
      service.waitForTerminal('job', { timeoutMs: 0 }),
    ).rejects.toThrow('timed out');
    expect(redis.getDelJson).not.toHaveBeenCalled();
  });
});
