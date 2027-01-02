/* eslint-disable max-lines */
import { Injectable } from '@nestjs/common';
import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  collectDefaultMetrics,
} from 'prom-client';

export type DauMetricType = 'site' | 'sync' | 'score' | 'login' | 'auto_update';
export type HttpCallerType = 'user' | 'public' | 'worker' | 'admin';
export type AuthLoginMethod =
  | 'password'
  | 'passkey'
  | 'dxnet_qr'
  | 'cabinet_qr';
export type AuthRegisterMethod = 'dxnet_qr' | 'cabinet_qr';
export type ProberProviderLabel = 'diving_fish' | 'lxns';
export type JobMetricKind = 'dxnet' | 'cabinet_qr' | 'auto_update' | 'ocr';
export type DisplayModeLabel =
  | 'pwa'
  | 'browser'
  | 'wechat_miniprogram'
  | 'qq_miniprogram'
  | 'unknown';

function normalizeDisplayMode(
  displayMode?: string | null,
  fallback: DisplayModeLabel = 'unknown',
): DisplayModeLabel {
  if (
    displayMode === 'pwa' ||
    displayMode === 'browser' ||
    displayMode === 'wechat_miniprogram' ||
    displayMode === 'qq_miniprogram'
  ) {
    return displayMode;
  }
  return fallback;
}
export type CleanupStatusLabel =
  | 'succeeded'
  | 'pending'
  | 'unconfirmed'
  | 'not_required';
export type ScoreTabLabel = 'best' | 'levels' | 'versions' | 'history' | 'all';

const SCORE_TAB_LABELS = new Set<string>([
  'best',
  'levels',
  'versions',
  'history',
  'all',
]);
const MAX_SCORE_TAB_DWELL_SECONDS = 600;

const KNOWN_ROUTES = new Set([
  '/',
  '/login',
  '/scores',
  '/sync',
  '/settings',
  '/about',
  '/history',
  '/scores/history',
  '/scores/changes',
  '/stats-card',
  '/ocr',
  '/admin',
]);

@Injectable()
export class MetricsService {
  readonly registry: Registry;

  // Product / DAU / MAU Gauges
  private readonly dauUsers: Gauge<'type'>;
  private readonly wauUsers: Gauge<'type'>;
  private readonly mauUsers: Gauge<'type'>;
  private readonly pageDauUsers: Gauge<'route'>;
  private readonly featureDauUsers: Gauge<'feature'>;
  private readonly usersTotal: Gauge;
  private readonly usersCabinetBoundTotal: Gauge;
  private readonly usersAutoUpdateEnabledTotal: Gauge;
  private readonly usersProberConfiguredTotal: Gauge;

  // Page & Feature Counters
  private readonly pageViewsTotal: Counter<'route' | 'display_mode'>;
  private readonly productEventsTotal: Counter<
    'event' | 'source' | 'display_mode'
  >;
  private readonly scoreTabDwellSeconds: Histogram<'tab'>;

  // Conversion Funnels
  private readonly authLoginTotal: Counter<'method' | 'outcome' | 'error_code'>;
  private readonly authRegisterTotal: Counter<
    'method' | 'outcome' | 'error_code'
  >;
  private readonly cabinetBindTotal: Counter<'outcome' | 'error_code'>;
  private readonly proberExportTotal: Counter<
    'provider' | 'kind' | 'status' | 'error_class'
  >;
  private readonly proberExportDurationSeconds: Histogram<'provider' | 'kind'>;

  // API & Frontend E2E RUM
  private readonly httpRequestsTotal: Counter<
    'caller' | 'method' | 'route' | 'status_class'
  >;
  private readonly httpRequestDurationMs: Histogram<'caller' | 'route'>;
  private readonly httpInFlightRequests: Gauge<'caller'>;
  private readonly rumTtfbMs: Histogram<'route'>;
  private readonly rumFcpMs: Histogram<'route'>;
  private readonly rumLcpMs: Histogram<'route'>;
  private readonly rumInpMs: Histogram<'route'>;
  private readonly rumApiWaitMs: Histogram<'route'>;
  private readonly rumJsErrorsTotal: Counter<
    'route' | 'error_name' | 'app_version'
  >;
  private readonly rumNetworkErrorsTotal: Counter<'route' | 'error_name'>;

