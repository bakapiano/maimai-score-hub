import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type {
  AnalyticsEvent,
  ExternalApiCallEntry,
  RumEvent,
  WorkerStructuredLogEntry,
} from '@maimai-score-hub/shared';

import {
  setBackendExternalCallRecorder,
  type BackendExternalCallInput,
} from '../../../common/observability/external-call-recorder';
import { DauService } from './dau.service';
import { MetricsService } from './metrics.service';
import { getObservabilityEnvironment } from './observability-env';
import { parseUserAgent, type ParsedUserAgent } from './user-agent.util';
import { VictoriaLogsService } from './victorialogs.service';

export interface JobTimelineEvent {
  ts?: Date;
  jobId: string;
  jobKind: 'dxnet' | 'sdgb' | 'prober_export';
  jobType: string;
  eventName: string;
  fromStatus?: string | null;
  toStatus?: string | null;
  fromStage?: string | null;
  toStage?: string | null;
  workerId?: string | null;
  botFriendCode?: string | null;
  durationMs?: number | null;
  errorClass?: string | null;
  message?: string | null;
  attrs?: Record<string, unknown>;
}

@Injectable()
export class ObservabilityIngestService {
  private readonly instance: string;

  constructor(
    config: ConfigService,
    @Optional() private readonly metrics?: MetricsService,
    @Optional() private readonly vlg?: VictoriaLogsService,
    @Optional() private readonly dau?: DauService,
  ) {
    getObservabilityEnvironment(config);
    this.instance =
      config.get<string>('OBSERVABILITY_INSTANCE') ||
      config.get<string>('HOSTNAME') ||
      process.env.COMPUTERNAME ||
      'backend';
    setBackendExternalCallRecorder((input) =>
      this.recordBackendExternalApiCall(input),
    );
  }

  recordFrontendRum(
    events: RumEvent[],
    authedFriendCode?: string | null,
    userAgent?: string | null,
  ): { accepted: number } {
    const clientInfo = parseUserAgent(userAgent);
    for (const event of events) {
      const friendCode = authedFriendCode || event.friendCode || '';
      const route = sanitizeDimension(event.routeTemplate, 512);
      this.fanOutRumEvent(event, route, friendCode, clientInfo);
    }
    return { accepted: events.length };
  }

  recordAnalyticsEvents(
    events: AnalyticsEvent[],
    authedFriendCode?: string | null,
  ): { accepted: number } {
    for (const event of events) {
      const friendCode = authedFriendCode || event.friendCode || '';
      this.fanOutAnalyticsEvent(event, friendCode);
    }
    return { accepted: events.length };
  }

  recordStructuredLogs(input: {
    service: string;
    workerKind?: string;
    workerId?: string;
    entries: WorkerStructuredLogEntry[];
  }): { accepted: number } {
    const service = sanitizeDimension(input.service, 128);
    const defaultWorkerKind = sanitizeDimension(input.workerKind ?? '', 64);
    for (const entry of input.entries) {
      const level = normalizeLogLevel(entry.level);
      const message = truncate(entry.message, 8192);
      const eventName = sanitizeDimension(entry.eventName ?? '', 128);
      const errorClass = sanitizeDimension(entry.errorClass ?? '', 128);
      const workerId = sanitizeDimension(
        entry.workerId ?? input.workerId ?? '',
        256,
      );
      this.vlg?.push({
        _time: toIsoTs(entry.ts),
        _msg: message,
        stream: 'structured_logs',
        service,
        level,
        event: eventName || undefined,
        traceId: entry.traceId || undefined,
        requestId: entry.requestId || undefined,
        jobId: entry.jobId || undefined,
        workerKind: defaultWorkerKind || undefined,
        workerId: workerId || undefined,
        instance: workerId || undefined,
        botFriendCode: entry.botFriendCode || undefined,
        errorName: errorClass || undefined,
      });
    }
    return { accepted: input.entries.length };
  }

