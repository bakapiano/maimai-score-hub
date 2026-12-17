import {
  BadGatewayException,
  GatewayTimeoutException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  OcrBatchRecognitionResponseSchema,
  OcrRecognitionItemSchema,
  type OcrBatchRecognitionResponse,
  type OcrJobCreatedResponse,
  type OcrJobDetailResponse,
  type OcrJobStatus,
  type OcrRecognitionItem,
} from '@maimai-score-hub/shared';
import { StringCodec, type Msg, type ObjectStore } from 'nats';
import { randomUUID } from 'node:crypto';

import { RedisService } from '../../../common/redis/redis.service';
import { MetricsService } from '../../observability/services/metrics.service';
import { SdgbNatsClientService } from '../../sdgb-worker/services/sdgb-nats-client.service';
import {
  OCR_HEARTBEAT_QUEUE_GROUP,
  OCR_IMAGE_BUCKET,
  OCR_JETSTREAM_STREAM,
  OCR_RECOGNIZE_SUBJECT,
  OCR_RESULT_ITEM_SUBJECT,
  OCR_RESULT_QUEUE_GROUP,
  OCR_WORKER_HEARTBEAT_SUBJECT,
  OCR_WORKER_PING_SUBJECT,
  buildOcrObjectStoreConfig,
  buildOcrStreamConfig,
  isNatsNotFoundError,
  type OcrJobDispatchMessage,
  type OcrResultItemMessage,
  type OcrWorkerHeartbeatMessage,
} from '../ocr.queue';

type OcrTransport = 'auto' | 'nats' | 'http';

interface StoredJobMeta {
  jobId: string;
  userId: string;
  totalImages: number;
  transport: 'nats' | 'http';
  createdAt: string;
  recordMetrics: boolean;
}

const sc = StringCodec();
const DEFAULT_JOB_TTL_SECONDS = 1_800;
const DEFAULT_HEARTBEAT_TTL_SECONDS = 35;
const WORKER_PING_TIMEOUT_MS = 1_500;
const SYNC_POLL_INTERVAL_MS = 250;

const RECORD_RESULT_LUA = [
  "local meta = redis.call('HGET', KEYS[1], 'meta')",
  "if not meta then return {'missing', ''} end",
  "redis.call('HSET', KEYS[1], 'item:' .. ARGV[1], ARGV[2], 'workerId', ARGV[3], 'updatedAt', ARGV[4])",
  'local total = tonumber(ARGV[5])',
  'local done = 0',
  'for i = 0, total - 1 do',
  "  if redis.call('HEXISTS', KEYS[1], 'item:' .. tostring(i)) == 1 then done = done + 1 end",
  'end',
  'local status = "progress"',
  "if done >= total and redis.call('HEXISTS', KEYS[1], 'finalized') == 0 then",
  "  redis.call('HSET', KEYS[1], 'finalized', '1', 'completedAt', ARGV[4])",
  '  status = "completed"',
  'end',
  "redis.call('EXPIRE', KEYS[1], tonumber(ARGV[6]))",
  'return {status, meta}',
].join('\n');

const MARK_FAILED_LUA = [
  "local meta = redis.call('HGET', KEYS[1], 'meta')",
  "if not meta then return {'missing', ''} end",
  "if redis.call('HEXISTS', KEYS[1], 'finalized') == 1 then return {'already', meta} end",
  "redis.call('HSET', KEYS[1], 'finalized', '1', 'error', ARGV[1], 'updatedAt', ARGV[2], 'completedAt', ARGV[2])",
  "redis.call('EXPIRE', KEYS[1], tonumber(ARGV[3]))",
  "return {'failed', meta}",
].join('\n');

@Injectable()
export class OcrService implements OnModuleInit {
  private readonly logger = new Logger(OcrService.name);
  private readonly apiUrl: string;
  private readonly hasHttpFallback: boolean;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly transport: OcrTransport;
  private readonly jobTtlSeconds: number;
  private readonly heartbeatTtlSeconds: number;
  private streamReady = false;
  private objectStore: ObjectStore | null = null;
  private ensureResourcesPromise: Promise<ObjectStore> | null = null;