  // Job & Sync E2E Durations + Fleet Health
  private readonly jobTotal: Counter<
    'kind' | 'type' | 'status' | 'error_class'
  >;
  private readonly jobDurationSeconds: Histogram<'kind' | 'type' | 'status'>;
  private readonly jobStageDurationSeconds: Histogram<'kind' | 'stage'>;
  private readonly cabinetScoreCleanupTotal: Counter<'status'>;
  private readonly sdgbRpcTotal: Counter<
    'method' | 'lane' | 'worker_class' | 'status' | 'unchanged' | 'error_code'
  >;
  private readonly sdgbRpcDurationSeconds: Histogram<
    'method' | 'lane' | 'worker_class'
  >;
  private readonly sdgbWorkerUp: Gauge<'worker' | 'worker_class'>;
  private readonly sdgbWorkerCircuitOpen: Gauge<'worker' | 'worker_class'>;
  private readonly dxnetBotAvailable: Gauge<'bot' | 'worker'>;
  private readonly dxnetBotOnline: Gauge<'bot' | 'worker'>;
  private readonly dxnetBotCookieValid: Gauge<'bot' | 'worker'>;
  private readonly dxnetBotLastReportTimestampSeconds: Gauge<'bot' | 'worker'>;
  private readonly dxnetBotFriends: Gauge<'bot' | 'worker'>;
  private readonly dxnetBotCookieExpiredTotal: Counter<
    'bot' | 'worker' | 'reason'
  >;
  private readonly externalApiRequestsTotal: Counter<
    'target' | 'url_group' | 'status_code' | 'bot'
  >;
  private readonly externalApiDurationMs: Histogram<'target' | 'url_group'>;
  private readonly upstreamCircuitState: Gauge<'upstream'>;
  private readonly upstreamCircuitTransitionsTotal: Counter<
    'upstream' | 'from' | 'to' | 'reason'
  >;

