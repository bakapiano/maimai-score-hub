import {
  MetricsService,
  sanitizeApiRoute,
  sanitizeFrontendRoute,
  sanitizeLabel,
} from './metrics.service';

const EXPECTED_METRIC_NAMES = [
  'msh_dau_users',
  'msh_wau_users',
  'msh_mau_users',
  'msh_page_dau_users',
  'msh_feature_dau_users',
  'msh_users_total',
  'msh_users_cabinet_bound_total',
  'msh_users_auto_update_enabled_total',
  'msh_users_prober_configured_total',
  'msh_page_views_total',
  'msh_product_events_total',
  'msh_auth_login_total',
  'msh_auth_register_total',
  'msh_cabinet_bind_total',
  'msh_prober_export_total',
  'msh_prober_export_duration_seconds',
  'msh_http_requests_total',
  'msh_http_request_duration_ms',
  'msh_http_in_flight_requests',
  'msh_rum_ttfb_ms',
  'msh_rum_fcp_ms',
  'msh_rum_lcp_ms',
  'msh_rum_inp_ms',
  'msh_rum_api_wait_ms',
  'msh_rum_js_errors_total',
  'msh_rum_network_errors_total',
  'msh_job_total',
  'msh_job_duration_seconds',
  'msh_job_stage_duration_seconds',
  'msh_cabinet_score_cleanup_total',
  'msh_sdgb_rpc_total',
  'msh_sdgb_rpc_duration_seconds',
  'msh_sdgb_worker_up',
  'msh_sdgb_worker_circuit_open',
  'msh_dxnet_bot_available',
  'msh_dxnet_bot_online',
  'msh_dxnet_bot_cookie_valid',
  'msh_dxnet_bot_last_report_timestamp_seconds',
  'msh_dxnet_bot_friends',
  'msh_dxnet_bot_cookie_expired_total',
  'msh_external_api_requests_total',
  'msh_external_api_duration_ms',
];

function seedSampleMetrics(metrics: MetricsService): void {
  metrics.setDauUsers('site', 120);
  metrics.setWauUsers('sync', 300);
  metrics.setMauUsers('login', 800);
  metrics.replacePageDauUsers({ '/scores': 55, '/sync': 30 });
  metrics.replaceFeatureDauUsers({ score_sync_start: 28 });
  metrics.setUserBaseTotals({
    total: 1000,
    cabinetBound: 420,
    autoUpdateEnabled: 210,
    proberConfigured: 315,
  });
  metrics.incPageView('/scores?page=2', 'pwa');
  metrics.incProductEvent('score_export', 'frontend', 'browser');
  metrics.recordAuthLogin('password', 'success');
  metrics.recordAuthLogin('cabinet_qr', 'failed', 'qr_expired');
  metrics.recordAuthRegister('cabinet_qr', 'success');
  metrics.recordAuthRegister('dxnet_qr', 'failed', 'user_friend_request_timeout');
  metrics.recordCabinetBind('success');
  metrics.recordProberExport({
    provider: 'diving_fish',
    kind: 'auto',
    status: 'completed',
    durationSeconds: 1.25,
  });
  metrics.incHttpInFlight('user');
  metrics.decHttpInFlight('user');
  metrics.recordHttpRequest({
    caller: 'user',
    method: 'GET',
    route: '/api/v1/me/scores',
    statusCode: 200,
    durationMs: 42,
  });
  metrics.recordRumTimings({
    route: '/scores',
    ttfbMs: 120,
    fcpMs: 540,
    lcpMs: 1400,
    inpMs: 80,
    apiWaitMs: 210,
  });
  metrics.recordRumJsError('/scores', 'TypeError', '2026.12.08');
  metrics.recordRumNetworkError('/sync', 'FailedToFetch');
  metrics.recordJobTerminal({
    kind: 'dxnet',
    type: 'update_score',
    status: 'completed',
    durationSeconds: 25,
  });
  metrics.recordJobStageDuration('cabinet_qr', 'get_music', 4.5);
  metrics.recordCabinetScoreCleanup('succeeded');
  metrics.recordSdgbRpc({
    method: 'get_rival_hash',
    lane: 'probe',
    workerClass: 'recoverable',
    status: 'ok',
    unchanged: true,
    durationSeconds: 0.12,
  });
  metrics.setSdgbWorkerHealth('sdgb-101', 'recoverable', true, false);
  metrics.setDxnetBotStatus({
    bot: '848172199864100',
    worker: 'dxnet-worker-tencent-bot1',
    available: true,
    online: true,
    cookieValid: true,
    lastReportTimestampSeconds: 1797173300,
    friends: 34,
  });
  metrics.incDxnetBotCookieExpired(
    '413252453611467',
    'dxnet-worker-aliyun-bot12',
    'unavailable',
  );
  metrics.recordExternalApiCall({
    target: 'dxnet',
    urlGroup: 'friend_vs',
    statusCode: 200,
    bot: '848172199864100',
    durationMs: 320,
  });
}

describe('MetricsService', () => {
  it('registers all required msh_* metrics and renders Prometheus text format', async () => {
    const metrics = new MetricsService();
    seedSampleMetrics(metrics);

    const text = await metrics.getMetricsText();
    for (const name of EXPECTED_METRIC_NAMES) {
      expect(text).toContain(name);
    }
  });

  it('sanitizes high-cardinality route and label values', () => {
    expect(sanitizeFrontendRoute('/scores?sort=desc#top')).toBe('/scores');
    expect(
      sanitizeFrontendRoute('/jobs/550e8400-e29b-41d4-a716-446655440000'),
    ).toBe('/jobs/:id');
    expect(sanitizeFrontendRoute('/u/848172199864100')).toBe('/u/:id');
    expect(
      sanitizeApiRoute('/api/v1/jobs/550e8400-e29b-41d4-a716-446655440000?a=1'),
    ).toBe('/api/v1/jobs/:id');
    expect(sanitizeLabel('bad\nvalue!@#', 16, 'fallback')).toBe('bad_value_@_');
    expect(sanitizeLabel('', 16, 'fallback')).toBe('fallback');
  });

  it('preserves wechat_miniprogram and qq_miniprogram displayMode labels', async () => {
    const metrics = new MetricsService();
    metrics.incPageView('/scores', 'wechat_miniprogram');
    metrics.incPageView('/sync', 'qq_miniprogram');
    metrics.incProductEvent('score_sync_start', 'frontend', 'wechat_miniprogram');
    metrics.incProductEvent('page_view', 'frontend', 'qq_miniprogram');

    const text = await metrics.getMetricsText();
    expect(text).toContain('display_mode="wechat_miniprogram"');
    expect(text).toContain('display_mode="qq_miniprogram"');
  });
});
