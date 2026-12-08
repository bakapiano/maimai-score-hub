import { UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';

import {
  InternalMetricsController,
  MetricsScrapeGuard,
} from './internal-metrics.controller';
import { MetricsService } from '../../modules/observability/services/metrics.service';

function makeContext(
  headers: Record<string, string | undefined>,
): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ headers }),
    }),
  } as unknown as ExecutionContext;
}

function makeConfig(values: Record<string, string | undefined>): ConfigService {
  return {
    get: jest.fn((key: string) => values[key]),
  } as unknown as ConfigService;
}

describe('MetricsScrapeGuard & InternalMetricsController', () => {
  it('accepts Bearer METRICS_SCRAPE_TOKEN and X-API-Secret and rejects unauthorized calls', () => {
    const guard = new MetricsScrapeGuard(
      makeConfig({
        METRICS_SCRAPE_TOKEN: 'scrape-token-123',
        API_SHARED_SECRET: 'shared-secret-456',
      }),
    );

    expect(
      guard.canActivate(
        makeContext({ authorization: 'Bearer scrape-token-123' }),
      ),
    ).toBe(true);
    expect(
      guard.canActivate(makeContext({ 'x-api-secret': 'shared-secret-456' })),
    ).toBe(true);
    expect(() =>
      guard.canActivate(makeContext({ authorization: 'Bearer wrong' })),
    ).toThrow(UnauthorizedException);
    expect(() => guard.canActivate(makeContext({}))).toThrow(
      UnauthorizedException,
    );
  });

  it('serves Prometheus metrics text', async () => {
    const metrics = new MetricsService();
    const controller = new InternalMetricsController(metrics);
    const body = await controller.getMetrics();

    expect(body).toContain('msh_dau_users');
  });
});