  constructor(
    config: ConfigService,
    @Optional() private readonly natsClient?: SdgbNatsClientService,
    @Optional() private readonly redis?: RedisService,
    @Optional() private readonly metrics?: MetricsService,
  ) {
    const rawBaseUrl = config.get<string>(
      'OCR_API_URL',
      'http://127.0.0.1:19100',
    );
    this.hasHttpFallback = Boolean(rawBaseUrl.trim());
    this.apiUrl = new URL(
      'v1/recognize',
      `${(rawBaseUrl.trim() || 'http://127.0.0.1:19100').replace(/\/+$/, '')}/`,
    ).toString();
    this.token = config.get<string>('OCR_API_TOKEN', '').trim();
    this.timeoutMs = parsePositiveInt(
      config.get<string>('OCR_API_TIMEOUT_MS', '180000'),
      180_000,
    );
    this.transport = parseTransport(config.get<string>('OCR_TRANSPORT'));
    this.jobTtlSeconds = parsePositiveInt(
      config.get<string>(
        'OCR_JOB_TTL_SECONDS',
        String(DEFAULT_JOB_TTL_SECONDS),
      ),
      DEFAULT_JOB_TTL_SECONDS,
    );
    this.heartbeatTtlSeconds = parsePositiveInt(
      config.get<string>(
        'OCR_WORKER_HEARTBEAT_TTL_SECONDS',
        String(DEFAULT_HEARTBEAT_TTL_SECONDS),
      ),
      DEFAULT_HEARTBEAT_TTL_SECONDS,
    );
  }

  async onModuleInit(): Promise<void> {
    if (!this.natsClient || this.transport === 'http') {
      return;
    }
    this.natsClient.queueSubscribe(
      OCR_RESULT_ITEM_SUBJECT,
      OCR_RESULT_QUEUE_GROUP,
      (msg) => this.handleResultItemMessage(msg),
    );
    this.natsClient.queueSubscribe(
      OCR_WORKER_HEARTBEAT_SUBJECT,
      OCR_HEARTBEAT_QUEUE_GROUP,
      (msg) => this.handleHeartbeatMessage(msg),
    );
    try {
      await this.ensureNatsResources();
    } catch (error) {
      this.logger.warn(
        `Failed to initialize OCR NATS resources on startup (will retry on demand): ${errorMessage(error)}`,
      );
    }
  }

  async createJob(
    userId: string,
    files: readonly Express.Multer.File[],
    options?: { recordMetrics?: boolean },
  ): Promise<OcrJobCreatedResponse> {
    const recordMetrics = options?.recordMetrics ?? true;
    const selectedTransport = await this.resolveJobTransport();
    if (selectedTransport === 'nats') {
      return this.createNatsJob(userId, files, recordMetrics);
    }
    return this.createHttpJob(userId, files, recordMetrics);
  }

  async getJob(userId: string, jobId: string): Promise<OcrJobDetailResponse> {
    if (!this.redis) {
      throw new ServiceUnavailableException('OCR job storage is unavailable');
    }
    const key = this.jobKey(jobId);
    const hash = await this.redis.hGetAll(key);
    if (!hash.meta) {
      throw new NotFoundException('OCR job not found');
    }
    const meta = JSON.parse(hash.meta) as StoredJobMeta;
    if (meta.userId !== userId) {
      throw new NotFoundException('OCR job not found');
    }

    const results = extractSortedItems(hash);
    const completedImages = results.length;
    let errorText: string | null = hash.error ?? null;
    let completedAt: string | null = hash.completedAt ?? null;
    let updatedAt = hash.updatedAt ?? meta.createdAt;
    let status = resolveJobStatus(
      meta,
      completedImages,
      errorText,
      completedAt,
      hash.workerId ?? null,
    );

    if (
      (status === 'queued' || status === 'processing') &&
      Date.now() - Date.parse(meta.createdAt) > this.timeoutMs
    ) {
      const timeoutMsg = 'OCR recognition timed out';
      await this.markJobFailed(jobId, timeoutMsg, 'GatewayTimeoutException');
      errorText = timeoutMsg;
      status = 'failed';
      updatedAt = new Date().toISOString();
      completedAt = updatedAt;
    }

    return {
      jobId: meta.jobId,
      status,
      totalImages: meta.totalImages,
      completedImages,
      results,
      error: errorText,
      workerId: hash.workerId ?? null,
      createdAt: meta.createdAt,
      updatedAt,
      completedAt,
    };
  }

