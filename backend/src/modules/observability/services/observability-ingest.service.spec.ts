import type { ConfigService } from '@nestjs/config';

import { MetricsService } from './metrics.service';
import { ObservabilityIngestService } from './observability-ingest.service';

function createIngestHarness() {
  const config = { get: jest.fn(() => undefined) } as unknown as ConfigService;
  const metrics = new MetricsService();
  const vlg = { push: jest.fn() };
  const dau = {
    recordActiveUser: jest.fn(),
    recordPageView: jest.fn(),
    recordFeatureEvent: jest.fn(),
  };

  const service = new ObservabilityIngestService(
    config,
    metrics,
    vlg as never,
    dau as never,
  );
  return { service, metrics, vlg, dau };
}

describe('ObservabilityIngestService (RUM -> Metrics + VictoriaLogs)', () => {
  it('records RUM timings, ignores AbortError as JS error, separates networkError, and ships JS errors to VictoriaLogs', async () => {
    const { service, metrics, vlg, dau } = createIngestHarness();

    const ua =
      'Mozilla/5.0 (Linux; Android 16; CMS-AL20 Build/HUAWEICMS-AL20; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/114.0.5735.196 Mobile Safari/537.36 MaiScoreHubAndroid/0.3.3';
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
          errorMessage: 'Failed to fetch',
          attrs: {
            source: 'music_cdn_fallback',
            reason: 'network_error',
            cdnHost: 'cdn.maiscorehub.bakapiano.com',
            fallbackPath: '/api/v1/catalog/music',
            cdnDurationMs: 42,
            fallbackStatus: 200,
            fallbackOk: true,
            online: true,
          },
        },
      ],
      '848172199864100',
      ua,
    );

    expect(res).toEqual({ accepted: 3 });
    expect(vlg.push).toHaveBeenCalledTimes(2);
    expect(vlg.push).toHaveBeenCalledWith(
      expect.objectContaining({
        stream: 'frontend_js_error',
        service: 'frontend',
        level: 'error',
        errorName: 'TypeError',
        errorMessage: 'Cannot read x of undefined',
        traceId: 'trace-abc',
        friendCode: '848172199864100',
        chromiumVersion: '114',
        deviceModel: 'CMS-AL20',
        isWebView: true,
        appClientVersion: 'MaiScoreHubAndroid/0.3.3',
      }),
    );
    expect(vlg.push).toHaveBeenCalledWith(
      expect.objectContaining({
        stream: 'frontend_network_error',
        service: 'frontend',
        level: 'warn',
        event: 'music_cdn_fallback',
        route: '/sync',
        friendCode: '848172199864100',
        errorName: 'FailedToFetch',
        source: 'music_cdn_fallback',
        reason: 'network_error',
        cdnHost: 'cdn.maiscorehub.bakapiano.com',
        fallbackPath: '/api/v1/catalog/music',
        fallbackStatus: '200',
        fallbackOk: true,
        online: true,
        durationMs: 42,
        chromiumVersion: '114',
        deviceModel: 'CMS-AL20',
        appClientVersion: 'MaiScoreHubAndroid/0.3.3',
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

describe('ObservabilityIngestService (analytics, logs & external APIs)', () => {
  it('routes analytics events to DauService and prefers authedFriendCode', () => {
    const { service, dau } = createIngestHarness();

    const res = service.recordAnalyticsEvents(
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

    expect(res).toEqual({ accepted: 2 });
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
    const mpRes = service.recordAnalyticsEvents(
      [
        {
          eventName: 'page_view',
          routeTemplate: '/sync',
          displayMode: 'wechat_miniprogram',
          sessionId: 'mp-1',
        },
        {
          eventName: 'score_sync_start',
          routeTemplate: '/sync',
          source: 'frontend',
          displayMode: 'qq_miniprogram',
          sessionId: 'mp-2',
        },
      ],
      null,
    );
    expect(mpRes).toEqual({ accepted: 2 });
    expect(dau.recordPageView).toHaveBeenCalledWith(
      '/sync',
      'anon:mp-1',
      'wechat_miniprogram',
    );
    expect(dau.recordFeatureEvent).toHaveBeenCalledWith(
      'score_sync_start',
      'anon:mp-2',
      'frontend',
      'qq_miniprogram',
    );
    expect(dau.recordActiveUser).toHaveBeenCalledWith(
      'score',
      '123456789012345',
    );
    expect(dau.recordActiveUser).toHaveBeenCalledWith(
      'site',
      '123456789012345',
    );
  });

  it('ships workerKind and workerId on structured logs', () => {
    const { service, vlg } = createIngestHarness();

    const res = service.recordStructuredLogs({
      service: 'dxnet-worker',
      workerKind: 'dxnet',
      workerId: 'dxnet-worker-aliyun-bot12',
      entries: [
        {
          ts: '2026-12-08T12:00:00.000Z',
          level: 'warn',
          message: 'cookie near expiry',
          jobId: 'job-123',
        },
      ],
    });

    expect(res).toEqual({ accepted: 1 });
    expect(vlg.push).toHaveBeenCalledWith(
      expect.objectContaining({
        stream: 'structured_logs',
        service: 'dxnet-worker',
        workerKind: 'dxnet',
        workerId: 'dxnet-worker-aliyun-bot12',
        jobId: 'job-123',
      }),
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
          artifactKey: 'dxnet/job-1/567.html',
        },
      ],
    });

    expect(vlg.push).toHaveBeenCalledTimes(1);
    expect(vlg.push).toHaveBeenCalledWith(
      expect.objectContaining({
        stream: 'external_api_calls',
        level: 'error',
        errorCode: '567',
        artifactKey: 'dxnet/job-1/567.html',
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

describe('ObservabilityIngestService (score tab dwell)', () => {
  it('observes msh_score_tab_dwell_seconds for valid tabs, clamps at 600s, and ignores invalid tabs without polluting feature DAU', async () => {
    const { service, metrics, dau } = createIngestHarness();

    service.recordAnalyticsEvents(
      [
        {
          eventName: 'score_tab_dwell',
          properties: { tab: 'levels', dwellMs: 12_500 },
        },
        {
          eventName: 'score_tab_dwell',
          properties: { tab: 'all', dwellMs: 999_000 },
        },
        {
          eventName: 'score_tab_dwell',
          properties: { tab: 'invalid_tab', dwellMs: 5_000 },
        },
        {
          eventName: 'score_tab_levels',
          routeTemplate: '/app/scores',
          displayMode: 'pwa',
        },
      ],
      '123456789012345',
    );

    expect(dau.recordFeatureEvent).toHaveBeenCalledTimes(1);
    expect(dau.recordFeatureEvent).toHaveBeenCalledWith(
      'score_tab_levels',
      '123456789012345',
      undefined,
      'pwa',
    );
    const text = await metrics.getMetricsText();
    expect(text).toContain('msh_score_tab_dwell_seconds_count{tab="levels"} 1');
    expect(text).toContain(
      'msh_score_tab_dwell_seconds_sum{tab="levels"} 12.5',
    );
    expect(text).toContain('msh_score_tab_dwell_seconds_count{tab="all"} 1');
    expect(text).toContain('msh_score_tab_dwell_seconds_sum{tab="all"} 600');
    expect(text).not.toContain('tab="invalid_tab"');
  });
});
