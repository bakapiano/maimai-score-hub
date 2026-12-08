import type { ConfigService } from '@nestjs/config';

import { MetricsService } from './metrics.service';
import { ObservabilityIngestService } from './observability-ingest.service';

function createIngestHarness() {
  const clickhouse = { insert: jest.fn() };
  const config = { get: jest.fn(() => undefined) } as unknown as ConfigService;
  const metrics = new MetricsService();
  const vlg = { push: jest.fn() };
  const dau = {
    recordActiveUser: jest.fn(),
    recordPageView: jest.fn(),
    recordFeatureEvent: jest.fn(),
  };

  const service = new ObservabilityIngestService(
    clickhouse as never,
    config,
    metrics,
    vlg as never,
    dau as never,
  );
  return { service, clickhouse, metrics, vlg, dau };
}

describe('ObservabilityIngestService (dual-write ClickHouse + VLG)', () => {
  it('dual-writes RUM timings, ignores AbortError as JS error, separates networkError, and ships JS errors to VictoriaLogs', async () => {
    const { service, clickhouse, metrics, vlg, dau } = createIngestHarness();

    const res = service.recordFrontendRum(
      [
        {
          routeTemplate: '/scores',
          ttfbMs: 110,
          fcpMs: 420,
          lcpMs: 1200,
          inpMs: 65,
          apiWaitMs: 180,
          jsError: true,
          errorName: 'TypeError',
          errorMessage: 'Cannot read x of undefined',
          errorStack: 'TypeError: Cannot read x\n at ScoreList.tsx:42',
          appVersion: '2026.12.08',
          traceId: 'trace-abc',
        },
        {
          routeTemplate: '/scores',
          jsError: true,
          errorName: 'AbortError',
          errorMessage: 'The user aborted a request.',
        },
        {
          routeTemplate: '/sync',
          networkError: true,
          errorName: 'FailedToFetch',
        },
      ],
      '848172199864100',
    );

    expect(res).toEqual({ accepted: 3 });
    expect(clickhouse.insert).toHaveBeenCalledWith(
      'frontend_rum',
      expect.arrayContaining([
        expect.objectContaining({
          friendCode: '848172199864100',
          routeTemplate: '/scores',
        }),
      ]),
    );
    expect(vlg.push).toHaveBeenCalledTimes(1);
    expect(vlg.push).toHaveBeenCalledWith(
      expect.objectContaining({
        stream: 'frontend_js_error',
        service: 'frontend',
        level: 'error',
        errorName: 'TypeError',
        errorMessage: 'Cannot read x of undefined',
        traceId: 'trace-abc',
        friendCode: '848172199864100',
      }),
    );
    expect(dau.recordActiveUser).toHaveBeenCalledWith(
      'site',
      '848172199864100',
    );

    const text = await metrics.getMetricsText();
    expect(text).toContain(
      'msh_rum_js_errors_total{route="/scores",error_name="TypeError",app_version="2026.12.08"} 1',
    );
    expect(text).not.toContain('error_name="AbortError"');
    expect(text).toContain(
      'msh_rum_network_errors_total{route="/sync",error_name="FailedToFetch"} 1',
    );
  });
});

describe('ObservabilityIngestService (analytics & external APIs)', () => {
  it('dual-writes analytics events to ClickHouse, DauService, and prefers authedFriendCode', () => {
    const { service, clickhouse, dau } = createIngestHarness();

    service.recordAnalyticsEvents(
      [
        {
          eventName: 'page_view',
          routeTemplate: '/scores',
          displayMode: 'pwa',
          sessionId: 'sess-1',
        },
        {
          eventName: 'score_sync_start',
          routeTemplate: '/sync',
          source: 'frontend',
          displayMode: 'browser',
          sessionId: 'sess-2',
        },
      ],
      '123456789012345',
    );

    expect(clickhouse.insert).toHaveBeenCalledWith(
      'analytics_events',
      expect.arrayContaining([
        expect.objectContaining({
          eventName: 'page_view',
          friendCode: '123456789012345',
        }),
      ]),
    );
    expect(dau.recordPageView).toHaveBeenCalledWith(
      '/scores',
      '123456789012345',
      'pwa',
    );
    expect(dau.recordFeatureEvent).toHaveBeenCalledWith(
      'score_sync_start',
      '123456789012345',
      'frontend',
      'browser',
    );
    expect(dau.recordActiveUser).toHaveBeenCalledWith(
      'site',
      '123456789012345',
    );
  });

  it('records external API metrics and only ships abnormal external API calls to VictoriaLogs', async () => {
    const { service, metrics, vlg } = createIngestHarness();

    service.recordExternalApiCalls({
      workerKind: 'dxnet',
      calls: [
        {
          target: 'dxnet',
          apiGroup: 'vs',
          method: 'GET',
          urlGroup: 'friend_vs',
          statusCode: 200,
          durationMs: 250,
          botFriendCode: '848172199864100',
        },
        {
          target: 'dxnet',
          apiGroup: 'vs',
          method: 'GET',
          urlGroup: 'friend_vs',
          statusCode: 567,
          durationMs: 120,
          botFriendCode: '848172199864100',
          errorClass: 'http_567',
        },
      ],
    });

    expect(vlg.push).toHaveBeenCalledTimes(1);
    expect(vlg.push).toHaveBeenCalledWith(
      expect.objectContaining({
        stream: 'external_api_calls',
        level: 'error',
        errorCode: '567',
      }),
    );
    const text = await metrics.getMetricsText();
    expect(text).toContain(
      'msh_external_api_requests_total{target="dxnet",url_group="friend_vs",status_code="200",bot="848172199864100"} 1',
    );
    expect(text).toContain(
      'msh_external_api_requests_total{target="dxnet",url_group="friend_vs",status_code="567",bot="848172199864100"} 1',
    );
  });
});