  async recognize(
    files: readonly Express.Multer.File[],
    userId = 'sync',
  ): Promise<OcrBatchRecognitionResponse> {
    if (this.transport !== 'http' && this.natsClient && this.redis) {
      const online = await this.hasOnlineNatsWorker();
      if (online) {
        return this.recognizeViaNats(userId, files);
      }
      if (this.transport === 'nats') {
        throw new ServiceUnavailableException('OCR 服务当前离线，请稍后再试');
      }
    }
    return this.recognizeViaHttp(files);
  }

  async hasOnlineNatsWorker(): Promise<boolean> {
    if (!this.natsClient || !this.redis) {
      return false;
    }
    const keys = await this.redis.keys(this.redis.key('ocr:worker:*'));
    if (keys.length > 0) {
      return true;
    }
    if (!this.natsClient.isConnected()) {
      return false;
    }
    try {
      const reply = await this.natsClient.request(
        OCR_WORKER_PING_SUBJECT,
        sc.encode('{}'),
        { timeoutMs: WORKER_PING_TIMEOUT_MS },
      );
      const parsed = safeJsonParse<OcrWorkerHeartbeatMessage>(
        sc.decode(reply.data),
      );
      if (parsed?.workerId) {
        await this.recordWorkerHeartbeat(parsed);
        return true;
      }
      return true;
    } catch {
      return false;
    }
  }

  private async resolveJobTransport(): Promise<'nats' | 'http'> {
    if (this.transport === 'http') {
      return 'http';
    }
    const natsOnline = await this.hasOnlineNatsWorker();
    if (natsOnline) {
      return 'nats';
    }
    if (this.transport === 'nats') {
      throw new ServiceUnavailableException('OCR 服务当前离线，请稍后再试');
    }
    if (this.hasHttpFallback) {
      return 'http';
    }
    throw new ServiceUnavailableException('OCR 服务当前离线，请稍后再试');
  }

  private async createNatsJob(
    userId: string,
    files: readonly Express.Multer.File[],
    recordMetrics: boolean,
  ): Promise<OcrJobCreatedResponse> {
    if (!this.natsClient || !this.redis) {
      throw new ServiceUnavailableException(
        'OCR NATS transport is unavailable',
      );
    }
    const os = await this.ensureNatsResources();
    const nc = await this.natsClient.getConnection();
    const js = nc.jetstream();

    const jobId = randomUUID();
    const createdAt = new Date().toISOString();
    const meta: StoredJobMeta = {
      jobId,
      userId,
      totalImages: files.length,
      transport: 'nats',
      createdAt,
      recordMetrics,
    };

    const uploadedKeys: string[] = [];
    try {
      for (let index = 0; index < files.length; index += 1) {
        const file = files[index];
        const objectKey = `ocr/${jobId}/${index}`;
        await os.putBlob(
          { name: objectKey, description: file.originalname },
          new Uint8Array(file.buffer),
        );
        uploadedKeys.push(objectKey);
      }

      const key = this.jobKey(jobId);
      await this.redis.hSet(key, 'meta', JSON.stringify(meta));
      await this.redis.hSet(key, 'updatedAt', createdAt);
      await this.redis.expire(key, this.jobTtlSeconds);

      for (let index = 0; index < files.length; index += 1) {
        const file = files[index];
        const payload: OcrJobDispatchMessage = {
          jobId,
          index,
          totalImages: files.length,
          filename: file.originalname || `image-${index + 1}`,
          mimetype: file.mimetype || 'image/jpeg',
          objectKey: uploadedKeys[index],
          createdAt,
        };
        await js.publish(
          OCR_RECOGNIZE_SUBJECT,
          sc.encode(JSON.stringify(payload)),
          { msgID: `${jobId}:${index}` },
        );
      }
    } catch (error) {
      await this.cleanupObjects(os, uploadedKeys);
      await this.markJobFailed(
        jobId,
        `Failed to enqueue OCR job: ${errorMessage(error)}`,
        'ServiceUnavailableException',
      ).catch(() => undefined);
      throw new ServiceUnavailableException(
        `OCR queue unavailable: ${errorMessage(error)}`,
      );
    }

    return {
      jobId,
      status: 'queued',
      totalImages: files.length,
      completedImages: 0,
      createdAt,
    };
  }

