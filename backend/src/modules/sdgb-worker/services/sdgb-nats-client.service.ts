import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  connect,
  ErrorCode,
  headers as createNatsHeaders,
  NatsError,
  type ConnectionOptions,
  type Msg,
  type MsgHdrs,
  type NatsConnection,
  type Subscription,
} from 'nats';

export type SdgbTransportMode = 'legacy' | 'nats';

export interface SdgbNatsRequestOptions {
  timeoutMs?: number;
  traceId?: string;
  idempotencyKey?: string;
  headers?: Record<string, string>;
}

export interface SdgbNatsReply {
  data: Uint8Array;
  headers?: MsgHdrs;
  subject: string;
}

export type SdgbNatsMsgHandler = (
  msg: Msg,
) => Promise<Uint8Array | void> | Uint8Array | void;

export interface SdgbNatsStatusView {
  transport: SdgbTransportMode;
  enabled: boolean;
  connected: boolean;
  server: string | null;
  reconnectCount: number;
  lastError: string | null;
  subscribedSubjects: string[];
}

export class SdgbNatsNoRespondersError extends Error {
  readonly subject: string;

  constructor(subject: string, cause?: unknown) {
    super(`NATS no responders for subject ${subject}`);
    this.name = 'SdgbNatsNoRespondersError';
    this.subject = subject;
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

export class SdgbNatsTimeoutError extends Error {
  readonly subject: string;
  readonly timeoutMs: number;

  constructor(subject: string, timeoutMs: number, cause?: unknown) {
    super(`NATS request to ${subject} timed out after ${timeoutMs}ms`);
    this.name = 'SdgbNatsTimeoutError';
    this.subject = subject;
    this.timeoutMs = timeoutMs;
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

interface PendingQueueSubscription {
  subject: string;
  queue: string;
  handler: SdgbNatsMsgHandler;
}

const DEFAULT_NATS_URL = 'nats://127.0.0.1:4222';
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const RETRY_CONNECT_INTERVAL_MS = 3_000;
const DRAIN_TIMEOUT_MS = 5_000;

export function parseSdgbTransportMode(
  raw: string | undefined | null,
): SdgbTransportMode {
  return raw?.trim().toLowerCase() === 'nats' ? 'nats' : 'legacy';
}

@Injectable()
export class SdgbNatsClientService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SdgbNatsClientService.name);
  private readonly transportMode: SdgbTransportMode;
  private readonly servers: string[];
  private readonly connectOptions: ConnectionOptions;
  private connection: NatsConnection | null = null;
  private connectPromise: Promise<NatsConnection> | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private destroyed = false;
  private reconnectCount = 0;
  private lastError: string | null = null;
  private readonly pendingQueueSubs: PendingQueueSubscription[] = [];
  private readonly activeSubs: Subscription[] = [];

  constructor(private readonly config: ConfigService) {
    this.transportMode = parseSdgbTransportMode(
      config.get<string>('SDGB_TRANSPORT', 'legacy'),
    );
    const rawUrl = config.get<string>('NATS_URL', DEFAULT_NATS_URL);
    this.servers = rawUrl
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (this.servers.length === 0) {
      this.servers = [DEFAULT_NATS_URL];
    }
    this.connectOptions = this.buildConnectionOptions(config, this.servers);
  }

  getTransportMode(): SdgbTransportMode {
    return this.transportMode;
  }

  isNatsEnabled(): boolean {
    return this.transportMode === 'nats';
  }

  isConnected(): boolean {
    return this.connection !== null && !this.connection.isClosed();
  }

  async onModuleInit(): Promise<void> {
    if (!this.isNatsEnabled()) {
      return;
    }
    try {
      await this.ensureConnected();
    } catch (err) {
      const msg = errorMessage(err);
      this.lastError = msg;
      this.logger.warn(
        `Initial NATS connect to ${this.servers.join(',')} failed (${msg}); will retry in background`,
      );
      this.scheduleConnectRetry();
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.destroyed = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const nc = this.connection;
    this.connection = null;
    this.activeSubs.length = 0;
    if (!nc || nc.isClosed()) {
      return;
    }
    try {
      await Promise.race([
        nc.drain(),
        new Promise<void>((resolve) => setTimeout(resolve, DRAIN_TIMEOUT_MS)),
      ]);
      if (!nc.isClosed()) {
        await nc.close();
      }
    } catch (err) {
      this.logger.warn(`Error draining NATS connection: ${errorMessage(err)}`);
      await nc.close().catch(() => undefined);
    }
  }

  async request(
    subject: string,
    data: Uint8Array,
    opts: SdgbNatsRequestOptions = {},
  ): Promise<SdgbNatsReply> {
    const nc = await this.ensureConnected();
    const timeoutMs = opts.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const hdrs = createNatsHeaders();
    hdrs.set('X-Trace-Id', opts.traceId ?? randomUUID());
    if (opts.idempotencyKey) {
      hdrs.set('X-Idempotency-Key', opts.idempotencyKey);
    }
    if (opts.headers) {
      for (const [key, value] of Object.entries(opts.headers)) {
        hdrs.set(key, value);
      }
    }

    try {
      const reply = await nc.request(subject, data, {
        timeout: timeoutMs,
        headers: hdrs,
      });
      return {
        data: reply.data,
        headers: reply.headers,
        subject: reply.subject,
      };
    } catch (err) {
      if (isNatsNoResponders(err)) {
        throw new SdgbNatsNoRespondersError(subject, err);
      }
      if (isNatsTimeout(err)) {
        throw new SdgbNatsTimeoutError(subject, timeoutMs, err);
      }
      throw err;
    }
  }

  queueSubscribe(
    subject: string,
    queue: string,
    handler: SdgbNatsMsgHandler,
  ): Subscription | null {
    const entry: PendingQueueSubscription = { subject, queue, handler };
    this.pendingQueueSubs.push(entry);
    if (!this.isConnected()) {
      return null;
    }
    return this.attachQueueSubscription(this.connection!, entry);
  }

  async subscribe(
    subject: string,
    handler: (msg: Msg) => void | Promise<void>,
  ): Promise<Subscription> {
    const nc = await this.ensureConnected();
    const sub = nc.subscribe(subject);
    void this.pumpSubscription(sub, async (msg) => {
      await handler(msg);
    });
    return sub;
  }

  getStatus(): SdgbNatsStatusView {
    return {
      transport: this.transportMode,
      enabled: this.isNatsEnabled(),
      connected: this.isConnected(),
      server: this.connection?.getServer() ?? null,
      reconnectCount: this.reconnectCount,
      lastError: this.lastError,
      subscribedSubjects: this.pendingQueueSubs.map(
        (sub) => `${sub.subject} (queue=${sub.queue})`,
      ),
    };
  }

  private async ensureConnected(): Promise<NatsConnection> {
    if (this.connection && !this.connection.isClosed()) {
      return this.connection;
    }
    if (this.destroyed) {
      throw new Error('SdgbNatsClientService has been destroyed');
    }
    if (!this.connectPromise) {
      this.connectPromise = this.connectNow().finally(() => {
        this.connectPromise = null;
      });
    }
    return this.connectPromise;
  }

  private async connectNow(): Promise<NatsConnection> {
    const nc = await connect(this.connectOptions);
    if (this.destroyed) {
      await nc.close().catch(() => undefined);
      throw new Error('SdgbNatsClientService destroyed during connect');
    }
    this.connection = nc;
    this.lastError = null;
    this.logger.log(`Connected to NATS at ${nc.getServer()}`);
    this.monitorConnectionStatus(nc);
    this.attachAllPendingSubscriptions(nc);
    return nc;
  }

  private scheduleConnectRetry(): void {
    if (this.destroyed || this.retryTimer || this.isConnected()) {
      return;
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.destroyed || this.isConnected()) {
        return;
      }
      this.ensureConnected().catch((err) => {
        this.lastError = errorMessage(err);
        this.scheduleConnectRetry();
      });
    }, RETRY_CONNECT_INTERVAL_MS);
  }

  private monitorConnectionStatus(nc: NatsConnection): void {
    void (async () => {
      for await (const status of nc.status()) {
        const type = String(status.type);
        const detail = formatStatusData(status.data);
        if (type === 'reconnect') {
          this.reconnectCount += 1;
          this.lastError = null;
          this.logger.log(`Reconnected to NATS (${detail})`);
        } else if (type === 'disconnect') {
          this.logger.warn(`Disconnected from NATS (${detail})`);
        } else if (type === 'error') {
          this.lastError = detail;
          this.logger.warn(`NATS error status: ${detail}`);
        }
      }
    })();
  }

  private attachAllPendingSubscriptions(nc: NatsConnection): void {
    for (const entry of this.pendingQueueSubs) {
      this.attachQueueSubscription(nc, entry);
    }
  }

  private attachQueueSubscription(
    nc: NatsConnection,
    entry: PendingQueueSubscription,
  ): Subscription {
    const sub = nc.subscribe(entry.subject, { queue: entry.queue });
    this.activeSubs.push(sub);
    this.logger.log(
      `Subscribed NATS queue handler subject=${entry.subject} queue=${entry.queue}`,
    );
    void this.pumpSubscription(sub, async (msg) => {
      const response = await entry.handler(msg);
      if (response !== undefined && msg.reply) {
        msg.respond(response);
      }
    });
    return sub;
  }

  private async pumpSubscription(
    sub: Subscription,
    handler: (msg: Msg) => Promise<void>,
  ): Promise<void> {
    for await (const msg of sub) {
      void handler(msg).catch((err) => {
        this.logger.error(
          `NATS handler error on ${msg.subject}: ${errorMessage(err)}`,
        );
      });
    }
  }

  private buildConnectionOptions(
    config: ConfigService,
    servers: string[],
  ): ConnectionOptions {
    const opts: ConnectionOptions = {
      servers,
      name: config.get<string>('NATS_NAME', 'maimai-score-hub-backend'),
      timeout: positiveInt(config, 'NATS_CONNECT_TIMEOUT_MS', 5_000),
      reconnect: true,
      maxReconnectAttempts: -1,
      reconnectTimeWait: 1_000,
    };

    const token = config.get<string>('NATS_TOKEN');
    if (token) {
      opts.token = token;
    }
    const user = config.get<string>('NATS_USER');
    const pass = config.get<string>('NATS_PASS');
    if (user) {
      opts.user = user;
    }
    if (pass) {
      opts.pass = pass;
    }

    const tlsEnabled =
      config.get<string>('NATS_TLS_ENABLED', 'false').toLowerCase() === 'true';
    const caFile = config.get<string>('NATS_TLS_CA_FILE');
    const certFile = config.get<string>('NATS_TLS_CERT_FILE');
    const keyFile = config.get<string>('NATS_TLS_KEY_FILE');
    const servername = config.get<string>('NATS_TLS_SERVERNAME');
    if (tlsEnabled || caFile || certFile || keyFile || servername) {
      const tlsOpts: ConnectionOptions['tls'] & { servername?: string } = {
        ...(caFile ? { ca: readFileSync(caFile, 'utf8') } : {}),
        ...(certFile ? { cert: readFileSync(certFile, 'utf8') } : {}),
        ...(keyFile ? { key: readFileSync(keyFile, 'utf8') } : {}),
        ...(servername ? { servername } : {}),
      };
      opts.tls = tlsOpts;
    }
    return opts;
  }
}

export function isNatsNoResponders(err: unknown): boolean {
  if (err instanceof SdgbNatsNoRespondersError) {
    return true;
  }
  const expected = String(ErrorCode.NoResponders);
  if (err instanceof NatsError) {
    return String(err.code) === expected || String(err.code) === '503';
  }
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return code === expected || code === '503';
  }
  return false;
}

export function isNatsTimeout(err: unknown): boolean {
  if (err instanceof SdgbNatsTimeoutError) {
    return true;
  }
  const expected = String(ErrorCode.Timeout);
  if (err instanceof NatsError) {
    return String(err.code) === expected || String(err.code) === 'TIMEOUT';
  }
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return code === expected || code === 'TIMEOUT';
  }
  return false;
}

function formatStatusData(data: unknown): string {
  if (typeof data === 'string') {
    return data;
  }
  if (typeof data === 'number' || typeof data === 'boolean') {
    return String(data);
  }
  try {
    return JSON.stringify(data);
  } catch {
    return 'unknown';
  }
}

function positiveInt(
  config: ConfigService,
  key: string,
  fallback: number,
): number {
  const raw = Number(config.get<string | number>(key));
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
