import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  SCORE_VIEW_SAVED_LIMIT_PER_USER,
  buildAutoScoreViewTitle,
  buildScoreViewLlmUserMessage,
  compileScoreViewDsl,
  sanitizeScoreViewFilter,
  type CreateSavedScoreViewRequest,
  type ParseScoreViewResponse,
  type SavedScoreView,
  type ScoreViewFilter,
  type ScoreViewParseSource,
  type UpdateSavedScoreViewRequest,
} from '@maimai-score-hub/shared';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { StringCodec } from 'nats';

import { newEntityId } from '../../../common/pg/ids';
import { PgService } from '../../../common/pg/pg.service';
import { userScoreViews } from '../../../common/pg/schema';
import { RedisService } from '../../../common/redis/redis.service';
import {
  SdgbNatsClientService,
  SdgbNatsNoRespondersError,
  SdgbNatsTimeoutError,
} from '../../sdgb-worker/services/sdgb-nats-client.service';
import {
  AI_SCORE_VIEW_PARSE_SUBJECT,
  AI_SCORE_VIEW_PING_SUBJECT,
  type AiScoreViewParseNatsRequest,
  type AiScoreViewParseNatsResponse,
} from '../score-views.nats';
import { MusicAliasService } from '../../music-alias/services/music-alias.service';
import {
  SCORE_VIEW_PROMPT_VERSION,
  SCORE_VIEW_SYSTEM_PROMPT,
} from '../score-views.prompt';
import {
  SongAliasPinyinResolver,
  ensureScoreViewPinyinRegistered,
  registerScoreViewSongAliasResolver,
} from '../score-views.pinyin';

const DEFAULT_OLLAMA_MODEL =
  'modelscope.cn/unsloth/Qwen3-4B-Instruct-2507-GGUF:Q4_K_M';
const CACHE_TTL_SECONDS = 24 * 60 * 60;
const L1_NATS_TIMEOUT_MS = 9_000;
const L1_CIRCUIT_OPEN_SECONDS = 30;
const L1_PROBE_INTERVAL_MS = 10_000;
const L1_PING_TIMEOUT_MS = 1_000;
const L2_HTTP_TIMEOUT_MS = 8_000;

const USER_BUCKET_BURST = 6;
const USER_BUCKET_INTERVAL_MS = 10_000;
const IP_BUCKET_BURST = 15;
const IP_BUCKET_INTERVAL_MS = 3_000;
const GLOBAL_PER_MIN_FUSE = 120;
const UNSUPPORTED_WINDOW_SECONDS = 10 * 60;
const UNSUPPORTED_COOLDOWN_THRESHOLD = 5;
const UNSUPPORTED_COOLDOWN_SECONDS = 10 * 60;

type CachedParsePayload = {
  filter: ScoreViewFilter;
};

@Injectable()
export class ScoreViewsService implements OnModuleDestroy {
  private readonly logger = new Logger(ScoreViewsService.name);
  private static readonly natsCodec = StringCodec();

  private readonly directOllamaUrl: string;
  private readonly directOllamaModel: string;
  private readonly l1NatsTimeoutMs: number;
  private readonly fallbackBaseUrl: string;
  private readonly fallbackApiKey: string;
  private readonly fallbackModel: string;
  private readonly fallbackDailyCap: number;
  private readonly userBucketBurst: number;
  private readonly userBucketIntervalMs: number;
  private readonly ipBucketBurst: number;
  private readonly ipBucketIntervalMs: number;
  private readonly globalPerMinFuse: number;

  private localCircuitUntilMs = 0;
  private probeTimer: NodeJS.Timeout | null = null;
  private probing = false;
  private songAliasResolverCache: {
    revision: string | null;
    resolver: SongAliasPinyinResolver;
    expiresAt: number;
  } | null = null;

  // In-memory fallback store ONLY when PgService is unavailable (isolated unit tests / PG-less dev)
  private readonly memoryViews = new Map<string, SavedScoreView[]>();

