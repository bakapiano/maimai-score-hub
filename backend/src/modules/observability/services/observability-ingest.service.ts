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
import { ClickHouseService } from './clickhouse.service';
import { DauService } from './dau.service';
import { MetricsService } from './metrics.service';
import {
  getObservabilityEnvironment,
  type ObservabilityEnvironment,
} from './observability-env';
import { VictoriaLogsService } from './victorialogs.service';

const ATTRS_MAX_BYTES = 4096;

export interface HttpRequestEvent {
  ts?: Date;
  traceId?: string;
  requestId?: string;
  service?: string;
  instance?: string;
  method: string;
  routeTemplate: string;
  statusCode: number;
  durationMs: number;
  requestBytes?: number | null;
  responseBytes?: number | null;
  friendCode?: string | null;
  ipHash?: string | null;
  userAgentHash?: string | null;
  errorClass?: string | null;
  attrs?: Record<string, unknown>;
}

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
  private readonly environment: ObservabilityEnvironment;
  private readonly instance: string;

  constructor(
    private readonly clickhouse: ClickHouseService,
    config: ConfigService,
    @Optional() private readonly metrics?: MetricsService,
    @Optional() private readonly vlg?: VictoriaLogsService,
    @Optional() private readonly dau?: DauService,
  ) {
    this.environment = getObservabilityEnvironment(config);
    this.instance =
      config.get<string>('OBSERVABILITY_INSTANCE') ||
      config.get<string>('HOSTNAME') ||
      process.env.COMPUTERNAME ||
      'backend';
    setBackendExternalCallRecorder((input) =>
      this.recordBackendExternalApiCall(input),
    );
  }

  recordHttpRequest(event: HttpRequestEvent): void {
    this.clickhouse.insert('http_requests', [
      {
        ts: toClickHouseTs(event.ts),
        traceId: event.traceId ?? '',
        requestId: event.requestId ?? '',
        environment: this.environment,
        service: event.service ?? 'backend',
        instance: event.instance ?? this.instance,
        method: event.method.toUpperCase(),
        routeTemplate: sanitizeDimension(event.routeTemplate, 512),
        statusCode: toUInt(event.statusCode),
        statusClass: statusClass(event.statusCode),
        durationMs: toUInt(event.durationMs),
        requestBytes: toUInt(event.requestBytes),
        responseBytes: toUInt(event.responseBytes),
        friendCode: event.friendCode ?? '',
        ipHash: event.ipHash ?? '',
        userAgentHash: event.userAgentHash ?? '',
        errorClass: event.errorClass ?? '',
        attrs: normalizeAttrs(event.attrs),
      },
    ]);
  }

  recordFrontendRum(
    events: RumEvent[],
    authedFriendCode?: string | null,
  ): { accepted: number } {
    const rows = events.map((event) => {
      const friendCode = authedFriendCode || event.friendCode || '';
      const route = sanitizeDimension(event.routeTemplate, 512);
      this.fanOutRumEvent(event, route, friendCode);
      return {
        ts: toClickHouseTs(event.ts),
        environment: this.environment,
        sessionId: event.sessionId ?? '',
        friendCode,
        routeTemplate: route,
        pageUrlHash: event.pageUrlHash ?? '',
        referrerHash: event.referrerHash ?? '',
        browser: sanitizeDimension(event.browser ?? '', 128),
        os: sanitizeDimension(event.os ?? '', 128),
        deviceType: sanitizeDimension(event.deviceType ?? '', 64),
        fcpMs: toUInt(event.fcpMs),
        lcpMs: toUInt(event.lcpMs),
        inpMs: toUInt(event.inpMs),
        cls: Number.isFinite(event.cls) ? Number(event.cls) : 0,
        ttfbMs: toUInt(event.ttfbMs),
        loadMs: toUInt(event.loadMs),
        apiWaitMs: toUInt(event.apiWaitMs),
        jsError: event.jsError ? 1 : 0,
        errorName: sanitizeDimension(event.errorName ?? '', 128),
        errorMessageHash: event.errorMessageHash ?? '',
        traceId: event.traceId ?? '',
        attrs: normalizeAttrs(event.attrs),
      };
    });
    this.clickhouse.insert('frontend_rum', rows);
    return { accepted: rows.length };
  }

  recordAnalyticsEvents(
    events: AnalyticsEvent[],
    authedFriendCode?: string | null,
  ): { accepted: number } {
    const rows = events.map((event) => {
      const friendCode = authedFriendCode || event.friendCode || '';
      this.fanOutAnalyticsEvent(event, friendCode);
      return {
        ts: toClickHouseTs(event.ts),
        environment: this.environment,
        eventName: sanitizeDimension(event.eventName, 128),
        friendCode,
        sessionId: event.sessionId ?? '',
        routeTemplate: sanitizeDimension(event.routeTemplate ?? '', 512),
        source: sanitizeDimension(event.source ?? 'frontend', 64),
        appVersion: sanitizeDimension(event.appVersion ?? '', 128),
        properties: normalizeAttrs(event.properties),
      };
    });
    this.clickhouse.insert('analytics_events', rows);
    return { accepted: rows.length };
  }

  recordStructuredLogs(input: {
    service: string;
    workerKind?: string;
    workerId?: string;
    entries: WorkerStructuredLogEntry[];
  }): { accepted: number } {
    const service = sanitizeDimension(input.service, 128);
    const rows = input.entries.map((entry) => {
      const level = normalizeLogLevel(entry.level);
      const message = truncate(entry.message, 8192);
      const eventName = sanitizeDimension(entry.eventName ?? '', 128);
      const errorClass = sanitizeDimension(entry.errorClass ?? '', 128);
      this.vlg?.push({
        _time: toIsoTs(entry.ts),
        _msg: message,
        stream: 'structured_logs',
        service,
        level,
        event: eventName || undefined,
        traceId: entry.traceId || undefined,
        jobId: entry.jobId || undefined,
        botFriendCode: entry.botFriendCode || undefined,
        errorName: errorClass || undefined,
      });
      return {
        ts: toClickHouseTs(entry.ts),
        environment: this.environment,
        service,
        instance: sanitizeDimension(
          entry.workerId ?? input.workerId ?? '',
          256,
        ),
        level,
        message,
        traceId: entry.traceId ?? '',
        requestId: entry.requestId ?? '',
        jobId: entry.jobId ?? '',
        workerKind: sanitizeDimension(input.workerKind ?? '', 64),
        workerId: sanitizeDimension(
          entry.workerId ?? input.workerId ?? '',
          256,
        ),
        botFriendCode: entry.botFriendCode ?? '',
        eventName,
        errorClass,
        attrs: normalizeAttrs(entry.attrs),
      };
    });
    this.clickhouse.insert('structured_logs', rows);
    return { accepted: rows.length };
  }

  recordExternalApiCalls(input: {
    jobId?: string;
    workerKind?: string;
    workerId?: string;
    calls: ExternalApiCallEntry[];
  }): { accepted: number } {
    const rows = input.calls.map((call) =>
      this.mapExternalApiCall(input, call),
    );
    this.clickhouse.insert('external_api_calls', rows);
    return { accepted: rows.length };
  }

  private mapExternalApiCall(
    input: {
      jobId?: string;
      workerKind?: string;
      workerId?: string;
    },
    call: ExternalApiCallEntry,
  ): Record<string, unknown> {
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
      target,
      urlGroup,
      status,
      durationMs,
      jobId,
      errorClass,
    });

    return {
      ts: toClickHouseTs(call.ts),
      traceId: call.traceId ?? '',
      environment: this.environment,
      jobId,
      workerKind,
      workerId: sanitizeDimension(call.workerId ?? input.workerId ?? '', 256),
      botFriendCode: call.botFriendCode ?? '',
      target,
      apiGroup: sanitizeDimension(call.apiGroup, 128),
      method: sanitizeDimension(call.method.toUpperCase(), 16),
      urlGroup,
      statusCode: status,
      statusClass: statusClass(status),
      durationMs,
      bodySize: toUInt(call.bodySize),
      bodyHash: call.bodyHash ?? '',
      artifactKey: call.artifactKey ?? '',
      errorClass,
      attrs: normalizeAttrs(call.attrs),
    };
  }

  private shipAbnormalExternalCall(input: {
    call: ExternalApiCallEntry;
    workerKind: string;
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
      Boolean(errorClass);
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
      botFriendCode: call.botFriendCode || undefined,
      errorCode: String(status),
      errorName: errorClass || undefined,
      durationMs,
    });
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
      botFriendCode: event.botFriendCode || undefined,
      errorName: errorClass || undefined,
      durationMs: durationMs > 0 ? durationMs : undefined,
    });
    this.clickhouse.insert('job_timeline_events', [
      {
        ts: toClickHouseTs(event.ts),
        environment: this.environment,
        jobId: event.jobId,
        jobKind: event.jobKind,
        jobType,
        eventName,
        fromStatus: sanitizeDimension(event.fromStatus ?? '', 64),
        toStatus: sanitizeDimension(event.toStatus ?? '', 64),
        fromStage: sanitizeDimension(event.fromStage ?? '', 64),
        toStage: sanitizeDimension(event.toStage ?? '', 64),
        workerId: sanitizeDimension(event.workerId ?? '', 256),
        botFriendCode: event.botFriendCode ?? '',
        durationMs,
        errorClass,
        message,
        attrs: normalizeAttrs(event.attrs),
      },
    ]);
  }

  private fanOutRumEvent(
    event: RumEvent,
    route: string,
    friendCode: string,
  ): void {
    this.metrics?.recordRumTimings({
      route,
      ttfbMs: event.ttfbMs,
      fcpMs: event.fcpMs,
      lcpMs: event.lcpMs,
      inpMs: event.inpMs,
      apiWaitMs: event.apiWaitMs,
    });
    if (event.jsError && event.errorName !== 'AbortError') {
      this.metrics?.recordRumJsError(route, event.errorName, event.appVersion);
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
      });
    }
    if (event.networkError) {
      this.metrics?.recordRumNetworkError(route, event.errorName);
    }
    if (friendCode) {
      this.dau?.recordActiveUser('site', friendCode);
    }
  }

  private fanOutAnalyticsEvent(
    event: AnalyticsEvent,
    friendCode: string,
  ): void {
    const actorKey =
      friendCode || (event.sessionId ? `anon:${event.sessionId}` : null);
    if (event.eventName === 'page_view') {
      if (this.dau) {
        this.dau.recordPageView(
          event.routeTemplate ?? '/',
          actorKey,
          event.displayMode,
        );
      } else {
        this.metrics?.incPageView(
          event.routeTemplate ?? '/',
          event.displayMode,
        );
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
}

function toClickHouseTs(input?: Date | string): string {
  const date =
    input instanceof Date ? input : input ? new Date(input) : new Date();
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(safeDate);
  const get = (type: string) =>
    parts.find((part) => part.type === type)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get(
    'minute',
  )}:${get('second')}.${safeDate.getMilliseconds().toString().padStart(3, '0')}`;
}

function statusClass(statusCode: number): string {
  if (!Number.isFinite(statusCode) || statusCode <= 0) {
    return 'unknown';
  }
  return `${Math.floor(statusCode / 100)}xx`;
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

function normalizeAttrs(input: unknown): Record<string, string> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return {};
  }
  const attrs: Record<string, string> = {};
  let bytes = 0;
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (!/^[a-zA-Z0-9_.:-]{1,128}$/.test(key)) {
      continue;
    }
    const normalized = stringifyAttr(value);
    const nextBytes = Buffer.byteLength(key) + Buffer.byteLength(normalized);
    if (bytes + nextBytes > ATTRS_MAX_BYTES) {
      break;
    }
    attrs[key] = normalized;
    bytes += nextBytes;
  }
  return attrs;
}

function stringifyAttr(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'string') {
    return truncate(value, 1024);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return truncate(JSON.stringify(value), 1024);
}
