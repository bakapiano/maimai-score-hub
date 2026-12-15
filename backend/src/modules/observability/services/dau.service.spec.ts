import type { ConfigService } from '@nestjs/config';

import { botStatuses, dailyProductMetrics } from '../../../common/pg/schema';
import {
  DauService,
  formatShanghaiDate,
  shiftShanghaiDate,
} from './dau.service';
import { MetricsService } from './metrics.service';

const flushPromises = () =>
  new Promise<void>((resolve) => setImmediate(resolve));

function createRedisMock() {
  const sets = new Map<string, Set<string>>();
  const hashes = new Map<string, Record<string, number>>();
  return {
    key: jest.fn((name: string) => `maimai:${name}`),
    sAddWithExpiry: jest.fn((key: string, member: string) => {
      let s = sets.get(key);
      if (!s) {
        s = new Set<string>();
        sets.set(key, s);
      }
      const had = s.has(member);
      s.add(member);
      return Promise.resolve(had ? 0 : 1);
    }),
    sCard: jest.fn((key: string) => Promise.resolve(sets.get(key)?.size ?? 0)),
    sMembers: jest.fn((key: string) =>
      Promise.resolve([...(sets.get(key) ?? [])]),
    ),
    sUnionCard: jest.fn((keys: string[]) => {
      const union = new Set<string>();
      for (const k of keys) {
        for (const member of sets.get(k) ?? []) {
          union.add(member);
        }
      }
      return Promise.resolve(union.size);
    }),
    hIncrByWithExpiry: jest.fn((key: string, field: string, inc: number) => {
      const h = hashes.get(key) ?? {};
      h[field] = (h[field] ?? 0) + inc;
      hashes.set(key, h);
      return Promise.resolve(h[field]);
    }),
    hGetAll: jest.fn((key: string) => {
      const h = hashes.get(key) ?? {};
      return Promise.resolve(
        Object.fromEntries(Object.entries(h).map(([k, v]) => [k, String(v)])),
      );
    }),
  };
}

function createDauHarness() {
  const savedDocs = new Map<string, Record<string, unknown>>();
  const redis = createRedisMock();
  const leases = {
    run: jest.fn(
      async (
        _opts: unknown,
        fn: (ctx: { signal: AbortSignal }) => Promise<void>,
      ) => {
        await fn({ signal: new AbortController().signal });
        return { acquired: true };
      },
    ),
  };
  const pg = {
    query: jest.fn().mockResolvedValue([
      {
        total: 100,
        cabinet_bound: 42,
        auto_update_enabled: 18,
        prober_configured: 27,
      },
    ]),
    db: {
      select: jest.fn(() => ({
        from: jest.fn((table: unknown) => {
          if (table === botStatuses) {
            return Promise.resolve([
              {
                friendCode: '848172199864100',
                workerId: 'dxnet-worker-1',
                available: true,
                friendCount: 15,
                lastReportedAt: new Date(),
              },
            ]);
          }
          if (table === dailyProductMetrics) {
            return {
              where: jest.fn(() => ({
                limit: jest.fn(() => {
                  const yesterday = savedDocs.get('2026-12-07');
                  return Promise.resolve(yesterday ? [yesterday] : []);
                }),
              })),
            };
          }
          return Promise.resolve([]);
        }),
      })),
      insert: jest.fn(() => ({
        values: jest.fn((row: Record<string, unknown>) => ({
          onConflictDoUpdate: jest.fn(() => {
            savedDocs.set(String(row.date), row);
            return Promise.resolve(undefined);
          }),
        })),
      })),
    },
  };
  const config = {
    get: jest.fn((key: string) => (key === 'NODE_ENV' ? 'test' : undefined)),
  } as unknown as ConfigService;
  const metrics = new MetricsService();
  const service = new DauService(
    redis as never,
    leases as never,
    metrics,
    pg as never,
    config,
  );
  return { service, metrics, savedDocs, leases };
}