  private async createHttpJob(
    userId: string,
    files: readonly Express.Multer.File[],
    recordMetrics: boolean,
  ): Promise<OcrJobCreatedResponse> {
    if (!this.redis) {
      throw new ServiceUnavailableException('OCR job storage is unavailable');
    }
    const jobId = randomUUID();
    const createdAt = new Date().toISOString();
    const meta: StoredJobMeta = {
      jobId,
      userId,
      totalImages: files.length,
      transport: 'http',
      createdAt,
      recordMetrics,
    };
    const key = this.jobKey(jobId);
    await this.redis.hSet(key, 'meta', JSON.stringify(meta));
    await this.redis.hSet(key, 'updatedAt', createdAt);
    await this.redis.expire(key, this.jobTtlSeconds);

    void this.runHttpFallbackJob(jobId, files);

    return {
      jobId,
      status: 'processing',
      totalImages: files.length,
      completedImages: 0,
      createdAt,
    };
  }

  private async runHttpFallbackJob(
    jobId: string,
    files: readonly Express.Multer.File[],
  ): Promise<void> {
    try {
      const response = await this.recognizeViaHttp(files);
      for (const item of response.results) {
        await this.persistResultItem({
          jobId,
          index: item.index,
          totalImages: files.length,
          workerId: 'http-fallback',
          item,
        });
      }
    } catch (error) {
      const errorClass = error instanceof Error ? error.name : 'UnknownError';
      await this.markJobFailed(jobId, errorMessage(error), errorClass);
    }
  }