  recordExternalApiCalls(input: {
    jobId?: string;
    workerKind?: string;
    workerId?: string;
    calls: ExternalApiCallEntry[];
  }): { accepted: number } {
    for (const call of input.calls) {
      this.processExternalApiCall(input, call);
    }
    return { accepted: input.calls.length };
  }

  recordBackendExternalApiCall(input: BackendExternalCallInput): void {
    this.recordExternalApiCalls({
      workerKind: 'backend',
      workerId: this.instance,
      calls: [
        {
          target: input.target,
          apiGroup: input.apiGroup,
          method: input.method,
          urlGroup: input.urlGroup,
          statusCode: input.statusCode,
          durationMs: input.durationMs,
          bodySize: input.bodySize ?? null,
          errorClass: input.errorClass,
          attrs: input.attrs,
        },
      ],
    });
  }

  recordJobTimelineEvent(event: JobTimelineEvent): void {
    const jobType = sanitizeDimension(event.jobType, 128);
    const eventName = sanitizeDimension(event.eventName, 128);
    const errorClass = sanitizeDimension(event.errorClass ?? '', 128);
    const message = truncate(event.message ?? '', 2048);
    const durationMs = toUInt(event.durationMs);
    this.vlg?.push({
      _time: toIsoTs(event.ts),
      _msg:
        message ||
        `${event.jobKind}:${jobType} ${eventName}${event.toStatus ? ` status=${event.toStatus}` : ''}${event.toStage ? ` stage=${event.toStage}` : ''}`,
      stream: 'job_timeline',
      service: 'backend',
      level: event.toStatus === 'failed' || errorClass ? 'warn' : 'info',
      event: jobType,
      jobId: event.jobId,
      workerKind: event.jobKind,
      workerId: event.workerId
        ? sanitizeDimension(event.workerId, 256)
        : undefined,
      botFriendCode: event.botFriendCode || undefined,
      fromStatus: event.fromStatus
        ? sanitizeDimension(event.fromStatus, 64)
        : undefined,
      toStatus: event.toStatus
        ? sanitizeDimension(event.toStatus, 64)
        : undefined,
      fromStage: event.fromStage
        ? sanitizeDimension(event.fromStage, 64)
        : undefined,
      toStage: event.toStage ? sanitizeDimension(event.toStage, 64) : undefined,
      errorName: errorClass || undefined,
      durationMs: durationMs > 0 ? durationMs : undefined,
    });
  }

  private processExternalApiCall(
    input: {
      jobId?: string;
      workerKind?: string;
      workerId?: string;
    },
    call: ExternalApiCallEntry,
  ): void {
    const status = toUInt(call.statusCode);
    const durationMs = toUInt(call.durationMs);
    const target = sanitizeDimension(call.target, 128);
    const urlGroup = sanitizeDimension(call.urlGroup, 256);
    const errorClass = sanitizeDimension(call.errorClass ?? '', 128);
    const jobId = call.jobId ?? input.jobId ?? '';
    const workerKind = sanitizeDimension(
      call.workerKind ?? input.workerKind ?? 'dxnet',
      64,
    );
    const workerId = sanitizeDimension(
      call.workerId ?? input.workerId ?? '',
      256,
    );

    this.metrics?.recordExternalApiCall({
      target,
      urlGroup,
      statusCode: status,
      bot: call.botFriendCode || null,
      durationMs,
    });
    this.shipAbnormalExternalCall({
      call,
      workerKind,
      workerId,
      target,
      urlGroup,
      status,
      durationMs,
      jobId,
      errorClass,
    });
  }

