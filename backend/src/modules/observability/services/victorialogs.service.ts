import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { getPositiveInt } from './observability-env';

export type VictoriaLogsStream =
  | 'frontend_js_error'
  | 'frontend_network_error'
  | 'structured_logs'
  | 'external_api_calls'
  | 'job_timeline';

export interface VictoriaLogRecord {
  _time?: string;
  _msg: string;
  stream: VictoriaLogsStream;
  service: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  event?: string;
  traceId?: string;
  requestId?: string;
  jobId?: string;
  workerKind?: string;
  workerId?: string;
  instance?: string;
  friendCode?: string;
  botFriendCode?: string;
  route?: string;
  errorName?: string;
  errorCode?: string;
  errorMessage?: string;
  errorStack?: string;
  appVersion?: string;
  artifactKey?: string;
  fromStatus?: string;
  toStatus?: string;
  fromStage?: string;
  toStage?: string;
  durationMs?: number;
  browser?: string;
  browserVersion?: string;
  chromiumVersion?: string;
  os?: string;
  osVersion?: string;
  deviceModel?: string;
  isWebView?: boolean;
  appClientVersion?: string;
  userAgent?: string;
  source?: string;
  reason?: string;
  cdnHost?: string;
  fallbackPath?: string;
  cdnStatus?: string;
  fallbackStatus?: string;
  fallbackOk?: boolean;
  online?: boolean;
  [extra: string]: unknown;
}

export interface VictoriaLogsStatus {
  enabled: boolean;
  urlConfigured: boolean;
  buffered: number;
  sent: number;
  dropped: number;
  lastFlushAt: string | null;
  lastError: string | null;
}

const DEFAULT_FLUSH_INTERVAL_MS = 2_000;
const DEFAULT_MAX_BATCH = 200;
const DEFAULT_MAX_BUFFERED = 10_000;
const REQUEST_TIMEOUT_MS = 5_000;