  // eslint-disable-next-line max-lines-per-function
  constructor() {
    this.registry = new Registry();
    collectDefaultMetrics({ register: this.registry });

    this.dauUsers = new Gauge({
      name: 'msh_dau_users',
      help: 'Daily active unique users by activity type',
      labelNames: ['type'],
      registers: [this.registry],
    });
    this.wauUsers = new Gauge({
      name: 'msh_wau_users',
      help: '7-day rolling active unique users by activity type',
      labelNames: ['type'],
      registers: [this.registry],
    });
    this.mauUsers = new Gauge({
      name: 'msh_mau_users',
      help: '30-day rolling active unique users by activity type',
      labelNames: ['type'],
      registers: [this.registry],
    });
    this.pageDauUsers = new Gauge({
      name: 'msh_page_dau_users',
      help: 'Daily unique users per frontend route template',
      labelNames: ['route'],
      registers: [this.registry],
    });
    this.featureDauUsers = new Gauge({
      name: 'msh_feature_dau_users',
      help: 'Daily unique users per product feature event',
      labelNames: ['feature'],
      registers: [this.registry],
    });
    this.usersTotal = new Gauge({
      name: 'msh_users_total',
      help: 'Total registered users',
      registers: [this.registry],
    });
    this.usersCabinetBoundTotal = new Gauge({
      name: 'msh_users_cabinet_bound_total',
      help: 'Total users with cabinet QR bound',
      registers: [this.registry],
    });
    this.usersAutoUpdateEnabledTotal = new Gauge({
      name: 'msh_users_auto_update_enabled_total',
      help: 'Total users with auto-update enabled',
      registers: [this.registry],
    });
    this.usersProberConfiguredTotal = new Gauge({
      name: 'msh_users_prober_configured_total',
      help: 'Total users with at least one prober export token configured',
      registers: [this.registry],
    });

    this.pageViewsTotal = new Counter({
      name: 'msh_page_views_total',
      help: 'Total frontend page views',
      labelNames: ['route', 'display_mode'],
      registers: [this.registry],
    });
    this.productEventsTotal = new Counter({
      name: 'msh_product_events_total',
      help: 'Total product analytics events',
      labelNames: ['event', 'source', 'display_mode'],
      registers: [this.registry],
    });
    this.scoreTabDwellSeconds = new Histogram({
      name: 'msh_score_tab_dwell_seconds',
      help: 'Foreground visible dwell duration on /app/scores tabs in seconds',
      labelNames: ['tab'],
      buckets: [1, 3, 5, 15, 30, 60, 180, 600],
      registers: [this.registry],
    });

    this.authLoginTotal = new Counter({
      name: 'msh_auth_login_total',
      help: 'Authentication login attempts by method and outcome',
      labelNames: ['method', 'outcome', 'error_code'],
      registers: [this.registry],
    });
    this.authRegisterTotal = new Counter({
      name: 'msh_auth_register_total',
      help: 'New user registration attempts by method and outcome',
      labelNames: ['method', 'outcome', 'error_code'],
      registers: [this.registry],
    });
    this.cabinetBindTotal = new Counter({
      name: 'msh_cabinet_bind_total',
      help: 'Cabinet QR binding attempts by outcome',
      labelNames: ['outcome', 'error_code'],
      registers: [this.registry],
    });
    this.proberExportTotal = new Counter({
      name: 'msh_prober_export_total',
      help: 'Prober score export results by provider, kind, status, error class',
      labelNames: ['provider', 'kind', 'status', 'error_class'],
      registers: [this.registry],
    });
    this.proberExportDurationSeconds = new Histogram({
      name: 'msh_prober_export_duration_seconds',
      help: 'Prober export duration per provider in seconds',
      labelNames: ['provider', 'kind'],
      buckets: [0.25, 0.5, 1, 2, 5, 10, 20, 40, 60],
      registers: [this.registry],
    });

    this.httpRequestsTotal = new Counter({
      name: 'msh_http_requests_total',
      help: 'Total HTTP requests by caller, method, route, and status class',
      labelNames: ['caller', 'method', 'route', 'status_class'],
      registers: [this.registry],
    });
    this.httpRequestDurationMs = new Histogram({
      name: 'msh_http_request_duration_ms',
      help: 'HTTP request latency in milliseconds',
      labelNames: ['caller', 'route'],
      buckets: [5, 15, 30, 60, 120, 250, 500, 1000, 2500, 5000, 15000],
      registers: [this.registry],
    });
    this.httpInFlightRequests = new Gauge({
      name: 'msh_http_in_flight_requests',
      help: 'In-flight HTTP requests by caller category',
      labelNames: ['caller'],
      registers: [this.registry],
    });
    this.rumTtfbMs = new Histogram({
      name: 'msh_rum_ttfb_ms',
      help: 'Frontend RUM TTFB in milliseconds',
      labelNames: ['route'],
      buckets: [50, 100, 200, 400, 800, 1500, 3000, 6000],
      registers: [this.registry],
    });
    this.rumFcpMs = new Histogram({
      name: 'msh_rum_fcp_ms',
      help: 'Frontend RUM FCP in milliseconds',
      labelNames: ['route'],
      buckets: [200, 500, 1000, 1800, 3000, 5000, 8000],
      registers: [this.registry],
    });
    this.rumLcpMs = new Histogram({
      name: 'msh_rum_lcp_ms',
      help: 'Frontend RUM LCP in milliseconds',
      labelNames: ['route'],
      buckets: [500, 1000, 1800, 2500, 4000, 6000, 10000],
      registers: [this.registry],
    });
    this.rumInpMs = new Histogram({
      name: 'msh_rum_inp_ms',
      help: 'Frontend RUM INP in milliseconds',
      labelNames: ['route'],
      buckets: [25, 50, 100, 200, 500, 1000, 2000],
      registers: [this.registry],
    });
    this.rumApiWaitMs = new Histogram({
      name: 'msh_rum_api_wait_ms',
      help: 'Frontend RUM API wait time in milliseconds',
      labelNames: ['route'],
      buckets: [50, 150, 300, 600, 1200, 2500, 5000, 15000],
      registers: [this.registry],
    });
    this.rumJsErrorsTotal = new Counter({
      name: 'msh_rum_js_errors_total',
      help: 'Frontend JavaScript errors by route, error name, and app version',
      labelNames: ['route', 'error_name', 'app_version'],
      registers: [this.registry],
    });
    this.rumNetworkErrorsTotal = new Counter({
      name: 'msh_rum_network_errors_total',
      help: 'Frontend network/fetch errors by route and error name',
      labelNames: ['route', 'error_name'],
      registers: [this.registry],
    });

    this.jobTotal = new Counter({
      name: 'msh_job_total',
      help: 'Completed or failed jobs by kind, type, status, and error class',
      labelNames: ['kind', 'type', 'status', 'error_class'],
      registers: [this.registry],
    });
    this.jobDurationSeconds = new Histogram({
      name: 'msh_job_duration_seconds',
      help: 'End-to-end job duration in seconds',
      labelNames: ['kind', 'type', 'status'],
      buckets: [1, 3, 5, 10, 20, 40, 60, 90, 120, 180, 300],
      registers: [this.registry],
    });
    this.jobStageDurationSeconds = new Histogram({
      name: 'msh_job_stage_duration_seconds',
      help: 'Job stage duration in seconds',
      labelNames: ['kind', 'stage'],
      buckets: [0.5, 1, 2, 5, 10, 20, 40, 60, 120],
      registers: [this.registry],
    });
    this.cabinetScoreCleanupTotal = new Counter({
      name: 'msh_cabinet_score_cleanup_total',
      help: 'Cabinet get_music_score logout/cleanup outcomes',
      labelNames: ['status'],
      registers: [this.registry],
    });
    this.sdgbRpcTotal = new Counter({
      name: 'msh_sdgb_rpc_total',
      help: 'SDGB NATS RPC calls',
      labelNames: [
        'method',
        'lane',
        'worker_class',
        'status',
        'unchanged',
        'error_code',
      ],
      registers: [this.registry],
    });
    this.sdgbRpcDurationSeconds = new Histogram({
      name: 'msh_sdgb_rpc_duration_seconds',
      help: 'SDGB NATS RPC latency in seconds',
      labelNames: ['method', 'lane', 'worker_class'],
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120],
      registers: [this.registry],
    });
    this.sdgbWorkerUp = new Gauge({
      name: 'msh_sdgb_worker_up',
      help: 'SDGB Go worker liveness (1=up, 0=down)',
      labelNames: ['worker', 'worker_class'],
      registers: [this.registry],
    });
    this.sdgbWorkerCircuitOpen = new Gauge({
      name: 'msh_sdgb_worker_circuit_open',
      help: 'SDGB Go worker circuit breaker state (1=open, 0=closed/half_open)',
      labelNames: ['worker', 'worker_class'],
      registers: [this.registry],
    });
    this.dxnetBotAvailable = new Gauge({
      name: 'msh_dxnet_bot_available',
      help: 'DXNet bot availability (1=available, 0=unavailable)',
      labelNames: ['bot', 'worker'],
      registers: [this.registry],
    });
    this.dxnetBotOnline = new Gauge({
      name: 'msh_dxnet_bot_online',
      help: 'DXNet bot heartbeat liveness (1=online, 0=offline)',
      labelNames: ['bot', 'worker'],
      registers: [this.registry],
    });
    this.dxnetBotCookieValid = new Gauge({
      name: 'msh_dxnet_bot_cookie_valid',
      help: 'DXNet bot cookie validity (1=valid, 0=expired)',
      labelNames: ['bot', 'worker'],
      registers: [this.registry],
    });
    this.dxnetBotLastReportTimestampSeconds = new Gauge({
      name: 'msh_dxnet_bot_last_report_timestamp_seconds',
      help: 'Unix epoch timestamp in seconds of last DXNet bot heartbeat',
      labelNames: ['bot', 'worker'],
      registers: [this.registry],
    });
    this.dxnetBotFriends = new Gauge({
      name: 'msh_dxnet_bot_friends',
      help: 'DXNet bot current friend count',
      labelNames: ['bot', 'worker'],
      registers: [this.registry],
    });
    this.dxnetBotCookieExpiredTotal = new Counter({
      name: 'msh_dxnet_bot_cookie_expired_total',
      help: 'DXNet bot cookie expiry or availability-drop events',
      labelNames: ['bot', 'worker', 'reason'],
      registers: [this.registry],
    });
    this.externalApiRequestsTotal = new Counter({
      name: 'msh_external_api_requests_total',
      help: 'External upstream API requests',
      labelNames: ['target', 'url_group', 'status_code', 'bot'],
      registers: [this.registry],
    });
    this.externalApiDurationMs = new Histogram({
      name: 'msh_external_api_duration_ms',
      help: 'External upstream API latency in milliseconds',
      labelNames: ['target', 'url_group'],
      buckets: [25, 50, 100, 250, 500, 1000, 2500, 5000, 15000],
      registers: [this.registry],
    });
    this.upstreamCircuitState = new Gauge({
      name: 'msh_upstream_circuit_state',
      help: 'Global upstream circuit breaker state (0=closed, 1=open, 2=half_open, 3=recovering)',
      labelNames: ['upstream'],
      registers: [this.registry],
    });
    this.upstreamCircuitTransitionsTotal = new Counter({
      name: 'msh_upstream_circuit_transitions_total',
      help: 'Total upstream circuit breaker state transitions',
      labelNames: ['upstream', 'from', 'to', 'reason'],
      registers: [this.registry],
    });
  }

  async getMetricsText(): Promise<string> {
    return this.registry.metrics();
  }

  get contentType(): string {
    return this.registry.contentType;
  }

  // ---- Product / DAU / MAU ----

  setDauUsers(type: DauMetricType, count: number): void {
    this.dauUsers.set({ type }, Math.max(0, count));
  }

  setWauUsers(type: DauMetricType, count: number): void {
    this.wauUsers.set({ type }, Math.max(0, count));
  }

  setMauUsers(type: DauMetricType, count: number): void {
    this.mauUsers.set({ type }, Math.max(0, count));
  }

  replacePageDauUsers(counts: Record<string, number>): void {
    this.pageDauUsers.reset();
    for (const [route, count] of Object.entries(counts)) {
      this.pageDauUsers.set(
        { route: sanitizeFrontendRoute(route) },
        Math.max(0, count),
      );
    }
  }

  replaceFeatureDauUsers(counts: Record<string, number>): void {
    this.featureDauUsers.reset();
    for (const [feature, count] of Object.entries(counts)) {
      this.featureDauUsers.set(
        { feature: sanitizeLabel(feature, 64, 'other') },
        Math.max(0, count),
      );
    }
  }

  setUserBaseTotals(input: {
    total: number;
    cabinetBound: number;
    autoUpdateEnabled: number;
    proberConfigured: number;
  }): void {
    this.usersTotal.set(Math.max(0, input.total));
    this.usersCabinetBoundTotal.set(Math.max(0, input.cabinetBound));
    this.usersAutoUpdateEnabledTotal.set(Math.max(0, input.autoUpdateEnabled));
    this.usersProberConfiguredTotal.set(Math.max(0, input.proberConfigured));
  }

  // ---- Page & Feature Counters ----

  incPageView(route: string, displayMode?: string | null): void {
    const mode = normalizeDisplayMode(displayMode, 'browser');
    this.pageViewsTotal.inc({
      route: sanitizeFrontendRoute(route),
      display_mode: mode,
    });
  }

  incProductEvent(
    event: string,
    source?: string | null,
    displayMode?: string | null,
  ): void {
    const normalizedSource =
      source === 'backend' || source === 'android' ? source : 'frontend';
    const normalizedMode = normalizeDisplayMode(displayMode, 'unknown');
    this.productEventsTotal.inc({
      event: sanitizeLabel(event, 64, 'other'),
      source: normalizedSource,
      display_mode: normalizedMode,
    });
  }

  recordScoreTabDwell(tab: string, dwellSeconds: number): void {
    if (
      !SCORE_TAB_LABELS.has(tab) ||
      !Number.isFinite(dwellSeconds) ||
      dwellSeconds <= 0
    ) {
      return;
    }
    this.scoreTabDwellSeconds.observe(
      { tab },
      Math.min(dwellSeconds, MAX_SCORE_TAB_DWELL_SECONDS),
    );
  }

  // ---- Conversion Funnels ----

  recordAuthLogin(
    method: AuthLoginMethod,
    outcome: 'success' | 'failed',
    errorCode?: string | null,
  ): void {
    this.authLoginTotal.inc({
      method,
      outcome,
      error_code:
        outcome === 'success'
          ? 'none'
          : sanitizeLabel(errorCode || 'unknown', 48, 'unknown'),
    });
  }

  recordAuthRegister(
    method: AuthRegisterMethod,
    outcome: 'success' | 'failed',
    errorCode?: string | null,
  ): void {
    this.authRegisterTotal.inc({
      method,
      outcome,
      error_code:
        outcome === 'success'
          ? 'none'
          : sanitizeLabel(errorCode || 'unknown', 48, 'unknown'),
    });
  }

  recordCabinetBind(
    outcome: 'success' | 'failed',
    errorCode?: string | null,
  ): void {
    this.cabinetBindTotal.inc({
      outcome,
      error_code:
        outcome === 'success'
          ? 'none'
          : sanitizeLabel(errorCode || 'unknown', 48, 'unknown'),
    });
  }

  recordProberExport(input: {
    provider: ProberProviderLabel;
    kind: 'auto' | 'manual';
    status: 'completed' | 'failed' | 'skipped';
    errorClass?: string | null;
    durationSeconds?: number | null;
  }): void {
    this.proberExportTotal.inc({
      provider: input.provider,
      kind: input.kind,
      status: input.status,
      error_class:
        input.status === 'failed'
          ? sanitizeLabel(input.errorClass || 'unknown', 48, 'unknown')
          : 'none',
    });
    if (
      typeof input.durationSeconds === 'number' &&
      Number.isFinite(input.durationSeconds) &&
      input.durationSeconds >= 0
    ) {
      this.proberExportDurationSeconds.observe(
        { provider: input.provider, kind: input.kind },
        input.durationSeconds,
      );
    }
  }

  // ---- API & Frontend E2E RUM ----

  incHttpInFlight(caller: HttpCallerType): void {
    this.httpInFlightRequests.inc({ caller });
  }

  decHttpInFlight(caller: HttpCallerType): void {
    this.httpInFlightRequests.dec({ caller });
  }

  recordHttpRequest(input: {
    caller: HttpCallerType;
    method: string;
    route: string;
    statusCode: number;
    durationMs: number;
  }): void {
    const route = sanitizeApiRoute(input.route);
    const statusClass =
      Number.isFinite(input.statusCode) && input.statusCode >= 100
        ? `${Math.floor(input.statusCode / 100)}xx`
        : '5xx';
    this.httpRequestsTotal.inc({
      caller: input.caller,
      method: sanitizeLabel(input.method.toUpperCase(), 12, 'GET'),
      route,
      status_class: statusClass,
    });
    if (Number.isFinite(input.durationMs) && input.durationMs >= 0) {
      this.httpRequestDurationMs.observe(
        { caller: input.caller, route },
        input.durationMs,
      );
    }
  }

  recordRumTimings(input: {
    route: string;
    ttfbMs?: number;
    fcpMs?: number;
    lcpMs?: number;
    inpMs?: number;
    apiWaitMs?: number;
  }): void {
    const route = sanitizeFrontendRoute(input.route);
    observePositive(this.rumTtfbMs, { route }, input.ttfbMs);
    observePositive(this.rumFcpMs, { route }, input.fcpMs);
    observePositive(this.rumLcpMs, { route }, input.lcpMs);
    observePositive(this.rumInpMs, { route }, input.inpMs);
    observePositive(this.rumApiWaitMs, { route }, input.apiWaitMs);
  }

  recordRumJsError(
    route: string,
    errorName?: string | null,
    appVersion?: string | null,
  ): void {
    this.rumJsErrorsTotal.inc({
      route: sanitizeFrontendRoute(route),
      error_name: sanitizeLabel(errorName || 'Error', 48, 'Error'),
      app_version: sanitizeLabel(appVersion || 'unknown', 32, 'unknown'),
    });
  }

  recordRumNetworkError(route: string, errorName?: string | null): void {
    this.rumNetworkErrorsTotal.inc({
      route: sanitizeFrontendRoute(route),
      error_name: sanitizeLabel(
        errorName || 'NetworkError',
        48,
        'NetworkError',
      ),
    });
  }

  // ---- Job & Sync E2E Durations + Fleet Health ----

  recordJobTerminal(input: {
    kind: JobMetricKind;
    type: string;
    status: string;
    errorClass?: string | null;
    durationSeconds?: number | null;
  }): void {
    const type = sanitizeLabel(input.type, 48, 'unknown');
    const status = sanitizeLabel(input.status, 24, 'unknown');
    this.jobTotal.inc({
      kind: input.kind,
      type,
      status,
      error_class:
        status === 'failed'
          ? sanitizeLabel(input.errorClass || 'unknown', 48, 'unknown')
          : 'none',
    });
    if (
      typeof input.durationSeconds === 'number' &&
      Number.isFinite(input.durationSeconds) &&
      input.durationSeconds >= 0
    ) {
      this.jobDurationSeconds.observe(
        { kind: input.kind, type, status },
        input.durationSeconds,
      );
    }
  }

  recordJobStageDuration(
    kind: JobMetricKind,
    stage: string,
    durationSeconds: number,
  ): void {
    if (!Number.isFinite(durationSeconds) || durationSeconds < 0) {
      return;
    }
    this.jobStageDurationSeconds.observe(
      { kind, stage: sanitizeLabel(stage, 32, 'other') },
      durationSeconds,
    );
  }

  recordCabinetScoreCleanup(status: CleanupStatusLabel): void {
    this.cabinetScoreCleanupTotal.inc({ status });
  }

  recordSdgbRpc(input: {
    method: string;
    lane: 'interactive' | 'probe';
    workerClass: string;
    status: 'ok' | 'error';
    unchanged: boolean;
    errorCode?: string | null;
    durationSeconds: number;
  }): void {
    const method = sanitizeLabel(input.method, 32, 'unknown');
    const workerClass = sanitizeLabel(
      input.workerClass || 'unknown',
      24,
      'unknown',
    );
    this.sdgbRpcTotal.inc({
      method,
      lane: input.lane,
      worker_class: workerClass,
      status: input.status,
      unchanged: input.unchanged ? 'true' : 'false',
      error_code:
        input.status === 'ok'
          ? 'none'
          : sanitizeLabel(input.errorCode || 'unknown', 48, 'unknown'),
    });
    if (Number.isFinite(input.durationSeconds) && input.durationSeconds >= 0) {
      this.sdgbRpcDurationSeconds.observe(
        { method, lane: input.lane, worker_class: workerClass },
        input.durationSeconds,
      );
    }
  }

  setSdgbWorkerHealth(
    worker: string,
    workerClass: string,
    up: boolean,
    circuitOpen: boolean,
  ): void {
    const labels = {
      worker: sanitizeLabel(worker, 64, 'unknown'),
      worker_class: sanitizeLabel(workerClass, 24, 'unknown'),
    };
    this.sdgbWorkerUp.set(labels, up ? 1 : 0);
    this.sdgbWorkerCircuitOpen.set(labels, circuitOpen ? 1 : 0);
  }

  setDxnetBotStatus(input: {
    bot: string;
    worker: string;
    available: boolean;
    online?: boolean;
    cookieValid?: boolean;
    lastReportTimestampSeconds?: number | null;
    friends?: number | null;
  }): void {
    const labels = {
      bot: sanitizeLabel(input.bot, 32, 'unknown'),
      worker: sanitizeLabel(input.worker || 'unknown', 64, 'unknown'),
    };
    const online = input.online ?? true;
    const cookieValid = input.cookieValid ?? input.available;
    this.dxnetBotAvailable.set(labels, input.available ? 1 : 0);
    this.dxnetBotOnline.set(labels, online ? 1 : 0);
    this.dxnetBotCookieValid.set(labels, cookieValid ? 1 : 0);
    if (
      typeof input.lastReportTimestampSeconds === 'number' &&
      Number.isFinite(input.lastReportTimestampSeconds) &&
      input.lastReportTimestampSeconds > 0
    ) {
      this.dxnetBotLastReportTimestampSeconds.set(
        labels,
        Math.floor(input.lastReportTimestampSeconds),
      );
    }
    if (typeof input.friends === 'number' && Number.isFinite(input.friends)) {
      this.dxnetBotFriends.set(labels, Math.max(0, input.friends));
    }
  }

  incDxnetBotCookieExpired(bot: string, worker: string, reason: string): void {
    this.dxnetBotCookieExpiredTotal.inc({
      bot: sanitizeLabel(bot, 32, 'unknown'),
      worker: sanitizeLabel(worker || 'unknown', 64, 'unknown'),
      reason: sanitizeLabel(reason || 'unavailable', 32, 'unavailable'),
    });
  }

  recordExternalApiCall(input: {
    target: string;
    urlGroup: string;
    statusCode: number;
    bot?: string | null;
    durationMs?: number;
  }): void {
    const target = sanitizeLabel(input.target, 32, 'unknown');
    const urlGroup = sanitizeLabel(input.urlGroup, 64, 'other');
    const statusCode =
      Number.isFinite(input.statusCode) && input.statusCode >= 0
        ? String(Math.floor(input.statusCode))
        : '0';
    const bot = sanitizeLabel(input.bot || 'none', 32, 'none');
    this.externalApiRequestsTotal.inc({
      target,
      url_group: urlGroup,
      status_code: statusCode,
      bot,
    });
    if (
      typeof input.durationMs === 'number' &&
      Number.isFinite(input.durationMs) &&
      input.durationMs >= 0
    ) {
      this.externalApiDurationMs.observe(
        { target, url_group: urlGroup },
        input.durationMs,
      );
    }
  }

  setUpstreamCircuitState(
    upstream: 'dxnet' | 'sdgb',
    state: 'closed' | 'open' | 'half_open' | 'recovering',
  ): void {
    const numeric =
      state === 'closed'
        ? 0
        : state === 'open'
          ? 1
          : state === 'half_open'
            ? 2
            : 3;
    this.upstreamCircuitState.set({ upstream }, numeric);
  }

  incUpstreamCircuitTransition(
    upstream: 'dxnet' | 'sdgb',
    from: string,
    to: string,
    reason: string,
  ): void {
    this.upstreamCircuitTransitionsTotal.inc({
      upstream,
      from: sanitizeLabel(from, 24, 'unknown'),
      to: sanitizeLabel(to, 24, 'unknown'),
      reason: sanitizeLabel(reason, 48, 'unknown'),
    });
  }
}