  private shipAbnormalExternalCall(input: {
    call: ExternalApiCallEntry;
    workerKind: string;
    workerId: string;
    target: string;
    urlGroup: string;
    status: number;
    durationMs: number;
    jobId: string;
    errorClass: string;
  }): void {
    const {
      call,
      workerKind,
      workerId,
      target,
      urlGroup,
      status,
      durationMs,
      jobId,
      errorClass,
    } = input;
    const isAbnormal =
      status === 0 ||
      status >= 400 ||
      status === 567 ||
      durationMs >= 3000 ||
      Boolean(errorClass) ||
      Boolean(call.artifactKey);
    if (!isAbnormal) {
      return;
    }
    const level =
      status === 0 || status >= 500 || status === 567 ? 'error' : 'warn';
    const errSuffix = errorClass ? ` error=${errorClass}` : '';
    this.vlg?.push({
      _time: toIsoTs(call.ts),
      _msg: `${target} ${call.method.toUpperCase()} ${urlGroup} status=${status} durationMs=${durationMs}${errSuffix}`,
      stream: 'external_api_calls',
      service: workerKind,
      level,
      event: urlGroup,
      traceId: call.traceId || undefined,
      jobId: jobId || undefined,
      workerKind,
      workerId: workerId || undefined,
      botFriendCode: call.botFriendCode || undefined,
      errorCode: String(status),
      errorName: errorClass || undefined,
      artifactKey: call.artifactKey || undefined,
      durationMs,
    });
  }

  private fanOutRumEvent(
    event: RumEvent,
    route: string,
    friendCode: string,
    clientInfo: ParsedUserAgent,
  ): void {
    this.metrics?.recordRumTimings({
      route,
      ttfbMs: event.ttfbMs,
      fcpMs: event.fcpMs,
      lcpMs: event.lcpMs,
      inpMs: event.inpMs,
      apiWaitMs: event.apiWaitMs,
    });
    const clientFields = buildRumClientFields(event, clientInfo);
    if (event.jsError && event.errorName !== 'AbortError') {
      this.metrics?.recordRumJsError(route, event.errorName, event.appVersion);
      this.pushFrontendJsError(event, route, friendCode, clientFields);
    }
    if (event.networkError) {
      this.metrics?.recordRumNetworkError(route, event.errorName);
      this.pushFrontendNetworkError(event, route, friendCode, clientFields);
    }
    if (friendCode) {
      this.dau?.recordActiveUser('site', friendCode);
    }
  }

  private pushFrontendJsError(
    event: RumEvent,
    route: string,
    friendCode: string,
    clientFields: ParsedUserAgent,
  ): void {
    this.vlg?.push({
      _time: toIsoTs(event.ts),
      _msg: event.errorMessage || event.errorName || 'Frontend JS error',
      stream: 'frontend_js_error',
      service: 'frontend',
      level: 'error',
      event: event.errorName || 'js_error',
      route,
      traceId: event.traceId || undefined,
      friendCode: friendCode || undefined,
      errorName: event.errorName || 'Error',
      errorMessage: event.errorMessage || undefined,
      errorStack: event.errorStack || undefined,
      appVersion: event.appVersion || undefined,
      ...clientFields,
    });
  }

  private pushFrontendNetworkError(
    event: RumEvent,
    route: string,
    friendCode: string,
    clientFields: ParsedUserAgent,
  ): void {
    const attrs = event.attrs ?? {};
    const source = readAttrString(attrs.source);
    const fallbackOk = readAttrBool(attrs.fallbackOk);
    const durationMs =
      readAttrNumber(attrs.cdnDurationMs) ?? readAttrNumber(event.apiWaitMs);
    this.vlg?.push({
      _time: toIsoTs(event.ts),
      _msg:
        event.errorMessage ||
        event.errorName ||
        source ||
        'Frontend network error',
      stream: 'frontend_network_error',
      service: 'frontend',
      level: fallbackOk === true ? 'warn' : 'error',
      event: source || event.errorName || 'network_error',
      route,
      traceId: event.traceId || undefined,
      friendCode: friendCode || undefined,
      errorName: event.errorName || 'NetworkError',
      errorMessage: event.errorMessage || undefined,
      appVersion: event.appVersion || undefined,
      durationMs,
      source,
      reason: readAttrString(attrs.reason),
      cdnHost: readAttrString(attrs.cdnHost),
      fallbackPath: readAttrString(attrs.fallbackPath),
      cdnStatus: readAttrCode(attrs.cdnStatus),
      fallbackStatus: readAttrCode(attrs.fallbackStatus),
      fallbackOk,
      online: readAttrBool(attrs.online),
      ...clientFields,
    });
  }