  constructor(
    private readonly config: ConfigService,
    @Optional() private readonly pg?: PgService,
    @Optional() private readonly redis?: RedisService,
    @Optional() private readonly nats?: SdgbNatsClientService,
    @Optional() private readonly musicAliasService?: MusicAliasService,
  ) {
    ensureScoreViewPinyinRegistered();
    this.directOllamaUrl = (
      config.get<string>('AI_SCORE_VIEW_DIRECT_OLLAMA_URL') ?? ''
    )
      .trim()
      .replace(/\/+$/, '');
    this.directOllamaModel =
      (config.get<string>('AI_SCORE_VIEW_OLLAMA_MODEL') ?? '').trim() ||
      DEFAULT_OLLAMA_MODEL;
    this.l1NatsTimeoutMs = this.readPositiveInt(
      'AI_SCORE_VIEW_NATS_TIMEOUT_MS',
      L1_NATS_TIMEOUT_MS,
    );
    this.fallbackBaseUrl = (
      config.get<string>('AI_SCORE_VIEW_FALLBACK_BASE_URL') ??
      'https://dashscope.aliyuncs.com/compatible-mode/v1'
    )
      .trim()
      .replace(/\/+$/, '');
    this.fallbackApiKey = (
      config.get<string>('AI_SCORE_VIEW_FALLBACK_API_KEY') ?? ''
    ).trim();
    this.fallbackModel =
      (config.get<string>('AI_SCORE_VIEW_FALLBACK_MODEL') ?? '').trim() ||
      'qwen-plus';
    this.fallbackDailyCap = this.readPositiveInt(
      'AI_SCORE_VIEW_FALLBACK_DAILY_CAP',
      300,
    );
    this.userBucketBurst = this.readPositiveInt(
      'AI_SCORE_VIEW_USER_BURST',
      USER_BUCKET_BURST,
    );
    this.userBucketIntervalMs = this.readPositiveInt(
      'AI_SCORE_VIEW_USER_INTERVAL_MS',
      USER_BUCKET_INTERVAL_MS,
    );
    this.ipBucketBurst = this.readPositiveInt(
      'AI_SCORE_VIEW_IP_BURST',
      IP_BUCKET_BURST,
    );
    this.ipBucketIntervalMs = this.readPositiveInt(
      'AI_SCORE_VIEW_IP_INTERVAL_MS',
      IP_BUCKET_INTERVAL_MS,
    );
    this.globalPerMinFuse = this.readPositiveInt(
      'AI_SCORE_VIEW_GLOBAL_PER_MIN',
      GLOBAL_PER_MIN_FUSE,
    );
  }

  onModuleDestroy(): void {
    if (this.probeTimer) {
      clearInterval(this.probeTimer);
      this.probeTimer = null;
    }
  }

  private readPositiveInt(key: string, fallback: number): number {
    const raw = this.config.get<string>(key);
    if (!raw) {
      return fallback;
    }
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  }

  private normalizeQueryForCache(query: string): string {
    return query.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
  }

  private cacheKey(normalizedQuery: string): string {
    const digest = createHash('sha256')
      .update(`${SCORE_VIEW_PROMPT_VERSION}:${normalizedQuery}`)
      .digest('hex')
      .slice(0, 32);
    return this.redis
      ? this.redis.key(`ai:sv:cache:${SCORE_VIEW_PROMPT_VERSION}:${digest}`)
      : `ai:sv:cache:${SCORE_VIEW_PROMPT_VERSION}:${digest}`;
  }

  private circuitRedisKey(): string {
    return this.redis
      ? this.redis.key('ai:sv:l1_circuit_open')
      : 'ai:sv:l1_circuit_open';
  }

  private async isL1CircuitOpen(): Promise<boolean> {
    if (Date.now() < this.localCircuitUntilMs) {
      return true;
    }
    if (!this.redis) {
      return false;
    }
    try {
      const flag = await this.redis.getJson<string>(this.circuitRedisKey());
      return Boolean(flag);
    } catch {
      return false;
    }
  }