function observePositive(
  hist: Histogram<'route'>,
  labels: { route: string },
  value: number | undefined,
): void {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    hist.observe(labels, value);
  }
}

export function sanitizeFrontendRoute(raw: string | undefined | null): string {
  if (!raw || typeof raw !== 'string') {
    return '/';
  }
  const base = raw.split('?')[0].split('#')[0].trim();
  if (!base) {
    return '/';
  }
  const normalized = base.startsWith('/') ? base : `/${base}`;
  if (KNOWN_ROUTES.has(normalized)) {
    return normalized;
  }
  const cleaned =
    normalized
      .replace(/\/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, '/:id')
      .replace(/\/\d{6,}/g, '/:id')
      .replace(/\/+$/, '') || '/';
  return cleaned.length <= 64 ? cleaned : '/other';
}

export function sanitizeApiRoute(raw: string | undefined | null): string {
  if (!raw || typeof raw !== 'string') {
    return '/unknown';
  }
  const base = raw.split('?')[0].trim();
  if (!base) {
    return '/unknown';
  }
  const cleaned = base
    .replace(/\/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, '/:id')
    .replace(/\/\d{6,}/g, '/:id');
  return cleaned.length <= 96 ? cleaned : '/other';
}

export function sanitizeLabel(
  raw: string | undefined | null,
  maxLength: number,
  fallback: string,
): string {
  if (!raw || typeof raw !== 'string') {
    return fallback;
  }
  const trimmed = raw
    .replace(/[\r\n\t]/g, ' ')
    .trim()
    .replace(/[^a-zA-Z0-9_.:/@-]/g, '_');
  if (!trimmed) {
    return fallback;
  }
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}