  private fanOutAnalyticsEvent(
    event: AnalyticsEvent,
    friendCode: string,
  ): void {
    const actorKey =
      friendCode || (event.sessionId ? `anon:${event.sessionId}` : null);
    if (event.eventName === 'score_tab_dwell') {
      this.recordScoreTabDwellEvent(event, friendCode);
      return;
    }
    if (event.eventName === 'page_view') {
      const routeTemplate = event.routeTemplate ?? '/';
      if (this.dau) {
        this.dau.recordPageView(routeTemplate, actorKey, event.displayMode);
      } else {
        this.metrics?.incPageView(routeTemplate, event.displayMode);
      }
      if (friendCode && isScorePageRoute(routeTemplate)) {
        this.dau?.recordActiveUser('score', friendCode);
      }
    } else if (this.dau) {
      this.dau.recordFeatureEvent(
        event.eventName,
        actorKey,
        event.source,
        event.displayMode,
      );
    } else {
      this.metrics?.incProductEvent(
        event.eventName,
        event.source,
        event.displayMode,
      );
    }
    if (friendCode) {
      this.dau?.recordActiveUser('site', friendCode);
    }
  }

  private recordScoreTabDwellEvent(
    event: AnalyticsEvent,
    friendCode: string,
  ): void {
    const tab = readAttrString(event.properties?.tab);
    const dwellMs = readAttrNumber(event.properties?.dwellMs);
    if (tab && dwellMs !== undefined && dwellMs > 0) {
      this.metrics?.recordScoreTabDwell(tab, dwellMs / 1000);
    }
    if (friendCode) {
      this.dau?.recordActiveUser('site', friendCode);
    }
  }
}

function toUInt(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

function toIsoTs(input?: Date | string): string {
  const date =
    input instanceof Date ? input : input ? new Date(input) : new Date();
  return Number.isNaN(date.getTime())
    ? new Date().toISOString()
    : date.toISOString();
}

function normalizeLogLevel(
  level: unknown,
): 'debug' | 'info' | 'warn' | 'error' {
  if (level === 'error' || level === 'warn' || level === 'debug') {
    return level;
  }
  if (level === 'info' || level === 'log') {
    return 'info';
  }
  return 'info';
}

function sanitizeDimension(value: string, maxLength: number): string {
  return truncate(value.replace(/[\r\n\t]/g, ' ').trim(), maxLength);
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

function isScorePageRoute(route: string): boolean {
  const base = route.split('?')[0].split('#')[0].trim().toLowerCase();
  return (
    base === '/app/scores' ||
    base === '/scores' ||
    base.startsWith('/app/scores/') ||
    base.startsWith('/scores/')
  );
}

function buildRumClientFields(
  event: RumEvent,
  clientInfo: ParsedUserAgent,
): ParsedUserAgent {
  return {
    browser: clientInfo.browser || event.browser || undefined,
    browserVersion: clientInfo.browserVersion || undefined,
    chromiumVersion: clientInfo.chromiumVersion || undefined,
    os: clientInfo.os || event.os || undefined,
    osVersion: clientInfo.osVersion || undefined,
    deviceModel: clientInfo.deviceModel || undefined,
    isWebView: clientInfo.isWebView,
    appClientVersion: clientInfo.appClientVersion || undefined,
    userAgent: clientInfo.userAgent || undefined,
  };
}

function readAttrBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function readAttrNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function readAttrString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function readAttrCode(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(Math.trunc(value));
  }
  return readAttrString(value);
}