  private async openL1Circuit(reason: string): Promise<void> {
    this.localCircuitUntilMs = Date.now() + L1_CIRCUIT_OPEN_SECONDS * 1000;
    this.logger.warn(
      `Opening L1 AI score-view circuit for ${L1_CIRCUIT_OPEN_SECONDS}s (reason=${reason})`,
    );
    if (this.redis) {
      try {
        await this.redis.setJson(this.circuitRedisKey(), reason, {
          ttlSeconds: L1_CIRCUIT_OPEN_SECONDS,
        });
      } catch {
        // Ignore Redis error; localCircuitUntilMs still protects this replica.
      }
    }
    this.ensureRecoveryProbeLoop();
  }

  private async closeL1Circuit(): Promise<void> {
    this.localCircuitUntilMs = 0;
    if (this.probeTimer) {
      clearInterval(this.probeTimer);
      this.probeTimer = null;
    }
    if (this.redis) {
      try {
        await this.redis.del(this.circuitRedisKey());
      } catch {
        // Best-effort cleanup
      }
    }
  }

  private ensureRecoveryProbeLoop(): void {
    if (this.probeTimer || this.directOllamaUrl || !this.nats) {
      return;
    }
    this.probeTimer = setInterval(() => {
      void this.probeL1Recovery();
    }, L1_PROBE_INTERVAL_MS);
    this.probeTimer.unref?.();
  }

  private async probeL1Recovery(): Promise<void> {
    if (this.probing || !this.nats?.isConnected()) {
      return;
    }
    this.probing = true;
    try {
      const reply = await this.nats.request(
        AI_SCORE_VIEW_PING_SUBJECT,
        ScoreViewsService.natsCodec.encode('{}'),
        { timeoutMs: L1_PING_TIMEOUT_MS },
      );
      const parsed = JSON.parse(
        ScoreViewsService.natsCodec.decode(reply.data),
      ) as { ok?: boolean; workerId?: string };
      if (parsed.ok) {
        this.logger.log(
          `L1 AI score-view worker recovered (workerId=${parsed.workerId ?? 'unknown'}); closing circuit`,
        );
        await this.closeL1Circuit();
      }
    } catch {
      // Still down; keep circuit open until next probe or TTL expiry.
    } finally {
      this.probing = false;
    }
  }

