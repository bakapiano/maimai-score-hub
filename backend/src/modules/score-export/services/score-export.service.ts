import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { loadImage } from '@napi-rs/canvas';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import {
  CUSTOM_VIEW_EXPORT_MAX_ITEMS,
  hasScoreHistoryKeyChange,
  type CustomViewExportRequest,
  type ScoreHistoryExportQuery,
} from '@maimai-score-hub/shared';
import { StringCodec } from 'nats';

import { OssMediaService } from '../../../common/oss/oss-media.service';
import { PgService } from '../../../common/pg/pg.service';
import type { ChartPayload, ScoreChangeRow } from '../../../common/pg/schema';
import { RedisService } from '../../../common/redis/redis.service';
import { CoverService } from '../../cover/services/cover.service';
import { MusicService } from '../../music/services/music.service';
import {
  SdgbNatsClientService,
  SdgbNatsNoRespondersError,
  SdgbNatsTimeoutError,
} from '../../sdgb-worker/services/sdgb-nats-client.service';
import { ScoreChangeHistoryService } from '../../sync/services/score-change-history.service';
import { SyncService } from '../../sync/services/sync.service';
import type { SyncScore } from '../../sync/sync.types';
import { UsersService } from '../../users/services/users.service';
import type { UserNetProfile } from '../../users/user.types';
import type { CanvasDrawable } from '../rendering/score-export.assets';
import { ensureFontsLoaded } from '../rendering/score-export.fonts';
import {
  buildLevelBuckets,
  buildRatingSummary,
  buildVersionBuckets,
} from '../score-export.buckets';
import {
  SCORE_EXPORT_RENDER_SUBJECT,
  slimLevelBucketForNats,
  slimVersionBucketForNats,
  type ScoreExportRenderRequest,
  type ScoreExportRenderResponse,
} from '../score-export.nats';
import {
  DEFAULT_EXPORT_IMAGE_FORMAT,
  type CompactCard,
  type ExportImageFormat,
  type HistoryExportCard,
  type MusicRow,
  type PlatePlan,
  type ScoreExportDelivery,
} from '../score-export.types';
import {
  renderBest50Image,
  renderCustomViewImage,
  renderScoreHistoryImage,
  renderLevelScoresImage,
  renderVersionScoresImage,
} from '../rendering/score-export.render';
import { observeFetch } from '../../../common/observability/external-call-recorder';
import { LruCache } from '../../../common/cache/lru-cache';
import {
  BEST50_RESULT_CACHE_SIZE,
  COVER_CACHE_SIZE,
  COVER_WARMUP_DELAY_MS,
  downsampleCoverImage,
  warmUpScoreExportAssetsAndCovers,
} from './score-export.cover-warmup';
import {
  dxStarForScore,
  filterByMinLevel,
  filterRemasterForVersion,
  getDxScoreMax,
  getDxStar,
  parseDxScore,
  ratingValueDelta,
  resolveVersionBucket,
  scoreValueDelta,
} from './score-export.helpers';

