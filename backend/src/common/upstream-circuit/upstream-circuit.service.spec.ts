import { HttpStatus } from '@nestjs/common';

import { classifyDxnetJobErrorCode } from '../../modules/job/services/job.service';
import type { RedisService } from '../redis/redis.service';
import { UpstreamMaintenanceException } from './upstream-circuit.exception';
import { UpstreamCircuitService } from './upstream-circuit.service';
import { scaleLimit } from './upstream-circuit.state-machine';

function createInMemoryRedis(): RedisService {
  const store = new Map<string, string>();
  return {
    key: (name: string) => `test:${name}`,
    getJson: jest.fn(<T>(key: string): Promise<T | null> => {
      const raw = store.get(key);
      return Promise.resolve(raw ? (JSON.parse(raw) as T) : null);
    }),
    setJson: jest.fn((key: string, value: unknown): Promise<void> => {
      store.set(key, JSON.stringify(value));
      return Promise.resolve();
    }),
    setNx: jest.fn((key: string, value: string): Promise<boolean> => {
      if (store.has(key)) {
        return Promise.resolve(false);
      }
      store.set(key, value);
      return Promise.resolve(true);
    }),
    compareAndSetJson: jest.fn(
      (key: string, expected: unknown, value: unknown): Promise<boolean> => {
        if (store.get(key) !== JSON.stringify(expected)) {
          return Promise.resolve(false);
        }
        store.set(key, JSON.stringify(value));
        return Promise.resolve(true);
      },
    ),
    del: jest.fn(
      (key: string): Promise<number> =>
        Promise.resolve(store.delete(key) ? 1 : 0),
    ),
  } as unknown as RedisService;
}

describe('UpstreamCircuitService', () => {
  const daytime = new Date('2027-01-02T04:00:00.000Z'); // 12:00 CST

  it('opens DXNet on maintenance, blocks interactive with HTTP 503, and recovers after 2 distinct probes', async () => {
    const redis = createInMemoryRedis();
    const metrics = {
      setUpstreamCircuitState: jest.fn(),
      incUpstreamCircuitTransition: jest.fn(),
    };
    const service = new UpstreamCircuitService(
      redis,
      undefined,
      metrics as never,
    );

    const openPolicy = await service.recordDxnetMaintenance(
      'bot:336560109012350',
      'dxnet_http_503_maintenance',
      daytime,
    );
    expect(openPolicy.state).toBe('open');
    expect(openPolicy.allowInteractive).toBe(false);
    expect(metrics.incUpstreamCircuitTransition).toHaveBeenCalledWith(
      'dxnet',
      'closed',
      'open',
      'dxnet_http_503_maintenance',
    );

    await expect(
      service.assertInteractiveAllowed('dxnet', daytime),
    ).rejects.toThrow(UpstreamMaintenanceException);

    try {
      await service.assertInteractiveAllowed('dxnet', daytime);
    } catch (err) {
      expect(err).toBeInstanceOf(UpstreamMaintenanceException);
      const ex = err as UpstreamMaintenanceException;
      expect(ex.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      expect(ex.getResponse()).toMatchObject({
        code: 'UPSTREAM_MAINTENANCE',
        channel: 'dxnet',
        state: 'open',
      });
    }

    // SDGB stays completely unaffected!
    await expect(
      service.assertInteractiveAllowed('sdgb', daytime),
    ).resolves.toMatchObject({ state: 'closed', allowInteractive: true });

    // Probe 1 -> half_open (still blocks interactive)
    const t1 = new Date(daytime.getTime() + 60_000);
    const halfOpen = await service.recordDxnetHealth({
      state: 'ok',
      source: 'bot:336560109012350',
      now: t1,
    });
    expect(halfOpen.state).toBe('half_open');
    expect(halfOpen.allowInteractive).toBe(false);

    // Probe 2 (15s later) -> recovering (interactive immediately allowed, heavy delayed)
    const t2 = new Date(t1.getTime() + 15_000);
    const recovering = await service.recordDxnetHealth({
      state: 'ok',
      source: 'bot:336560109012350',
      now: t2,
    });
    expect(recovering.state).toBe('recovering');
    expect(recovering.allowInteractive).toBe(true);
    expect(recovering.backgroundScale).toBe(0.25);
    expect(recovering.heavyScale).toBe(0);

    // After 5m -> closed
    const t3 = new Date(t2.getTime() + 5 * 60_000);
    const closed = await service.getTrafficPolicy('dxnet', t3);
    expect(closed.state).toBe('closed');
    expect(closed.heavyScale).toBe(1);
  });

  it('fails open cleanly when Redis read throws', async () => {
    const brokenRedis = {
      key: (k: string) => k,
      getJson: jest.fn().mockRejectedValue(new Error('redis_down')),
    } as unknown as RedisService;
    const service = new UpstreamCircuitService(brokenRedis);

    const policy = await service.getTrafficPolicy('dxnet', daytime);
    expect(policy.state).toBe('closed');
    expect(policy.allowInteractive).toBe(true);
  });

  it('scales limits conservatively during ramp-up', () => {
    expect(scaleLimit(8, 0)).toBe(0);
    expect(scaleLimit(8, 0.25)).toBe(2);
    expect(scaleLimit(8, 0.5)).toBe(4);
    expect(scaleLimit(1, 0.25)).toBe(1);
    expect(scaleLimit(8, 1)).toBe(8);
  });

  it('classifies HTTP 503 and maintenance HTML errors as upstream_maintenance', () => {
    expect(
      classifyDxnetJobErrorCode(
        {
          jobType: 'update_score',
          stage: 'update_score',
          errorCode: null,
          error: '请求失败 (HTTP 503): <!DOCTYPE html> 系统正在维护中',
        },
        'dxnet_job_failed',
      ),
    ).toBe('upstream_maintenance');

    expect(
      classifyDxnetJobErrorCode(
        {
          jobType: 'update_score',
          stage: 'update_score',
          errorCode: 'upstream_maintenance',
          error: 'anything',
        },
        'dxnet_job_failed',
      ),
    ).toBe('upstream_maintenance');
  });
});