describe('DauService', () => {
  it('tracks DAU/WAU/MAU, page UV, feature UV and exports them to MetricsService', async () => {
    const { service, metrics } = createDauHarness();
    const day1 = new Date('2026-12-08T10:00:00+08:00');
    const dayPrev = new Date('2026-12-05T10:00:00+08:00');

    service.recordActiveUser('site', '10001', day1);
    service.recordActiveUser('site', '10001', day1);
    service.recordActiveUser('site', '10002', day1);
    service.recordActiveUser('site', '10003', dayPrev);
    service.recordActiveUser('sync', '10001', day1);
    service.recordActiveUser('score', '10001', day1);
    service.recordActiveUser('score', '10002', dayPrev);

    service.recordPageView('/scores', '10001', 'pwa', day1);
    service.recordPageView('/scores', '10001', 'pwa', day1);
    service.recordPageView('/scores', 'anon:sess-1', 'browser', day1);
    service.recordFeatureEvent(
      'score_sync_start',
      '10001',
      'frontend',
      'pwa',
      day1,
    );

    await flushPromises();
    await service.refreshGauges(day1);

    const text = await metrics.getMetricsText();
    expect(text).toContain('msh_dau_users{type="site"} 2');
    expect(text).toContain('msh_wau_users{type="site"} 3');
    expect(text).toContain('msh_mau_users{type="site"} 3');
    expect(text).toContain('msh_dau_users{type="sync"} 1');
    expect(text).toContain('msh_dau_users{type="score"} 1');
    expect(text).toContain('msh_wau_users{type="score"} 2');
    expect(text).toContain('msh_mau_users{type="score"} 2');
    expect(text).toContain('msh_dxnet_bot_online{');
    expect(text).toContain('msh_dxnet_bot_cookie_valid{');
    expect(text).toContain('msh_page_dau_users{route="/scores"} 2');
    expect(text).toContain(
      'msh_feature_dau_users{feature="score_sync_start"} 1',
    );
    expect(text).toContain('msh_users_total 100');
    expect(text).toContain('msh_users_cabinet_bound_total 42');
    expect(text).toContain('msh_users_auto_update_enabled_total 18');
    expect(text).toContain('msh_users_prober_configured_total 27');
  });

  it('persists today (live) and finalizes yesterday under distributed lease', async () => {
    const { service, savedDocs, leases } = createDauHarness();
    const now = new Date('2026-12-08T01:05:00+08:00');
    const yesterday = new Date('2026-12-07T18:00:00+08:00');

    service.recordActiveUser('site', '10001', now);
    service.recordActiveUser('score', '10001', now);
    service.recordActiveUser('site', '20002', yesterday);
    service.recordActiveUser('score', '20002', yesterday);
    service.recordPageView('/sync', '10001', 'browser', now);
    await flushPromises();

    await service.persistDailyMetricsWithLease(now);

    expect(leases.run).toHaveBeenCalledTimes(1);
    const todayDoc = savedDocs.get('2026-12-08');
    const yesterdayDoc = savedDocs.get('2026-12-07');
    expect(todayDoc).toBeDefined();
    expect(todayDoc?.finalized).toBe(false);
    expect(todayDoc?.dauSite).toBe(1);
    expect(todayDoc?.dauScore).toBe(1);
    expect(todayDoc?.wauSite).toBe(2);
    expect(todayDoc?.wauScore).toBe(2);
    expect(todayDoc?.mauScore).toBe(2);
    expect(todayDoc?.pageViews).toEqual({ '/sync': 1 });

    expect(yesterdayDoc).toBeDefined();
    expect(yesterdayDoc?.finalized).toBe(true);
    expect(yesterdayDoc?.dauSite).toBe(1);
    expect(yesterdayDoc?.dauScore).toBe(1);
    expect(yesterdayDoc?.source).toBe('live');
  });

  it('formats and shifts Asia/Shanghai dates deterministically', () => {
    expect(formatShanghaiDate(new Date('2026-12-08T16:30:00.000Z'))).toBe(
      '2026-12-09',
    );
    expect(shiftShanghaiDate('2026-12-01', -1)).toBe('2026-11-30');
  });
});