@Injectable()
export class ScoreExportService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(ScoreExportService.name);

  private readonly iconCache = new LruCache<
    string,
    Awaited<ReturnType<typeof loadImage>> | null
  >(64);

  /** L1 LRU cache for downsampled 100x100 cover drawables (~40 KB each, ~40 MB cap). */
  private readonly coverCache = new LruCache<string, CanvasDrawable>(
    COVER_CACHE_SIZE,
  );

  /** Deduplicate concurrent cover disk reads/decodes across renders and warmup. */
  private readonly coverInFlight = new Map<
    string,
    Promise<CanvasDrawable | null>
  >();

  /** Small L1 LRU cache for rendered B50 buffers keyed by full payload hash. */
  private readonly best50ResultCache = new LruCache<string, Buffer>(
    BEST50_RESULT_CACHE_SIZE,
  );

  private cachedMusicCatalog: {
    musics: MusicRow[];
    musicMap: Map<string, MusicRow>;
    chartMap: Map<string, ChartPayload>;
  } | null = null;

  private warmupTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly syncs: SyncService,
    private readonly musicService: MusicService,
    private readonly scoreHistory: ScoreChangeHistoryService,
    private readonly covers: CoverService,
    private readonly users: UsersService,
    @Optional() private readonly pg?: PgService,
    @Optional() private readonly natsClient?: SdgbNatsClientService,
    @Optional() private readonly redis?: RedisService,
    @Optional() private readonly ossMedia?: OssMediaService,
  ) {}

  private static readonly NATS_RENDER_TIMEOUT_MS = 15_000;
  private static readonly OSS_EXPORT_CACHE_TTL_SECONDS = 12 * 60 * 60;
  private static readonly natsCodec = StringCodec();

  private exportCacheRedisKey(cacheHash: string): string {
    return this.redis
      ? this.redis.key(`score-export:oss:v1:${cacheHash}`)
      : `score-export:oss:v1:${cacheHash}`;
  }

  private buildExportObjectKey(
    cacheHash: string,
    format: ExportImageFormat,
  ): string {
    const ext = format === 'png' ? 'png' : 'jpg';
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    return `exports/${day}/${cacheHash}.${ext}`;
  }

  private formatContentType(format: ExportImageFormat): string {
    return format === 'png' ? 'image/png' : 'image/jpeg';
  }

  private async deliverLocalFallback(input: {
    kind: string;
    cacheSeed: string;
    format: ExportImageFormat;
    filename: string;
    buffer: Buffer;
  }): Promise<ScoreExportDelivery> {
    const contentType = this.formatContentType(input.format);
    if (this.ossMedia?.isExportDirectUploadEnabled()) {
      const cacheHash = this.ossMedia.computeExportCacheKey(input.cacheSeed);
      const objectKey = this.buildExportObjectKey(cacheHash, input.format);
      const uploadStartedAt = Date.now();
      try {
        await this.ossMedia.uploadExportObject({
          objectKey,
          body: input.buffer,
          contentType,
          filename: input.filename,
        });
        const uploadMs = Date.now() - uploadStartedAt;
        if (this.redis) {
          await this.redis
            .setJson(this.exportCacheRedisKey(cacheHash), objectKey, {
              ttlSeconds: ScoreExportService.OSS_EXPORT_CACHE_TTL_SECONDS,
            })
            .catch(() => undefined);
        }
        this.logger.log(
          `Local score export fallback uploaded to OSS kind=${input.kind} key=${objectKey} bytes=${input.buffer.length} uploadMs=${uploadMs}`,
        );
        return {
          mode: 'url',
          url: this.ossMedia.signExportCdnUrl(objectKey),
          filename: input.filename,
        };
      } catch (err) {
        this.logger.warn(
          `Local score export OSS upload failed (${input.kind}): ${err instanceof Error ? err.message : String(err)}; serving direct buffer`,
        );
      }
    }
    return {
      mode: 'buffer',
      buffer: input.buffer,
      filename: input.filename,
      contentType,
    };
  }

  private async tryOffloadExport(input: {
    cacheSeed: string;
    filename: string;
    format: ExportImageFormat;
    buildRequest: (objectKey: string) => ScoreExportRenderRequest;
  }): Promise<ScoreExportDelivery | null> {
    if (
      !this.ossMedia?.isExportCdnEnabled() ||
      !this.natsClient?.isConnected()
    ) {
      return null;
    }

    const cacheHash = this.ossMedia.computeExportCacheKey(input.cacheSeed);
    const redisKey = this.exportCacheRedisKey(cacheHash);
    if (this.redis) {
      try {
        const cachedObjectKey = await this.redis.getJson<string>(redisKey);
        if (
          typeof cachedObjectKey === 'string' &&
          cachedObjectKey.startsWith('exports/')
        ) {
          return {
            mode: 'url',
            url: this.ossMedia.signExportCdnUrl(cachedObjectKey),
            filename: input.filename,
          };
        }
      } catch (err) {
        this.logger.warn(
          `Score export OSS cache read failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const objectKey = this.buildExportObjectKey(cacheHash, input.format);
    const request = input.buildRequest(objectKey);
    try {
      const reply = await this.natsClient.request(
        SCORE_EXPORT_RENDER_SUBJECT,
        ScoreExportService.natsCodec.encode(JSON.stringify(request)),
        { timeoutMs: ScoreExportService.NATS_RENDER_TIMEOUT_MS },
      );
      const parsed = JSON.parse(
        ScoreExportService.natsCodec.decode(reply.data),
      ) as ScoreExportRenderResponse;
      if (!parsed.ok) {
        this.logger.warn(
          `Remote score export worker returned error (${request.kind}): ${parsed.error}; falling back to local render`,
        );
        return null;
      }
      if (this.redis) {
        await this.redis
          .setJson(redisKey, parsed.objectKey, {
            ttlSeconds: ScoreExportService.OSS_EXPORT_CACHE_TTL_SECONDS,
          })
          .catch(() => undefined);
      }
      this.logger.log(
        `Remote score export ok kind=${request.kind} worker=${parsed.workerId} renderMs=${parsed.renderMs} uploadMs=${parsed.uploadMs} bytes=${parsed.sizeBytes}`,
      );
      return {
        mode: 'url',
        url: this.ossMedia.signExportCdnUrl(parsed.objectKey),
        filename: input.filename,
      };
    } catch (err) {
      if (err instanceof SdgbNatsNoRespondersError) {
        this.logger.debug(
          `No remote score-export worker online (${request.kind}); falling back to local render`,
        );
      } else if (err instanceof SdgbNatsTimeoutError) {
        this.logger.warn(
          `Remote score-export worker timed out (${request.kind}); falling back to local render`,
        );
      } else {
        this.logger.warn(
          `Remote score-export offload failed (${request.kind}): ${err instanceof Error ? err.message : String(err)}; falling back to local render`,
        );
      }
      return null;
    }
  }

  private static readonly CUSTOM_VIEW_EXPORT_BUCKET_BURST = 3;
  private static readonly CUSTOM_VIEW_EXPORT_BUCKET_INTERVAL_MS = 20_000;

  async deliverCustomViewImage(
    friendCode: string,
    userId: string,
    request: CustomViewExportRequest,
    format: ExportImageFormat = DEFAULT_EXPORT_IMAGE_FORMAT,
    filename = `custom-view.${format === 'png' ? 'png' : 'jpg'}`,
  ): Promise<ScoreExportDelivery> {
    const items = request.items.slice(0, CUSTOM_VIEW_EXPORT_MAX_ITEMS);
    if (!items.length) {
      throw new BadRequestException('没有可导出的谱面');
    }

    const [{ scores, musicMap, chartMap, scoreVersion }, profile] =
      await Promise.all([
        this.loadData(friendCode, true),
        this.loadOptionalProfile(friendCode),
      ]);

    const scoreByKey = new Map<string, SyncScore>();
    for (const s of scores) {
      scoreByKey.set(`${s.musicId}_${s.chartIndex}`, s);
    }

    const cards: CompactCard[] = [];
    for (const item of items) {
      const music = musicMap.get(item.musicId);
      const score = scoreByKey.get(`${item.musicId}_${item.chartIndex}`);
      if (score) {
        cards.push(this.buildCompactCard(score, musicMap, chartMap));
        continue;
      }
      if (!music) {
        continue;
      }
      const chart = music.charts?.[item.chartIndex];
      const dxScoreMax = getDxScoreMax(chart);
      cards.push({
        musicId: music.id,
        chartIndex: item.chartIndex,
        type: music.type ?? 'standard',
        score: null,
        dxScore: null,
        dxScoreMax,
        dxStar: null,
        rating: null,
        fc: null,
        fs: null,
        title: music.title ?? `#${music.id}`,
        detailLevelText:
          typeof chart?.detailLevel === 'number'
            ? chart.detailLevel.toFixed(1)
            : (chart?.level ?? '?'),
      });
    }

    if (!cards.length) {
      throw new NotFoundException('未找到可导出的有效谱面');
    }

    const rating = this.calculateCurrentRating(scores, musicMap);
    const totalMatched = Math.max(
      cards.length,
      request.totalMatched ?? cards.length,
    );
    const payload = {
      viewTitle: request.viewTitle.trim().slice(0, 40),
      filterSummary: request.filterSummary?.trim().slice(0, 120) || undefined,
      totalMatched,
      cards,
      profile,
      rating,
    };

    const cacheSeed = JSON.stringify({
      kind: 'customView',
      friendCode,
      scoreVersion,
      format,
      profile,
      rating,
      viewTitle: payload.viewTitle,
      filterSummary: payload.filterSummary ?? '',
      totalMatched,
      items,
    });

    // Check Redis OSS cache FIRST so cached hits do not consume export tokens
    if (this.ossMedia?.isExportCdnEnabled() && this.redis) {
      try {
        const cacheHash = this.ossMedia.computeExportCacheKey(cacheSeed);
        const cachedObjectKey = await this.redis.getJson<string>(
          this.exportCacheRedisKey(cacheHash),
        );
        if (
          typeof cachedObjectKey === 'string' &&
          cachedObjectKey.startsWith('exports/')
        ) {
          return {
            mode: 'url',
            url: this.ossMedia.signExportCdnUrl(cachedObjectKey),
            filename,
          };
        }
      } catch {
        // Non-fatal; continue to rate-limit + render
      }
    }

    // Token bucket (burst=3, 1 token per 20s, no daily hard cap) for real renders
    if (this.redis) {
      const safeUid = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
      const bucket = await this.redis.tryAcquireLeakyBucket(
        this.redis.key(`score-export:custom:tb:${safeUid}`),
        ScoreExportService.CUSTOM_VIEW_EXPORT_BUCKET_INTERVAL_MS,
        ScoreExportService.CUSTOM_VIEW_EXPORT_BUCKET_BURST,
      );
      if (!bucket.allowed) {
        const sec = Math.max(1, Math.ceil(bucket.retryAfterMs / 1000));
        throw new HttpException(
          `自定义视图导出过于频繁，请 ${sec} 秒后再试`,
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }

    const offloaded = await this.tryOffloadExport({
      cacheSeed,
      filename,
      format,
      buildRequest: (objectKey) => ({
        kind: 'customView',
        objectKey,
        filename,
        format,
        payload,
      }),
    });
    if (offloaded) {
      return offloaded;
    }

    ensureFontsLoaded();
    const buffer = await renderCustomViewImage(
      payload,
      (musicId) => this.loadCoverImage(musicId),
      (url) => this.loadRemoteImage(url),
      format,
    );
    return this.deliverLocalFallback({
      kind: 'customView',
      cacheSeed,
      format,
      filename,
      buffer,
    });
  }

  async deliverBest50Image(
    friendCode: string,
    format: ExportImageFormat = DEFAULT_EXPORT_IMAGE_FORMAT,
    filename = `best50.${format === 'png' ? 'png' : 'jpg'}`,
  ): Promise<ScoreExportDelivery> {
    const [{ scores, musicMap, chartMap, scoreVersion }, profile] =
      await Promise.all([
        this.loadData(friendCode),
        this.loadOptionalProfile(friendCode),
      ]);
    const summary = buildRatingSummary(scores, musicMap);
    if (!summary) {
      throw new NotFoundException('暂无可导出的成绩数据，请先同步成绩');
    }
    const newCards = summary.newTop.map((score) =>
      this.buildCompactCard(score, musicMap, chartMap),
    );
    const oldCards = summary.oldTop.map((score) =>
      this.buildCompactCard(score, musicMap, chartMap),
    );
    const payload = {
      rating: Math.round(summary.totalSum),
      newSum: summary.newSum,
      oldSum: summary.oldSum,
      newCards,
      oldCards,
      profile,
    };

    const cacheSeed = JSON.stringify({
      kind: 'best50',
      friendCode,
      scoreVersion,
      format,
      profile,
      rating: payload.rating,
    });

    const offloaded = await this.tryOffloadExport({
      cacheSeed,
      filename,
      format,
      buildRequest: (objectKey) => ({
        kind: 'best50',
        objectKey,
        filename,
        format,
        payload,
      }),
    });
    if (offloaded) {
      return offloaded;
    }

    ensureFontsLoaded();
    const cacheKey = this.buildBest50CacheKey(friendCode, format, payload);
    const cached = this.best50ResultCache.get(cacheKey);
    if (cached) {
      return this.deliverLocalFallback({
        kind: 'best50',
        cacheSeed,
        format,
        filename,
        buffer: cached,
      });
    }
    const rendered = await renderBest50Image(
      payload,
      (musicId) => this.loadCoverImage(musicId),
      (url) => this.loadRemoteImage(url),
      format,
    );
    this.best50ResultCache.set(cacheKey, rendered);
    return this.deliverLocalFallback({
      kind: 'best50',
      cacheSeed,
      format,
      filename,
      buffer: rendered,
    });
  }

  async deliverLevelScoresImage(
    friendCode: string,
    levelKey: string | undefined,
    format: ExportImageFormat = DEFAULT_EXPORT_IMAGE_FORMAT,
    filename = `level.${format === 'png' ? 'png' : 'jpg'}`,
  ): Promise<ScoreExportDelivery> {
    const [{ scores, musics, musicMap, scoreVersion }, profile] =
      await Promise.all([
        this.loadData(friendCode, true),
        this.loadOptionalProfile(friendCode),
      ]);
    const filteredMusics = musics.filter((m) => m.type !== 'utage');
    const filteredScores = scores.filter((s) => s.type !== 'utage');
    const buckets = buildLevelBuckets(filteredMusics, filteredScores);
    if (!buckets.length) {
      throw new NotFoundException('暂无可导出的成绩数据，请先同步成绩');
    }
    const current = buckets.find((b) => b.levelKey === levelKey) ?? buckets[0];
    const resolvedLevelKey = levelKey ?? current.levelKey;
    const rating = this.calculateCurrentRating(scores, musicMap);

    const cacheSeed = JSON.stringify({
      kind: 'level',
      friendCode,
      scoreVersion,
      levelKey: resolvedLevelKey,
      format,
      profile,
      rating,
    });

    const offloaded = await this.tryOffloadExport({
      cacheSeed,
      filename,
      format,
      buildRequest: (objectKey) => ({
        kind: 'level',
        objectKey,
        filename,
        format,
        payload: {
          bucket: slimLevelBucketForNats(current),
          levelKey: resolvedLevelKey,
          profile,
          rating,
        },
      }),
    });
    if (offloaded) {
      return offloaded;
    }

    ensureFontsLoaded();
    const buffer = await renderLevelScoresImage(
      current,
      resolvedLevelKey,
      profile,
      rating,
      (musicId) => this.loadCoverImage(musicId),
      (url) => this.loadRemoteImage(url),
      format,
    );
    return this.deliverLocalFallback({
      kind: 'level',
      cacheSeed,
      format,
      filename,
      buffer,
    });
  }

  async deliverVersionScoresImage(
    friendCode: string,
    versionKey: string | undefined,
    minLevel: number | undefined,
    plan: PlatePlan = 'jiang',
    format: ExportImageFormat = DEFAULT_EXPORT_IMAGE_FORMAT,
    filename = `version.${format === 'png' ? 'png' : 'jpg'}`,
  ): Promise<ScoreExportDelivery> {
    const [{ scores, musics, musicMap, scoreVersion }, profile] =
      await Promise.all([
        this.loadData(friendCode, true),
        this.loadOptionalProfile(friendCode),
      ]);
    const filteredMusics = musics.filter((m) => m.type !== 'utage');
    const filteredScores = scores.filter((s) => s.type !== 'utage');
    const buckets = buildVersionBuckets(filteredMusics, filteredScores);
    if (!buckets.length) {
      throw new NotFoundException('暂无可导出的成绩数据，请先同步成绩');
    }
    let current = resolveVersionBucket(buckets, versionKey);
    current = filterByMinLevel(current, minLevel);
    current = filterRemasterForVersion(current, versionKey);
    const resolvedVersionKey = versionKey ?? current.versionKey;
    const rating = this.calculateCurrentRating(scores, musicMap);

    const cacheSeed = JSON.stringify({
      kind: 'version',
      friendCode,
      scoreVersion,
      versionKey: resolvedVersionKey,
      minLevel: minLevel ?? null,
      plan,
      format,
      profile,
      rating,
    });

    const offloaded = await this.tryOffloadExport({
      cacheSeed,
      filename,
      format,
      buildRequest: (objectKey) => ({
        kind: 'version',
        objectKey,
        filename,
        format,
        payload: {
          bucket: slimVersionBucketForNats(current),
          versionKey: resolvedVersionKey,
          profile,
          rating,
          plan,
        },
      }),
    });
    if (offloaded) {
      return offloaded;
    }

    ensureFontsLoaded();
    const buffer = await renderVersionScoresImage(
      current,
      resolvedVersionKey,
      profile,
      rating,
      plan,
      (musicId) => this.loadCoverImage(musicId),
      (url) => this.loadRemoteImage(url),
      format,
    );
    return this.deliverLocalFallback({
      kind: 'version',
      cacheSeed,
      format,
      filename,
      buffer,
    });
  }

  async deliverScoreHistoryImage(
    friendCode: string,
    query: ScoreHistoryExportQuery,
    format: ExportImageFormat = DEFAULT_EXPORT_IMAGE_FORMAT,
    filename = `score-history-${query.date}.${format === 'png' ? 'png' : 'jpg'}`,
  ): Promise<ScoreExportDelivery> {
    this.assertTimeZone(query.timeZone);
    const rows = await this.scoreHistory.listRawObservedBetween(
      friendCode,
      new Date(query.start),
      new Date(query.end),
    );
    if (!rows.length) {
      throw new NotFoundException('当日暂无成绩记录，请切换其他日期');
    }
    const musics = await this.loadAllMusics();
    const { musicMap } = this.getMusicCatalog(musics);
    const mergedCards = this.mergeHistoryCards(rows, musicMap);
    const cards = query.keyChangesOnly
      ? mergedCards.filter((card) =>
          hasScoreHistoryKeyChange({
            before: card.before,
            after: card.after,
            beforeDxStar: card.beforeDxStar,
            afterDxStar: card.afterDxStar,
          }),
        )
      : mergedCards;
    if (!cards.length) {
      throw new NotFoundException('当日暂无符合筛选条件的成绩记录');
    }
    const [profile, { scores, scoreVersion }] = await Promise.all([
      this.loadOptionalProfile(friendCode),
      this.loadData(friendCode, false),
    ]);
    const rating = this.calculateCurrentRating(scores, musicMap);

    const cacheSeed = JSON.stringify({
      kind: 'history',
      friendCode,
      scoreVersion,
      query: {
        date: query.date,
        start: query.start,
        end: query.end,
        timeZone: query.timeZone,
        dayStartHour: query.dayStartHour,
        keyChangesOnly: query.keyChangesOnly,
        format: query.format,
      },
      cardCount: cards.length,
      latestObservedAt: cards[0]?.observedAt?.toISOString() ?? null,
      format,
      profile,
      rating,
    });

    const offloaded = await this.tryOffloadExport({
      cacheSeed,
      filename,
      format,
      buildRequest: (objectKey) => ({
        kind: 'history',
        objectKey,
        filename,
        format,
        payload: {
          date: query.date,
          dayStartHour: query.dayStartHour,
          timeZone: query.timeZone,
          cards: cards.map((c) => ({
            ...c,
            observedAt: c.observedAt.toISOString(),
          })),
          profile,
          rating,
        },
      }),
    });
    if (offloaded) {
      return offloaded;
    }

    ensureFontsLoaded();
    const buffer = await renderScoreHistoryImage(
      {
        date: query.date,
        dayStartHour: query.dayStartHour,
        timeZone: query.timeZone,
        cards,
        profile,
        rating,
      },
      (musicId) => this.loadCoverImage(musicId),
      (url) => this.loadRemoteImage(url),
      format,
    );
    return this.deliverLocalFallback({
      kind: 'history',
      cacheSeed,
      format,
      filename,
      buffer,
    });
  }

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID) {
      return;
    }
    this.warmupTimer = setTimeout(() => {
      this.warmupTimer = null;
      void this.warmUpCaches();
    }, COVER_WARMUP_DELAY_MS);
    this.warmupTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.warmupTimer) {
      clearTimeout(this.warmupTimer);
      this.warmupTimer = null;
    }
  }

  async warmUpCaches(): Promise<{
    target: number;
    loaded: number;
    cacheSize: number;
    elapsedMs: number;
  }> {
    const result = await warmUpScoreExportAssetsAndCovers({
      pg: this.pg,
      loadCoverImage: (musicId) => this.loadCoverImage(musicId),
      onQueryError: (err) => {
        this.logger.warn(
          `Score export warmup query failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      },
    });
    const summary = { ...result, cacheSize: this.coverCache.size };
    this.logger.log(
      `Score export cache warmup finished: loaded=${summary.loaded}/${summary.target} coverCacheSize=${summary.cacheSize} elapsedMs=${summary.elapsedMs}`,
    );
    return summary;
  }

  async generateBest50Image(
    friendCode: string,
    format: ExportImageFormat = DEFAULT_EXPORT_IMAGE_FORMAT,
  ): Promise<Buffer> {
    ensureFontsLoaded();
    const [{ scores, musicMap, chartMap }, profile] = await Promise.all([
      this.loadData(friendCode),
      this.loadOptionalProfile(friendCode),
    ]);
    const summary = buildRatingSummary(scores, musicMap);
    if (!summary) {
      throw new NotFoundException('暂无可导出的成绩数据，请先同步成绩');
    }

    const newCards = summary.newTop.map((score) =>
      this.buildCompactCard(score, musicMap, chartMap),
    );
    const oldCards = summary.oldTop.map((score) =>
      this.buildCompactCard(score, musicMap, chartMap),
    );
    const payload = {
      rating: Math.round(summary.totalSum),
      newSum: summary.newSum,
      oldSum: summary.oldSum,
      newCards,
      oldCards,
      profile,
    };
    const cacheKey = this.buildBest50CacheKey(friendCode, format, payload);
    const cached = this.best50ResultCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const rendered = await renderBest50Image(
      payload,
      (musicId) => this.loadCoverImage(musicId),
      (url) => this.loadRemoteImage(url),
      format,
    );
    this.best50ResultCache.set(cacheKey, rendered);
    return rendered;
  }

  async generateLevelScoresImage(
    friendCode: string,
    levelKey?: string,
    format: ExportImageFormat = DEFAULT_EXPORT_IMAGE_FORMAT,
  ): Promise<Buffer> {
    ensureFontsLoaded();
    const [{ scores, musics, musicMap }, profile] = await Promise.all([
      this.loadData(friendCode, true),
      this.loadOptionalProfile(friendCode),
    ]);
    const filteredMusics = musics.filter((m) => m.type !== 'utage');
    const filteredScores = scores.filter((s) => s.type !== 'utage');
    const buckets = buildLevelBuckets(filteredMusics, filteredScores);
    if (!buckets.length) {
      throw new NotFoundException('暂无可导出的成绩数据，请先同步成绩');
    }

    const current = buckets.find((b) => b.levelKey === levelKey) ?? buckets[0];
    const rating = this.calculateCurrentRating(scores, musicMap);

    return renderLevelScoresImage(
      current,
      levelKey ?? current.levelKey,
      profile,
      rating,
      (musicId) => this.loadCoverImage(musicId),
      (url) => this.loadRemoteImage(url),
      format,
    );
  }

  async generateVersionScoresImage(
    friendCode: string,
    versionKey?: string,
    minLevel?: number,
    plan: PlatePlan = 'jiang',
    format: ExportImageFormat = DEFAULT_EXPORT_IMAGE_FORMAT,
  ): Promise<Buffer> {
    ensureFontsLoaded();
    const [{ scores, musics, musicMap }, profile] = await Promise.all([
      this.loadData(friendCode, true),
      this.loadOptionalProfile(friendCode),
    ]);
    const filteredMusics = musics.filter((m) => m.type !== 'utage');
    const filteredScores = scores.filter((s) => s.type !== 'utage');
    const buckets = buildVersionBuckets(filteredMusics, filteredScores);
    if (!buckets.length) {
      throw new NotFoundException('暂无可导出的成绩数据，请先同步成绩');
    }

    let current = resolveVersionBucket(buckets, versionKey);
    current = filterByMinLevel(current, minLevel);
    current = filterRemasterForVersion(current, versionKey);

    const rating = this.calculateCurrentRating(scores, musicMap);

    return renderVersionScoresImage(
      current,
      versionKey ?? current.versionKey,
      profile,
      rating,
      plan,
      (musicId) => this.loadCoverImage(musicId),
      (url) => this.loadRemoteImage(url),
      format,
    );
  }

  async generateScoreHistoryImage(
    friendCode: string,
    query: ScoreHistoryExportQuery,
    format: ExportImageFormat = DEFAULT_EXPORT_IMAGE_FORMAT,
  ): Promise<Buffer> {
    ensureFontsLoaded();
    this.assertTimeZone(query.timeZone);
    const rows = await this.scoreHistory.listRawObservedBetween(
      friendCode,
      new Date(query.start),
      new Date(query.end),
    );
    if (!rows.length) {
      throw new NotFoundException('当日暂无成绩记录，请切换其他日期');
    }

    const musics = await this.loadAllMusics();
    const { musicMap } = this.getMusicCatalog(musics);
    const mergedCards = this.mergeHistoryCards(rows, musicMap);
    const cards = query.keyChangesOnly
      ? mergedCards.filter((card) =>
          hasScoreHistoryKeyChange({
            before: card.before,
            after: card.after,
            beforeDxStar: card.beforeDxStar,
            afterDxStar: card.afterDxStar,
          }),
        )
      : mergedCards;
    if (!cards.length) {
      throw new NotFoundException('当日暂无符合筛选条件的成绩记录');
    }
    const [profile, { scores }] = await Promise.all([
      this.loadOptionalProfile(friendCode),
      this.loadData(friendCode, false),
    ]);

    return renderScoreHistoryImage(
      {
        date: query.date,
        dayStartHour: query.dayStartHour,
        timeZone: query.timeZone,
        cards,
        profile,
        rating: this.calculateCurrentRating(scores, musicMap),
      },
      (musicId) => this.loadCoverImage(musicId),
      (url) => this.loadRemoteImage(url),
      format,
    );
  }

  private mergeHistoryCards(
    rows: ScoreChangeRow[],
    musicMap: Map<string, MusicRow>,
  ): HistoryExportCard[] {
    const groups = new Map<
      string,
      {
        newest: ScoreChangeRow;
        oldest: ScoreChangeRow;
        isNew: boolean;
      }
    >();
    for (const row of rows) {
      const key = `${row.musicId}:${row.chartIndex}:${row.type}`;
      const group = groups.get(key);
      if (group) {
        group.oldest = row;
        group.isNew ||= row.changedFields.includes('newChart');
      } else {
        groups.set(key, {
          newest: row,
          oldest: row,
          isNew: row.changedFields.includes('newChart'),
        });
      }
    }

    return [...groups.values()].map(({ newest, oldest, isNew }) => {
      const music = musicMap.get(newest.musicId);
      const chart = music?.charts?.[newest.chartIndex];
      const dxScoreMax = getDxScoreMax(chart);
      const beforeDx = parseDxScore(oldest.before?.dxScore);
      const afterDx = parseDxScore(newest.after?.dxScore);
      return {
        musicId: newest.musicId,
        chartIndex: newest.chartIndex,
        type: newest.type,
        title: music?.title ?? 'Unknown Title',
        detailLevelText:
          typeof chart?.detailLevel === 'number'
            ? chart.detailLevel.toFixed(1)
            : (chart?.level ?? '?'),
        observedAt: new Date(newest.observedAt),
        isNew,
        before: oldest.before ?? {},
        after: newest.after ?? {},
        achievementDelta: scoreValueDelta(oldest.before, newest.after, 'score'),
        dxScoreDelta: scoreValueDelta(oldest.before, newest.after, 'dxScore'),
        ratingDelta: ratingValueDelta(oldest.before, newest.after),
        beforeDxStar: dxStarForScore(beforeDx, dxScoreMax),
        afterDxStar: dxStarForScore(afterDx, dxScoreMax),
      };
    });
  }

  private assertTimeZone(timeZone: string): void {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date(0));
    } catch {
      throw new BadRequestException('时区参数无效，请刷新页面后重试');
    }
  }

  private async loadOptionalProfile(
    friendCode: string,
  ): Promise<UserNetProfile | null> {
    try {
      const user = await this.users.findByFriendCode(friendCode);
      return user?.profile ?? null;
    } catch {
      return null;
    }
  }

  private calculateCurrentRating(
    scores: SyncScore[],
    musicMap: ReadonlyMap<string, MusicRow>,
  ): number {
    return Math.round(buildRatingSummary(scores, musicMap)?.totalSum ?? 0);
  }

  async generateImagesForFriendCode(
    friendCode: string,
    outputDir: string,
    format: ExportImageFormat = DEFAULT_EXPORT_IMAGE_FORMAT,
  ): Promise<{ dir: string }> {
    const dir = outputDir || join(process.cwd(), 'score-exports');
    await mkdir(dir, { recursive: true });

    const best50 = await this.generateBest50Image(friendCode, format);
    const levelBuckets = await this.generateLevelScoresImage(
      friendCode,
      undefined,
      format,
    );
    const versionBuckets = await this.generateVersionScoresImage(
      friendCode,
      undefined,
      undefined,
      'jiang',
      format,
    );

    const ext = format === 'png' ? 'png' : 'jpg';
    await writeFile(join(dir, `best50.${ext}`), best50);
    await writeFile(join(dir, `level.${ext}`), levelBuckets);
    await writeFile(join(dir, `version.${ext}`), versionBuckets);

    return { dir };
  }

  private async loadData(friendCode: string, includeMusics = true) {
    const [sync, musics] = await Promise.all([
      this.syncs.getLatestWithScores(friendCode),
      includeMusics ? this.loadAllMusics() : Promise.resolve([] as MusicRow[]),
    ]);

    const scores: SyncScore[] = Array.isArray(sync.scores) ? sync.scores : [];
    if (!scores.length) {
      throw new NotFoundException('暂无可导出的成绩数据，请先同步成绩');
    }

    const { musicMap, chartMap } = includeMusics
      ? this.getMusicCatalog(musics)
      : {
          musicMap: new Map<string, MusicRow>(),
          chartMap: new Map<string, ChartPayload>(),
        };

    return {
      scores,
      musics,
      musicMap,
      chartMap,
      scoreVersion: sync.scoreVersion ?? 0,
    };
  }

  private getMusicCatalog(musics: MusicRow[]) {
    if (this.cachedMusicCatalog?.musics === musics) {
      return this.cachedMusicCatalog;
    }
    const musicMap = new Map<string, MusicRow>();
    const chartMap = new Map<string, ChartPayload>();
    for (const music of musics) {
      musicMap.set(music.id, music);
      const charts = music.charts ?? [];
      for (const chart of charts) {
        if (typeof chart.cid === 'string') {
          chartMap.set(chart.cid, chart);
        }
      }
    }
    this.cachedMusicCatalog = { musics, musicMap, chartMap };
    return this.cachedMusicCatalog;
  }

  private buildBest50CacheKey(
    friendCode: string,
    format: ExportImageFormat,
    payload: {
      rating: number;
      newSum: number;
      oldSum: number;
      newCards: CompactCard[];
      oldCards: CompactCard[];
      profile: UserNetProfile | null;
    },
  ): string {
    return createHash('sha256')
      .update(JSON.stringify({ friendCode, format, payload }))
      .digest('hex');
  }

  private async loadAllMusics(): Promise<MusicRow[]> {
    return (await this.musicService.findAll()) as MusicRow[];
  }

  private buildCompactCard(
    score: SyncScore,
    musicMap: Map<string, MusicRow>,
    chartMap: Map<string, ChartPayload>,
  ): CompactCard {
    const music = musicMap.get(score.musicId);
    const chart =
      typeof score.cid === 'string' ? chartMap.get(score.cid) : null;
    const dxScore = parseDxScore(score.dxScore);
    const dxScoreMax = getDxScoreMax(chart);
    const detailLevelText =
      typeof chart?.detailLevel === 'number'
        ? chart.detailLevel.toFixed(1)
        : (chart?.detailLevel ?? chart?.level ?? '?');

    return {
      musicId: score.musicId,
      chartIndex: score.chartIndex,
      type: score.type,
      score: score.score ?? null,
      dxScore: score.dxScore ?? null,
      dxScoreMax,
      dxStar:
        dxScore !== null && dxScoreMax !== null && dxScoreMax > 0
          ? getDxStar((dxScore / dxScoreMax) * 100)
          : null,
      rating: score.rating ?? null,
      fc: score.fc ?? null,
      fs: score.fs ?? null,
      title: music?.title ?? 'Unknown Title',
      detailLevelText,
    };
  }

  private async loadCoverImage(
    musicId: string,
  ): Promise<CanvasDrawable | null> {
    const cached = this.coverCache.get(musicId);
    if (cached !== undefined) {
      return cached;
    }

    const existing = this.coverInFlight.get(musicId);
    if (existing) {
      return existing;
    }

    const task = this.resolveCoverImage(musicId).finally(() => {
      if (this.coverInFlight.get(musicId) === task) {
        this.coverInFlight.delete(musicId);
      }
    });
    this.coverInFlight.set(musicId, task);
    return task;
  }

  private async resolveCoverImage(
    musicId: string,
  ): Promise<CanvasDrawable | null> {
    const local = await this.covers.getLocalPathIfExists(musicId);
    if (!local) {
      return null;
    }
    try {
      const decoded = await loadImage(local);
      const drawable = downsampleCoverImage(decoded);
      this.coverCache.set(musicId, drawable);
      return drawable;
    } catch {
      return null;
    }
  }

  /** Timeout for remote image fetches (ms) */
  private static readonly REMOTE_IMAGE_TIMEOUT_MS = 3_000;

  /** L1 in-memory cache for decoded remote images (avatar, rank icons, etc.) */
  private readonly remoteImageCache = new LruCache<
    string,
    Awaited<ReturnType<typeof loadImage>> | null
  >(100);

  /** Deduplicate concurrent remote image fetches/decodes for the same URL */
  private readonly remoteImageInFlight = new Map<
    string,
    Promise<Awaited<ReturnType<typeof loadImage>> | null>
  >();

  private remoteCacheDirReady = false;

  private getRemoteDiskCachePath(url: string): string | null {
    if (typeof this.covers?.getRemoteCacheDir !== 'function') {
      return null;
    }
    const dir = this.covers.getRemoteCacheDir();
    if (!dir) {
      return null;
    }
    const hash = createHash('sha256').update(url).digest('hex');
    return join(dir, `${hash}.bin`);
  }

  private async tryReadRemoteDiskCache(
    diskPath: string,
  ): Promise<Awaited<ReturnType<typeof loadImage>> | null> {
    try {
      const buf = await readFile(diskPath);
      if (buf.length === 0) {
        await unlink(diskPath).catch(() => {});
        return null;
      }
      return await loadImage(buf);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        await unlink(diskPath).catch(() => {});
      }
      return null;
    }
  }

  private async persistRemoteDiskCache(
    diskPath: string,
    buf: Buffer,
  ): Promise<void> {
    const tmpPath = `${diskPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      const dir = this.covers.getRemoteCacheDir();
      if (!this.remoteCacheDirReady) {
        await mkdir(dir, { recursive: true });
        this.remoteCacheDirReady = true;
      }
      await writeFile(tmpPath, buf);
      await rename(tmpPath, diskPath);
    } catch {
      await unlink(tmpPath).catch(() => {});
      // Disk cache persistence is best-effort; never fail image export on I/O errors.
    }
  }

  /**
   * Load a remote image by URL with L1 LRU + L2 shared disk cache.
   *
   * We intentionally avoid passing the URL directly to `loadImage()` because
   * its internal HTTP client (Rust/napi) bypasses Node.js DNS resolution,
   * and Docker's embedded DNS returns SERVFAIL for AAAA queries on some CDNs
   * (e.g. maimai.wahlap.com), causing ~5 s hangs per request.
   *
   * Instead we use Node.js `fetch` (which honours our dns.lookup monkey-patch
   * for IPv4-only resolution) to download the image bytes, persist valid bytes
   * to the shared disk cache under `covers/remote-cache/`, and decode them with
   * `loadImage(Buffer)`.
   */
  private async loadRemoteImage(
    url: string,
  ): Promise<Awaited<ReturnType<typeof loadImage>> | null> {
    const cached = this.remoteImageCache.get(url);
    if (cached !== undefined) {
      return cached;
    }

    const existing = this.remoteImageInFlight.get(url);
    if (existing) {
      return existing;
    }

    const task = this.resolveRemoteImage(url).finally(() => {
      if (this.remoteImageInFlight.get(url) === task) {
        this.remoteImageInFlight.delete(url);
      }
    });
    this.remoteImageInFlight.set(url, task);
    return task;
  }

  private async resolveRemoteImage(
    url: string,
  ): Promise<Awaited<ReturnType<typeof loadImage>> | null> {
    const diskPath = this.getRemoteDiskCachePath(url);
    if (diskPath) {
      const diskImg = await this.tryReadRemoteDiskCache(diskPath);
      if (diskImg) {
        this.remoteImageCache.set(url, diskImg);
        return diskImg;
      }
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(),
        ScoreExportService.REMOTE_IMAGE_TIMEOUT_MS,
      );
      const res = await observeFetch(
        {
          target: 'asset',
          apiGroup: 'score_export',
          method: 'GET',
          urlGroup: classifyImageUrl(url),
          statusCode: 0,
          durationMs: 0,
        },
        () => fetch(url, { signal: controller.signal }),
      );
      clearTimeout(timer);

      if (!res.ok) {
        this.remoteImageCache.set(url, null);
        return null;
      }

      const buf = Buffer.from(await res.arrayBuffer());
      const img = await loadImage(buf);
      if (diskPath && buf.length > 0) {
        await this.persistRemoteDiskCache(diskPath, buf);
      }
      this.remoteImageCache.set(url, img);
      return img;
    } catch {
      this.remoteImageCache.set(url, null);
      return null;
    }
  }

  private async loadIconImage(
    icon: string,
  ): Promise<Awaited<ReturnType<typeof loadImage>> | null> {
    const cached = this.iconCache.get(icon);
    if (cached !== undefined) {
      return cached;
    }

    const iconPath = join(
      process.cwd(),
      'assets',
      'icons',
      `music_icon_${icon}.png`,
    );

    try {
      const img = await loadImage(iconPath);
      this.iconCache.set(icon, img);
      return img;
    } catch {
      this.iconCache.set(icon, null);
      return null;
    }
  }
}

function classifyImageUrl(url: string): string {
  if (url.includes('wahlap')) {
    return 'maimai.asset';
  }
  if (url.includes('diving-fish')) {
    return 'diving_fish.asset';
  }
  if (url.includes('lxns')) {
    return 'lxns.asset';
  }
  return 'remote.asset';
}