  private async recognizeViaNats(
    userId: string,
    files: readonly Express.Multer.File[],
  ): Promise<OcrBatchRecognitionResponse> {
    const created = await this.createNatsJob(userId, files, false);
    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      const detail = await this.getJob(userId, created.jobId);
      if (detail.status === 'completed') {
        return { results: detail.results };
      }
      if (detail.status === 'failed') {
        if (detail.error?.toLowerCase().includes('timed out')) {
          throw new GatewayTimeoutException(detail.error);
        }
        throw new BadGatewayException(
          detail.error ?? 'OCR recognition job failed',
        );
      }
      await delay(SYNC_POLL_INTERVAL_MS);
    }
    throw new GatewayTimeoutException('OCR recognition timed out');
  }

  private async recognizeViaHttp(
    files: readonly Express.Multer.File[],
  ): Promise<OcrBatchRecognitionResponse> {
    const form = new FormData();
    for (const file of files) {
      const arrayBuffer = new ArrayBuffer(file.buffer.byteLength);
      new Uint8Array(arrayBuffer).set(file.buffer);
      form.append(
        'images',
        new Blob([arrayBuffer], { type: file.mimetype }),
        file.originalname,
      );
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await fetch(this.apiUrl, {
        method: 'POST',
        headers: this.token
          ? { Authorization: `Bearer ${this.token}` }
          : undefined,
        body: form,
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new GatewayTimeoutException('OCR recognition timed out');
      }
      throw new ServiceUnavailableException(
        `OCR service unavailable: ${errorMessage(error)}`,
      );
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    let payload: unknown;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      throw new BadGatewayException('OCR service returned invalid JSON');
    }
    if (!response.ok) {
      if ([400, 401, 413, 415, 429].includes(response.status)) {
        throw new HttpException(payload ?? { message: text }, response.status);
      }
      throw new BadGatewayException({
        message: 'OCR service request failed',
        upstreamStatus: response.status,
        upstream: payload,
      });
    }

    const parsed = OcrBatchRecognitionResponseSchema.safeParse(payload);
    if (!parsed.success) {
      throw new BadGatewayException({
        message: 'OCR service returned an invalid response',
        issues: parsed.error.issues,
      });
    }
    return parsed.data;
  }

  private async handleResultItemMessage(msg: Msg): Promise<Uint8Array> {
    const payload = safeJsonParse<OcrResultItemMessage>(sc.decode(msg.data));
    if (!payload?.jobId || typeof payload.index !== 'number') {
      return sc.encode(JSON.stringify({ ok: false, error: 'invalid payload' }));
    }
    const parsedItem = OcrRecognitionItemSchema.safeParse(payload.item);
    if (!parsedItem.success) {
      this.logger.warn(
        `Rejected invalid OCR result item for job=${payload.jobId} index=${payload.index}`,
      );
      return sc.encode(JSON.stringify({ ok: false, error: 'invalid item' }));
    }
    await this.persistResultItem({
      jobId: payload.jobId,
      index: payload.index,
      totalImages: payload.totalImages,
      workerId: payload.workerId || 'unknown',
      item: parsedItem.data,
    });
    return sc.encode(JSON.stringify({ ok: true }));
  }

  private async persistResultItem(
    payload: OcrResultItemMessage,
  ): Promise<void> {
    if (!this.redis) {
      return;
    }
    const key = this.jobKey(payload.jobId);
    const nowIso = new Date().toISOString();
    const res = await this.redis.evalScript<[string, string]>(
      RECORD_RESULT_LUA,
      [key],
      [
        String(payload.index),
        JSON.stringify(payload.item),
        payload.workerId,
        nowIso,
        String(payload.totalImages),
        String(this.jobTtlSeconds),
      ],
    );
    const [outcome, metaRaw] = Array.isArray(res) ? res : ['missing', ''];
    if (outcome !== 'completed' || !metaRaw) {
      return;
    }
    const meta = safeJsonParse<StoredJobMeta>(metaRaw);
    if (!meta || !meta.recordMetrics) {
      return;
    }
    const hash = await this.redis.hGetAll(key);
    const results = extractSortedItems(hash);
    const durationMs = Math.max(0, Date.now() - Date.parse(meta.createdAt));
    this.metrics?.recordJobTerminal({
      kind: 'ocr',
      type: 'recognize',
      status: 'completed',
      durationSeconds: durationMs / 1000,
    });
    this.logger.log({
      event: 'ocr_recognition_usage',
      requestCount: 1,
      imageCount: meta.totalImages,
      recognizedCount: results.filter((item) => item.status === 'ok').length,
      outcome: 'success',
      userId: meta.userId,
      workerId: payload.workerId,
      transport: meta.transport,
      durationMs,
    });
  }

  private async markJobFailed(
    jobId: string,
    errorText: string,
    errorClass: string,
  ): Promise<void> {
    if (!this.redis) {
      return;
    }
    const key = this.jobKey(jobId);
    const nowIso = new Date().toISOString();
    const res = await this.redis.evalScript<[string, string]>(
      MARK_FAILED_LUA,
      [key],
      [errorText, nowIso, String(this.jobTtlSeconds)],
    );
    const [outcome, metaRaw] = Array.isArray(res) ? res : ['missing', ''];
    if (outcome !== 'failed' || !metaRaw) {
      return;
    }
    const meta = safeJsonParse<StoredJobMeta>(metaRaw);
    if (!meta || !meta.recordMetrics) {
      return;
    }
    const durationMs = Math.max(0, Date.now() - Date.parse(meta.createdAt));
    this.metrics?.recordJobTerminal({
      kind: 'ocr',
      type: 'recognize',
      status: 'failed',
      errorClass,
      durationSeconds: durationMs / 1000,
    });
    this.logger.log({
      event: 'ocr_recognition_usage',
      requestCount: 1,
      imageCount: meta.totalImages,
      recognizedCount: 0,
      outcome: 'failed',
      userId: meta.userId,
      transport: meta.transport,
      durationMs,
      errorClass,
    });
  }

  private async handleHeartbeatMessage(msg: Msg): Promise<void> {
    const parsed = safeJsonParse<OcrWorkerHeartbeatMessage>(
      sc.decode(msg.data),
    );
    if (!parsed?.workerId) {
      return;
    }
    await this.recordWorkerHeartbeat(parsed);
  }

  private async recordWorkerHeartbeat(
    heartbeat: OcrWorkerHeartbeatMessage,
  ): Promise<void> {
    if (!this.redis) {
      return;
    }
    await this.redis.setJson(
      this.redis.key(`ocr:worker:${heartbeat.workerId}`),
      {
        ...heartbeat,
        seenAt: new Date().toISOString(),
      },
      { ttlSeconds: this.heartbeatTtlSeconds },
    );
  }

  private async ensureNatsResources(): Promise<ObjectStore> {
    if (this.streamReady && this.objectStore) {
      return this.objectStore;
    }
    if (!this.ensureResourcesPromise) {
      this.ensureResourcesPromise = this.ensureNatsResourcesInternal().finally(
        () => {
          this.ensureResourcesPromise = null;
        },
      );
    }
    return this.ensureResourcesPromise;
  }

  private async ensureNatsResourcesInternal(): Promise<ObjectStore> {
    if (!this.natsClient) {
      throw new Error('NATS client not configured');
    }
    const nc = await this.natsClient.getConnection();
    const jsm = await nc.jetstreamManager();
    try {
      await jsm.streams.info(OCR_JETSTREAM_STREAM);
    } catch (error) {
      if (!isNatsNotFoundError(error)) {
        throw error;
      }
      await jsm.streams.add(buildOcrStreamConfig());
      this.logger.log(`Created NATS JetStream stream ${OCR_JETSTREAM_STREAM}`);
    }
    this.streamReady = true;

    const js = nc.jetstream();
    const os = await js.views.os(OCR_IMAGE_BUCKET, buildOcrObjectStoreConfig());
    this.objectStore = os;
    return os;
  }

  private async cleanupObjects(
    os: ObjectStore,
    keys: readonly string[],
  ): Promise<void> {
    await Promise.all(keys.map((key) => os.delete(key).catch(() => undefined)));
  }

  private jobKey(jobId: string): string {
    return this.redis!.key(`ocr:job:${jobId}`);
  }
}

function extractSortedItems(
  hash: Record<string, string>,
): OcrRecognitionItem[] {
  const items: OcrRecognitionItem[] = [];
  for (const [field, value] of Object.entries(hash)) {
    if (!field.startsWith('item:')) {
      continue;
    }
    const parsed = safeJsonParse<OcrRecognitionItem>(value);
    if (parsed) {
      items.push(parsed);
    }
  }
  return items.sort((a, b) => a.index - b.index);
}

function resolveJobStatus(
  meta: StoredJobMeta,
  completedImages: number,
  errorText: string | null,
  completedAt: string | null,
  workerId: string | null,
): OcrJobStatus {
  if (errorText) {
    return 'failed';
  }
  if (completedAt || completedImages >= meta.totalImages) {
    return 'completed';
  }
  if (completedImages > 0 || workerId || meta.transport === 'http') {
    return 'processing';
  }
  return 'queued';
}

function parseTransport(raw: string | undefined): OcrTransport {
  const normalized = (raw ?? 'auto').trim().toLowerCase();
  if (normalized === 'nats' || normalized === 'http') {
    return normalized;
  }
  return 'auto';
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function safeJsonParse<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