@Injectable()
export class VictoriaLogsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(VictoriaLogsService.name);
  private readonly enabled: boolean;
  private readonly baseUrl: string | null;
  private readonly endpoint: string | null;
  private readonly token: string | null;
  private readonly flushIntervalMs: number;
  private readonly maxBatch: number;
  private readonly maxBuffered: number;
  private readonly buffer: string[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private flushing = false;
  private sent = 0;
  private dropped = 0;
  private lastFlushAt: string | null = null;
  private lastError: string | null = null;

  constructor(config: ConfigService) {
    const rawUrl = config.get<string>('VLG_LOGS_URL')?.trim() || '';
    const vlgFlag = config.get<string>('OBSERVABILITY_VLG_ENABLED');
    const flagEnabled =
      vlgFlag === undefined || vlgFlag === null || vlgFlag === ''
        ? true
        : !['0', 'false', 'no', 'off'].includes(vlgFlag.trim().toLowerCase());
    this.baseUrl = rawUrl ? extractBaseUrl(rawUrl) : null;
    this.endpoint = rawUrl ? buildJsonLineEndpoint(rawUrl) : null;
    this.token = config.get<string>('VLG_LOGS_TOKEN')?.trim() || null;
    this.enabled = flagEnabled && Boolean(this.endpoint);
    this.flushIntervalMs = getPositiveInt(
      config,
      'VLG_LOGS_FLUSH_INTERVAL_MS',
      DEFAULT_FLUSH_INTERVAL_MS,
    );
    this.maxBatch = getPositiveInt(
      config,
      'VLG_LOGS_MAX_BATCH',
      DEFAULT_MAX_BATCH,
    );
    this.maxBuffered = getPositiveInt(
      config,
      'VLG_LOGS_MAX_BUFFERED',
      DEFAULT_MAX_BUFFERED,
    );
  }

  onModuleInit(): void {
    if (!this.enabled) {
      return;
    }
    this.flushTimer = setInterval(() => {
      void this.flush();
    }, this.flushIntervalMs);
    this.flushTimer.unref?.();
    this.logger.log('VictoriaLogs JSONLine shipping enabled');
  }

  async onModuleDestroy(): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    await this.flush();
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  push(record: VictoriaLogRecord): void {
    if (!this.enabled || shouldDropNoise(record)) {
      return;
    }
    if (this.buffer.length >= this.maxBuffered) {
      this.dropped += 1;
      return;
    }
    const payload: Record<string, unknown> = {
      _time: record._time || new Date().toISOString(),
      _msg: truncate(record._msg || record.event || record.stream, 4096),
      stream: record.stream,
      service: record.service || 'backend',
      level: record.level || 'info',
    };
    copyOptionalString(payload, 'event', record.event, 128);
    copyOptionalString(payload, 'traceId', record.traceId, 128);
    copyOptionalString(payload, 'requestId', record.requestId, 128);
    copyOptionalString(payload, 'jobId', record.jobId, 128);
    copyOptionalString(payload, 'workerKind', record.workerKind, 64);
    copyOptionalString(payload, 'workerId', record.workerId, 256);
    copyOptionalString(payload, 'instance', record.instance, 256);
    copyOptionalString(payload, 'friendCode', record.friendCode, 64);
    copyOptionalString(payload, 'botFriendCode', record.botFriendCode, 64);
    copyOptionalString(payload, 'route', record.route, 256);
    copyOptionalString(payload, 'errorName', record.errorName, 128);
    copyOptionalString(payload, 'errorCode', record.errorCode, 128);
    copyOptionalString(payload, 'errorMessage', record.errorMessage, 512);
    copyOptionalString(payload, 'errorStack', record.errorStack, 2000);
    copyOptionalString(payload, 'appVersion', record.appVersion, 64);
    copyOptionalString(payload, 'artifactKey', record.artifactKey, 512);
    copyOptionalString(payload, 'fromStatus', record.fromStatus, 64);
    copyOptionalString(payload, 'toStatus', record.toStatus, 64);
    copyOptionalString(payload, 'fromStage', record.fromStage, 64);
    copyOptionalString(payload, 'toStage', record.toStage, 64);
    copyOptionalString(payload, 'browser', record.browser, 32);
    copyOptionalString(payload, 'browserVersion', record.browserVersion, 64);
    copyOptionalString(payload, 'chromiumVersion', record.chromiumVersion, 16);
    copyOptionalString(payload, 'os', record.os, 32);
    copyOptionalString(payload, 'osVersion', record.osVersion, 32);
    copyOptionalString(payload, 'deviceModel', record.deviceModel, 64);
    copyOptionalString(
      payload,
      'appClientVersion',
      record.appClientVersion,
      64,
    );
    copyOptionalString(payload, 'userAgent', record.userAgent, 512);
    copyOptionalString(payload, 'source', record.source, 64);
    copyOptionalString(payload, 'reason', record.reason, 64);
    copyOptionalString(payload, 'cdnHost', record.cdnHost, 128);
    copyOptionalString(payload, 'fallbackPath', record.fallbackPath, 256);
    copyOptionalString(payload, 'cdnStatus', record.cdnStatus, 16);
    copyOptionalString(payload, 'fallbackStatus', record.fallbackStatus, 16);
    if (typeof record.isWebView === 'boolean') {
      payload.isWebView = record.isWebView;
    }
    if (typeof record.fallbackOk === 'boolean') {
      payload.fallbackOk = record.fallbackOk;
    }
    if (typeof record.online === 'boolean') {
      payload.online = record.online;
    }
    if (
      typeof record.durationMs === 'number' &&
      Number.isFinite(record.durationMs)
    ) {
      payload.durationMs = Math.max(0, Math.round(record.durationMs));
    }
    this.buffer.push(JSON.stringify(payload));
    if (this.buffer.length >= this.maxBatch) {
      void this.flush();
    }
  }

  async flush(): Promise<void> {
    if (
      !this.enabled ||
      !this.endpoint ||
      this.flushing ||
      !this.buffer.length
    ) {
      return;
    }
    this.flushing = true;
    try {
      while (this.buffer.length > 0) {
        const batch = this.buffer.splice(0, this.maxBatch);
        await this.sendBatch(batch);
      }
    } finally {
      this.flushing = false;
    }
  }

  getStatus(): VictoriaLogsStatus {
    return {
      enabled: this.enabled,
      urlConfigured: Boolean(this.endpoint),
      buffered: this.buffer.length,
      sent: this.sent,
      dropped: this.dropped,
      lastFlushAt: this.lastFlushAt,
      lastError: this.lastError,
    };
  }

  async ping(): Promise<{ ok: boolean; error?: string }> {
    if (!this.enabled || !this.baseUrl) {
      return { ok: false, error: 'VictoriaLogs is disabled' };
    }
    try {
      const headers: Record<string, string> = {};
      if (this.token) {
        headers.authorization = `Bearer ${this.token}`;
      }
      const response = await fetch(`${this.baseUrl}/health`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        return { ok: false, error: `HTTP ${response.status}` };
      }
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async queryLogs(
    logsql: string,
    limit = 500,
  ): Promise<Array<Record<string, unknown>>> {
    if (!this.enabled || !this.baseUrl || !logsql.trim()) {
      return [];
    }
    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
    };
    if (this.token) {
      headers.authorization = `Bearer ${this.token}`;
    }
    const clampedLimit = Math.min(2000, Math.max(1, Math.floor(limit) || 500));
    const body = new URLSearchParams({
      query: logsql,
      limit: String(clampedLimit),
    });
    try {
      const response = await fetch(`${this.baseUrl}/select/logsql/query`, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        this.logger.warn(`VictoriaLogs query failed: HTTP ${response.status}`);
        return [];
      }
      const text = await response.text();
      return parseNdjsonLines(text);
    } catch (err) {
      this.logger.warn(
        `VictoriaLogs query error: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  private async sendBatch(lines: string[]): Promise<void> {
    if (!this.endpoint || lines.length === 0) {
      return;
    }
    const headers: Record<string, string> = {
      'content-type': 'application/stream+json',
    };
    if (this.token) {
      headers.authorization = `Bearer ${this.token}`;
    }
    try {
      const response = await fetch(this.endpoint, {
        method: 'POST',
        headers,
        body: `${lines.join('\n')}\n`,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
      }
      this.sent += lines.length;
      this.lastFlushAt = new Date().toISOString();
      this.lastError = null;
    } catch (err) {
      this.dropped += lines.length;
      this.lastError = err instanceof Error ? err.message : String(err);
    }
  }
}

function extractBaseUrl(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return null;
  }
}

function parseNdjsonLines(text: string): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rows.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Ignore malformed NDJSON line
    }
  }
  return rows;
}

function buildJsonLineEndpoint(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    if (!url.searchParams.has('_stream_fields')) {
      url.searchParams.set('_stream_fields', 'stream,service,level');
    }
    if (!url.searchParams.has('_time_field')) {
      url.searchParams.set('_time_field', '_time');
    }
    if (!url.searchParams.has('_msg_field')) {
      url.searchParams.set('_msg_field', '_msg');
    }
    return url.toString();
  } catch {
    return rawUrl;
  }
}

export function shouldDropNoise(record: VictoriaLogRecord): boolean {
  // Never ship routine 200 OK healthchecks or metrics scrapes.
  if (
    record.level === 'info' &&
    record.route &&
    (record.route.endsWith('/health') ||
      record.route.includes('/internal/metrics'))
  ) {
    return true;
  }
  // Never ship successful routine get_rival_hash / get_user_map probes.
  if (
    record.level === 'info' &&
    (record.event === 'get_rival_hash' || record.event === 'get_user_map') &&
    !record.errorCode &&
    !record.errorName
  ) {
    return true;
  }
  // Drop debug-level structured logs from VictoriaLogs to preserve 30d disk budget.
  if (record.stream === 'structured_logs' && record.level === 'debug') {
    return true;
  }
  // Avoid self-referential VictoriaLogs warnings.
  if (
    record.stream === 'structured_logs' &&
    record.event === 'VictoriaLogsService'
  ) {
    return true;
  }
  return false;
}

function copyOptionalString(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
  maxLength: number,
): void {
  if (typeof value === 'string' && value.trim().length > 0) {
    target[key] = truncate(value.trim(), maxLength);
  }
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}