  private async enforceRateLimits(
    userId: string,
    clientIp: string,
  ): Promise<void> {
    if (!this.redis) {
      return;
    }
    const safeUid = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeIp = (clientIp || 'unknown').replace(/[^a-zA-Z0-9_.:-]/g, '_');

    const cooldownKey = this.redis.key(`ai:sv:unsup_cd:${safeUid}`);
    const cooldown = await this.redis.getJson<string>(cooldownKey);
    if (cooldown) {
      this.logger.warn(
        `ai_score_view_rate_limited reason=unsupported_cooldown userId=${safeUid}`,
      );
      throw new HttpException(
        '连续输入过多与舞萌成绩无关的内容，请 10 分钟后再试或使用下方手动筛选',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const [userRes, ipRes, globalCount] = await Promise.all([
      this.redis.tryAcquireLeakyBucket(
        this.redis.key(`ai:sv:tb:u:${safeUid}`),
        this.userBucketIntervalMs,
        this.userBucketBurst,
      ),
      this.redis.tryAcquireLeakyBucket(
        this.redis.key(`ai:sv:tb:ip:${safeIp}`),
        this.ipBucketIntervalMs,
        this.ipBucketBurst,
      ),
      this.redis.incrementWithExpiry(this.redis.key('ai:sv:rl:g1m'), 60),
    ]);

    if (!userRes.allowed) {
      const sec = Math.max(1, Math.ceil(userRes.retryAfterMs / 1000));
      this.logger.warn(
        `ai_score_view_rate_limited reason=user_bucket userId=${safeUid} retryAfterSec=${sec}`,
      );
      throw new HttpException(
        `AI 解析请求过于频繁，请 ${sec} 秒后再试`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (!ipRes.allowed) {
      this.logger.warn(
        `ai_score_view_rate_limited reason=ip_bucket ip=${safeIp}`,
      );
      throw new HttpException(
        '当前网络 AI 解析请求过于频繁，请稍后再试',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (globalCount > this.globalPerMinFuse) {
      this.logger.warn(
        `ai_score_view_rate_limited reason=global count=${globalCount}`,
      );
      throw new ServiceUnavailableException(
        '当前全站 AI 解析较忙，请稍后再试或展开下方手动筛选',
      );
    }
  }

  private async recordUnsupportedOutcome(userId: string): Promise<void> {
    if (!this.redis) {
      return;
    }
    const safeUid = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
    try {
      const hits = await this.redis.incrementWithExpiry(
        this.redis.key(`ai:sv:unsup_cnt:${safeUid}`),
        UNSUPPORTED_WINDOW_SECONDS,
      );
      if (hits >= UNSUPPORTED_COOLDOWN_THRESHOLD) {
        await this.redis.setJson(
          this.redis.key(`ai:sv:unsup_cd:${safeUid}`),
          '1',
          { ttlSeconds: UNSUPPORTED_COOLDOWN_SECONDS },
        );
      }
    } catch {
      // Best-effort anti-abuse counter
    }
  }

  private async callDirectOllama(userMessage: string): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const res = await fetch(`${this.directOllamaUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          model: this.directOllamaModel,
          stream: false,
          think: false,
          keep_alive: '30m',
          options: { temperature: 0, num_predict: 128, num_ctx: 4096 },
          messages: [
            { role: 'system', content: SCORE_VIEW_SYSTEM_PROMPT },
            { role: 'user', content: userMessage },
          ],
        }),
      });
      if (!res.ok) {
        throw new Error(`Ollama HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        message?: { content?: string };
      };
      return (data?.message?.content ?? '').trim();
    } finally {
      clearTimeout(timer);
    }
  }

  private async callNatsWorker(userMessage: string): Promise<string> {
    if (!this.nats?.isConnected()) {
      throw new SdgbNatsNoRespondersError(AI_SCORE_VIEW_PARSE_SUBJECT);
    }
    const req: AiScoreViewParseNatsRequest = {
      query: userMessage,
      systemPrompt: SCORE_VIEW_SYSTEM_PROMPT,
      promptVersion: SCORE_VIEW_PROMPT_VERSION,
      responseFormat: 'text',
    };
    const reply = await this.nats.request(
      AI_SCORE_VIEW_PARSE_SUBJECT,
      ScoreViewsService.natsCodec.encode(JSON.stringify(req)),
      { timeoutMs: this.l1NatsTimeoutMs },
    );
    const parsed = JSON.parse(
      ScoreViewsService.natsCodec.decode(reply.data),
    ) as AiScoreViewParseNatsResponse;
    if (!parsed.ok) {
      const err = new Error(parsed.error || 'Worker parse failed');
      (err as Error & { workerCode?: string }).workerCode = parsed.code;
      throw err;
    }
    if (typeof parsed.rawText === 'string' && parsed.rawText.trim()) {
      return parsed.rawText.trim();
    }
    if (parsed.rawJson) {
      return JSON.stringify(parsed.rawJson);
    }
    return '';
  }

  private async callBailianFallback(
    userMessage: string,
  ): Promise<string | null> {
    if (!this.fallbackApiKey) {
      return null;
    }
    if (this.redis) {
      const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const used = await this.redis.incrementWithExpiry(
        this.redis.key(`ai:sv:l2_cap:${day}`),
        86_400,
      );
      if (used > this.fallbackDailyCap) {
        this.logger.warn(
          `ai_score_view_fallback_blocked reason=fallback_cap used=${used} cap=${this.fallbackDailyCap}`,
        );
        return null;
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), L2_HTTP_TIMEOUT_MS);
    try {
      const res = await fetch(`${this.fallbackBaseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.fallbackApiKey}`,
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: this.fallbackModel,
          temperature: 0,
          max_tokens: 128,
          enable_thinking: false,
          messages: [
            { role: 'system', content: SCORE_VIEW_SYSTEM_PROMPT },
            { role: 'user', content: userMessage },
          ],
        }),
      });
      if (!res.ok) {
        throw new Error(`Bailian HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      return (data?.choices?.[0]?.message?.content ?? '').trim();
    } finally {
      clearTimeout(timer);
    }
  }

  async parseNaturalLanguage(
    userId: string,
    clientIp: string,
    rawQuery: string,
  ): Promise<ParseScoreViewResponse> {
    const t0 = performance.now();
    // Ensure Stage-1 residual song-alias linker is warm (0ms from memory cache once loaded)
    const aliasResolver = await this.getSongAliasResolver();
    if (aliasResolver) {
      registerScoreViewSongAliasResolver(aliasResolver);
    }
    const { normalizedQuery: query, userMessage } =
      buildScoreViewLlmUserMessage(rawQuery);
    const normalized = this.normalizeQueryForCache(query);
    const key = this.cacheKey(normalized);

    // L0: Shared Redis 24h cache (0ms, does NOT consume rate-limit tokens)
    if (this.redis) {
      try {
        const cached = await this.redis.getJson<CachedParsePayload>(key);
        if (cached?.filter) {
          const elapsedMs = Math.round(performance.now() - t0);
          this.logger.log(
            `ai_score_view_parse source=cache userId=${userId} elapsedMs=${elapsedMs} unsupported=${Boolean(cached.filter.unsupported)} rawQuery=${JSON.stringify(rawQuery)} query=${JSON.stringify(query)} filter=${JSON.stringify(cached.filter)}`,
          );
          return {
            filter: cached.filter,
            source: 'cache',
            elapsedMs,
          };
        }
      } catch {
        // Cache read failure is non-fatal
      }
    }

    // Only uncached requests consume rate-limit tokens
    await this.enforceRateLimits(userId, clientIp);

    let rawOutput: string | null = null;
    let source: ScoreViewParseSource = this.directOllamaUrl
      ? 'local_ollama'
      : 'nats_worker';
    let l1ErrorReason: string | null = null;

    if (this.directOllamaUrl) {
      try {
        rawOutput = await this.callDirectOllama(userMessage);
        source = 'local_ollama';
      } catch (err) {
        l1ErrorReason = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Direct Ollama parse failed: ${l1ErrorReason}`);
      }
    } else {
      const circuitOpen = await this.isL1CircuitOpen();
      if (circuitOpen) {
        l1ErrorReason = 'circuit_open';
      } else {
        try {
          rawOutput = await this.callNatsWorker(userMessage);
          source = 'nats_worker';
        } catch (err) {
          const workerCode = (err as Error & { workerCode?: string })
            .workerCode;
          if (err instanceof SdgbNatsNoRespondersError) {
            l1ErrorReason = 'no_responders';
            await this.openL1Circuit('no_responders');
          } else if (err instanceof SdgbNatsTimeoutError) {
            l1ErrorReason = 'timeout';
            await this.openL1Circuit('timeout');
          } else if (workerCode === 'busy') {
            l1ErrorReason = 'worker_busy';
          } else {
            l1ErrorReason = err instanceof Error ? err.message : String(err);
          }
          this.logger.warn(
            `L1 AI score-view NATS failed (reason=${l1ErrorReason}); checking L2 fallback`,
          );
        }
      }
    }

    if (!rawOutput) {
      try {
        const fallbackOutput = await this.callBailianFallback(userMessage);
        if (fallbackOutput) {
          rawOutput = fallbackOutput;
          source = 'bailian_fallback';
        }
      } catch (err) {
        this.logger.warn(
          `L2 Bailian fallback failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (!rawOutput) {
      throw new ServiceUnavailableException(
        l1ErrorReason === 'worker_busy'
          ? '当前 AI 解析队列繁忙，请稍后再试或使用下方手动筛选'
          : 'AI 解析服务暂时不可用，请稍后再试或使用下方手动筛选',
      );
    }

    let filter = compileScoreViewDsl(rawOutput, query);
    if (
      !filter.unsupported &&
      filter.songQueries?.length &&
      this.musicAliasService
    ) {
      filter = await this.correctSongQueriesWithPinyin(filter);
    }
    const elapsedMs = Math.round(performance.now() - t0);

    if (filter.unsupported) {
      await this.recordUnsupportedOutcome(userId);
    } else if (this.redis) {
      try {
        await this.redis.setJson(key, { filter } satisfies CachedParsePayload, {
          ttlSeconds: CACHE_TTL_SECONDS,
        });
      } catch {
        // Non-fatal
      }
    }

    this.logger.log(
      `ai_score_view_parse source=${source} userId=${userId} elapsedMs=${elapsedMs} unsupported=${Boolean(filter.unsupported)} rawQuery=${JSON.stringify(rawQuery)} query=${JSON.stringify(query)} dsl=${JSON.stringify(rawOutput.slice(0, 200))} filter=${JSON.stringify(filter)}`,
    );

    return { filter, source, elapsedMs };
  }

  private async getSongAliasResolver(): Promise<SongAliasPinyinResolver | null> {
    if (!this.musicAliasService) {
      return null;
    }
    try {
      const now = Date.now();
      if (
        this.songAliasResolverCache &&
        this.songAliasResolverCache.expiresAt > now
      ) {
        return this.songAliasResolverCache.resolver;
      }
      const list = await this.musicAliasService.findAll();
      if (
        this.songAliasResolverCache &&
        this.songAliasResolverCache.revision === list.revision
      ) {
        this.songAliasResolverCache.expiresAt = now + 5 * 60 * 1000;
        return this.songAliasResolverCache.resolver;
      }
      const resolver = new SongAliasPinyinResolver(list.aliases);
      this.songAliasResolverCache = {
        revision: list.revision,
        resolver,
        expiresAt: now + 5 * 60 * 1000,
      };
      return resolver;
    } catch {
      return this.songAliasResolverCache?.resolver ?? null;
    }
  }

  private async correctSongQueriesWithPinyin(
    filter: ScoreViewFilter,
  ): Promise<ScoreViewFilter> {
    if (!this.musicAliasService || !filter.songQueries?.length) {
      return filter;
    }
    try {
      const resolver = await this.getSongAliasResolver();
      if (!resolver) {
        return filter;
      }
      const { queries, changed } = resolver.resolveList(filter.songQueries);
      if (!changed) {
        return filter;
      }
      const next: ScoreViewFilter = { ...filter, songQueries: queries };
      next.viewTitle = buildAutoScoreViewTitle(next);
      return next;
    } catch {
      return filter;
    }
  }

  // ─── Saved Views CRUD ─────────────────────────────────────────────────

  private toSavedViewDto(row: {
    id: string;
    name: string;
    queryText: string | null;
    filterJson: ScoreViewFilter;
    pinned: boolean;
    sortOrder: number;
    createdAt: Date;
    updatedAt: Date;
  }): SavedScoreView {
    return {
      id: row.id,
      name: row.name,
      queryText: row.queryText ?? null,
      filter: row.filterJson,
      pinned: row.pinned,
      sortOrder: row.sortOrder,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async listViews(userId: string): Promise<SavedScoreView[]> {
    if (!this.pg) {
      return [...(this.memoryViews.get(userId) ?? [])];
    }
    const rows = await this.pg.db
      .select()
      .from(userScoreViews)
      .where(eq(userScoreViews.userId, userId))
      .orderBy(
        desc(userScoreViews.pinned),
        asc(userScoreViews.sortOrder),
        desc(userScoreViews.updatedAt),
      );
    return rows.map((r) => this.toSavedViewDto(r));
  }

  async createView(
    userId: string,
    dto: CreateSavedScoreViewRequest,
  ): Promise<SavedScoreView> {
    const cleanFilter = sanitizeScoreViewFilter(
      dto.filter,
      dto.queryText ?? '',
    );
    if (cleanFilter.unsupported) {
      throw new BadRequestException('无法保存无效的筛选条件');
    }

    if (!this.pg) {
      const existing = this.memoryViews.get(userId) ?? [];
      if (existing.length >= SCORE_VIEW_SAVED_LIMIT_PER_USER) {
        throw new BadRequestException(
          `最多保存 ${SCORE_VIEW_SAVED_LIMIT_PER_USER} 个自定义视图`,
        );
      }
      const now = new Date().toISOString();
      const created: SavedScoreView = {
        id: newEntityId(),
        name: dto.name.trim(),
        queryText: dto.queryText?.trim() || null,
        filter: cleanFilter,
        pinned: Boolean(dto.pinned),
        sortOrder: existing.length,
        createdAt: now,
        updatedAt: now,
      };
      this.memoryViews.set(userId, [created, ...existing]);
      return created;
    }

    const [{ count }] = await this.pg.db
      .select({ count: sql<number>`count(*)::int` })
      .from(userScoreViews)
      .where(eq(userScoreViews.userId, userId));

    if (count >= SCORE_VIEW_SAVED_LIMIT_PER_USER) {
      throw new BadRequestException(
        `最多保存 ${SCORE_VIEW_SAVED_LIMIT_PER_USER} 个自定义视图，请先删除旧视图`,
      );
    }

    const id = newEntityId();
    const [inserted] = await this.pg.db
      .insert(userScoreViews)
      .values({
        id,
        userId,
        name: dto.name.trim(),
        queryText: dto.queryText?.trim() || null,
        filterJson: cleanFilter,
        pinned: Boolean(dto.pinned),
        sortOrder: count,
      })
      .returning();

    return this.toSavedViewDto(inserted);
  }

  async updateView(
    userId: string,
    id: string,
    dto: UpdateSavedScoreViewRequest,
  ): Promise<SavedScoreView> {
    if (!this.pg) {
      const list = this.memoryViews.get(userId) ?? [];
      const idx = list.findIndex((v) => v.id === id);
      if (idx < 0) {
        throw new NotFoundException('视图不存在');
      }
      const cur = list[idx];
      const next: SavedScoreView = {
        ...cur,
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.queryText !== undefined
          ? { queryText: dto.queryText?.trim() || null }
          : {}),
        ...(dto.filter !== undefined
          ? { filter: sanitizeScoreViewFilter(dto.filter) }
          : {}),
        ...(dto.pinned !== undefined ? { pinned: dto.pinned } : {}),
        ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
        updatedAt: new Date().toISOString(),
      };
      list[idx] = next;
      return next;
    }

    const patch: Partial<typeof userScoreViews.$inferInsert> = {
      updatedAt: new Date(),
    };
    if (dto.name !== undefined) {
      patch.name = dto.name.trim();
    }
    if (dto.queryText !== undefined) {
      patch.queryText = dto.queryText?.trim() || null;
    }
    if (dto.filter !== undefined) {
      const clean = sanitizeScoreViewFilter(dto.filter);
      if (clean.unsupported) {
        throw new BadRequestException('无法更新为无效的筛选条件');
      }
      patch.filterJson = clean;
    }
    if (dto.pinned !== undefined) {
      patch.pinned = dto.pinned;
    }
    if (dto.sortOrder !== undefined) {
      patch.sortOrder = dto.sortOrder;
    }

    const [updated] = await this.pg.db
      .update(userScoreViews)
      .set(patch)
      .where(and(eq(userScoreViews.id, id), eq(userScoreViews.userId, userId)))
      .returning();

    if (!updated) {
      throw new NotFoundException('视图不存在');
    }
    return this.toSavedViewDto(updated);
  }

  async deleteView(userId: string, id: string): Promise<{ ok: true }> {
    if (!this.pg) {
      const list = this.memoryViews.get(userId) ?? [];
      const next = list.filter((v) => v.id !== id);
      if (next.length === list.length) {
        throw new NotFoundException('视图不存在');
      }
      this.memoryViews.set(userId, next);
      return { ok: true };
    }

    const deleted = await this.pg.db
      .delete(userScoreViews)
      .where(and(eq(userScoreViews.id, id), eq(userScoreViews.userId, userId)))
      .returning({ id: userScoreViews.id });

    if (!deleted.length) {
      throw new NotFoundException('视图不存在');
    }
    return { ok: true };
  }
}
