import {
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { asc, eq, inArray, sql } from 'drizzle-orm';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { URL } from 'node:url';
import type { Cache } from 'cache-manager';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { ScoreFetchTarget } from '@maimai-score-hub/shared';

import { PgService } from '../../../common/pg/pg.service';
import { catalogMeta, musics, type MusicRow } from '../../../common/pg/schema';
import { RedisService } from '../../../common/redis/redis.service';
import {
  getDivingFishSourceUrl,
  convertDivingFishItemToDocument,
  type DivingFishItem,
} from '../../../common/prober/diving-fish/transform';
import { observeFetch } from '../../../common/observability/external-call-recorder';

const MUSIC_DATA_SOURCE = 'diving-fish';
const MUSIC_UPSERT_BATCH_SIZE = 500;
const MUSIC_DELETE_BATCH_SIZE = 1000;
const MUSIC_CATALOG_META_KEY = 'music';
const CATALOG_REVISION_PUBLISH_ATTEMPTS = 2;
const MONOTONIC_SET_REVISION_LUA = [
  "local cur = tonumber(redis.call('GET', KEYS[1]))",
  'local nextRev = tonumber(ARGV[1])',
  'if (not cur) or nextRev > cur then',
  "  redis.call('SET', KEYS[1], tostring(nextRev))",
  '  return nextRev',
  'end',
  'return cur',
].join('\n');
export const MUSIC_CATALOG_REVISION_REDIS_KEY = 'music:catalog:revision';

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry === undefined) {
        continue;
      }
      normalized[key] = canonicalizeValue(entry);
    }
    return normalized;
  }
  return value;
}

function musicContentSignature(doc: {
  id: string;
  title: string;
  type: string;
  artist?: string | null;
  category?: string | null;
  bpm?: number | string | null;
  version?: string | null;
  isNew?: boolean | null;
  charts?: unknown[];
}): string {
  const charts = Array.isArray(doc.charts)
    ? doc.charts.map((chart) => {
        if (chart && typeof chart === 'object' && !Array.isArray(chart)) {
          const record = chart as Record<string, unknown>;
          return canonicalizeValue({
            ...record,
            charter: record.charter ?? null,
          });
        }
        return canonicalizeValue(chart);
      })
    : [];
  return JSON.stringify(
    canonicalizeValue({
      id: doc.id,
      title: doc.title,
      type: doc.type,
      artist: doc.artist ?? null,
      category: doc.category ?? null,
      bpm: doc.bpm ?? null,
      version: doc.version ?? null,
      isNew: doc.isNew ?? null,
      charts,
    }),
  );
}
const CATEGORY_GENRE: Record<string, number> = {
  '流行&动漫': 101,
  'niconico＆VOCALOID™': 102,
  东方Project: 103,
  其他游戏: 104,
  舞萌: 105,
  '音击/中二节奏': 106,
};
const LEVEL_PARAMETER = new Map(
  [
    '1',
    '2',
    '3',
    '4',
    '5',
    '6',
    '7',
    '7+',
    '8',
    '8+',
    '9',
    '9+',
    '10',
    '10+',
    '11',
    '11+',
    '12',
    '12+',
    '13',
    '13+',
    '14',
    '14+',
    '15',
  ].map((level, index) => [level, index + 1] as const),
);

@Injectable()
export class MusicService {
  private readonly logger = new Logger(MusicService.name);

  constructor(
    private readonly pg: PgService,
    private readonly configService: ConfigService,
    @Inject(CACHE_MANAGER)
    private readonly cache: Cache,
    @Optional()
    private readonly redis?: RedisService,
  ) {}

  async getCatalogRevision(): Promise<number | null> {
    try {
      const [row] = await this.pg.db
        .select({ revision: catalogMeta.revision })
        .from(catalogMeta)
        .where(eq(catalogMeta.key, MUSIC_CATALOG_META_KEY))
        .limit(1);
      if (!row) {
        return 0;
      }
      const parsed = Number(row.revision);
      return Number.isFinite(parsed) ? parsed : null;
    } catch (error) {
      this.logger.warn(
        `Failed to read authoritative catalog revision from PostgreSQL: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  private async fetchJson(
    url: string,
    signal?: AbortSignal,
  ): Promise<ResponseLike> {
    signal?.throwIfAborted();
    if (typeof fetch === 'function') {
      return observeFetch(
        {
          target: 'diving_fish',
          apiGroup: 'catalog',
          method: 'GET',
          urlGroup: 'diving_fish.music_data',
          statusCode: 0,
          durationMs: 0,
        },
        () => fetch(url, { signal }),
      );
    }

    // Fallback for environments without global fetch (Node <18)
    const parsed = new URL(url);
    const client = parsed.protocol === 'https:' ? httpsRequest : httpRequest;

    return new Promise<ResponseLike>((resolve, reject) => {
      const req = client(parsed, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (d: unknown) => {
          chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(String(d)));
        });
        res.on('end', () => {
          signal?.removeEventListener('abort', abortRequest);
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({
            ok:
              res.statusCode !== undefined &&
              res.statusCode >= 200 &&
              res.statusCode < 300,
            status: res.statusCode ?? 0,
            json: () => Promise.resolve(JSON.parse(body) as unknown),
          });
        });
      });
      const abortRequest = () => {
        req.destroy(this.abortError(signal));
      };
      if (signal?.aborted) {
        abortRequest();
      } else {
        signal?.addEventListener('abort', abortRequest, { once: true });
      }
      req.on('error', (error) => {
        signal?.removeEventListener('abort', abortRequest);
        reject(error);
      });
      req.end();
    });
  }

  async findAll(): Promise<MusicRow[]> {
    const revision = await this.getCatalogRevision();
    const cacheKey = revision !== null ? `music:all:v${revision}` : null;
    if (cacheKey) {
      const cached = await this.cache.get<MusicRow[]>(cacheKey);
      if (cached) {
        return cached;
      }
    }

    this.logger.log('Fetching all music data from database...');
    const result = await this.pg.db
      .select()
      .from(musics)
      .orderBy(asc(musics.id));
    this.logger.log(`Fetched ${result.length} music records.`);
    if (cacheKey) {
      await this.cache.set(cacheKey, result, 1000 * 60 * 60);
    }
    return result;
  }

  async resolveScoreFetchTargets(musicIds: string[]): Promise<{
    targets: ScoreFetchTarget[];
    missing: string[];
  }> {
    const requested = [...new Set(musicIds)];
    const requestedSet = new Set(requested);
    if (!requested.length) {
      return { targets: [], missing: [] };
    }
    const rows = await this.pg.db
      .select({
        id: musics.id,
        title: musics.title,
        type: musics.type,
        category: musics.category,
        charts: musics.charts,
      })
      .from(musics)
      .where(
        sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${musics.charts}) AS c WHERE ${inArray(sql`c->>'cid'`, requested)})`,
      );
    const resolved = new Map<string, ScoreFetchTarget>();
    for (const music of rows) {
      if (!Array.isArray(music.charts)) {
        continue;
      }
      music.charts.forEach((chart, chartIndex) => {
        const musicId = chart?.cid;
        if (!musicId || !requestedSet.has(musicId)) {
          return;
        }
        const utage = music.type === 'utage';
        resolved.set(musicId, {
          musicId,
          title: music.title,
          type: utage ? 'utage' : music.type === 'dx' ? 'dx' : 'standard',
          category: music.category ?? '',
          diff: utage ? 10 : chartIndex,
          genre: utage ? 99 : (CATEGORY_GENRE[music.category ?? ''] ?? null),
          level: utage
            ? null
            : (LEVEL_PARAMETER.get(chart.level ?? '') ?? null),
        });
      });
    }
    return {
      targets: requested.flatMap((musicId) => {
        const target = resolved.get(musicId);
        return target ? [target] : [];
      }),
      missing: requested.filter((musicId) => !resolved.has(musicId)),
    };
  }

  async syncMusicData(signal?: AbortSignal) {
    signal?.throwIfAborted();
    const sourceUrl = getDivingFishSourceUrl(this.configService);
    this.logger.log(
      `Syncing music data from ${MUSIC_DATA_SOURCE} (${sourceUrl}) ...`,
    );
    return this.syncFromDivingFish(sourceUrl, signal);
  }

  private async syncFromDivingFish(sourceUrl: string, signal?: AbortSignal) {
    let items: DivingFishItem[];

    try {
      const response = await this.fetchJson(sourceUrl, signal);
      if (!response.ok) {
        throw new Error(`Remote responded with status ${response.status}`);
      }
      const payload: unknown = await response.json();
      if (!Array.isArray(payload)) {
        throw new Error('Unexpected payload structure (not an array)');
      }
      items = payload as DivingFishItem[];
    } catch (error) {
      this.logger.error(
        'Failed to fetch music data from diving-fish',
        error instanceof Error ? error.stack : String(error),
      );
      throw new InternalServerErrorException('Fetch music data failed');
    }

    if (!items.length) {
      this.logger.warn('Music data list is empty; skipping write');
      return {
        matchedCount: 0,
        upsertedCount: 0,
        modifiedCount: 0,
        total: 0,
      };
    }

    const now = new Date();
    const documents = items.map((item) =>
      convertDivingFishItemToDocument(item, now),
    );

    signal?.throwIfAborted();
    return this.persistDocuments(documents, items.length, now, signal);
  }

  private async persistDocuments(
    documents: Array<ReturnType<typeof convertDivingFishItemToDocument>>,
    total: number,
    now: Date,
    signal?: AbortSignal,
  ) {
    try {
      const incomingById = new Map(
        documents.map((document) => [document.id, document] as const),
      );
      const existingDocs = await this.pg.db
        .select({
          id: musics.id,
          title: musics.title,
          type: musics.type,
          artist: musics.artist,
          category: musics.category,
          bpm: musics.bpm,
          version: musics.version,
          isNew: musics.isNew,
          charts: musics.charts,
          sync: musics.sync,
        })
        .from(musics);
      signal?.throwIfAborted();

      const existingSignatureById = new Map(
        existingDocs.map(
          (existing) => [existing.id, musicContentSignature(existing)] as const,
        ),
      );
      const existingSyncCreatedAtById = new Map(
        existingDocs.map(
          (existing) =>
            [existing.id, existing.sync?.createdAt ?? null] as const,
        ),
      );

      const toUpsert: typeof documents = [];
      let matchedCount = 0;
      let modifiedCount = 0;
      let upsertedCount = 0;
      for (const document of incomingById.values()) {
        const existingSignature = existingSignatureById.get(document.id);
        if (existingSignature === undefined) {
          toUpsert.push(document);
          upsertedCount += 1;
        } else if (existingSignature !== musicContentSignature(document)) {
          toUpsert.push(document);
          matchedCount += 1;
          modifiedCount += 1;
        }
      }

      const staleIds: string[] = [];
      for (const existing of existingDocs) {
        if (!incomingById.has(existing.id)) {
          staleIds.push(existing.id);
        }
      }

      const hasChanges = toUpsert.length > 0 || staleIds.length > 0;
      const writeResult = hasChanges
        ? await this.writeMusicChanges(
            toUpsert,
            staleIds,
            existingSyncCreatedAtById,
            now,
            signal,
          )
        : { removedCount: 0, revision: null };

      const summary = {
        matchedCount,
        modifiedCount,
        upsertedCount,
        removedCount: writeResult.removedCount,
        total,
      };
      this.logger.log(
        `Music data sync finished: total=${summary.total}, upserted=${summary.upsertedCount}, modified=${summary.modifiedCount}, removed=${summary.removedCount}.`,
      );
      if (hasChanges) {
        const committedRevision = writeResult.revision;
        if (committedRevision !== null) {
          await this.publishCatalogRevision(committedRevision);
        }
        await Promise.all([
          committedRevision !== null && committedRevision > 0
            ? this.cache
                .del(`music:all:v${committedRevision - 1}`)
                .catch(() => undefined)
            : Promise.resolve(),
          this.cache.del('music:all').catch(() => undefined),
        ]);
      } else {
        await this.reconcileCatalogRevisionToRedis();
      }
      return summary;
    } catch (error) {
      this.logger.error(
        'Failed to persist music data',
        error instanceof Error ? error.stack : String(error),
      );
      throw new InternalServerErrorException('Persist music data failed');
    }
  }

  private async writeMusicChanges(
    toUpsert: Array<ReturnType<typeof convertDivingFishItemToDocument>>,
    staleIds: string[],
    existingSyncCreatedAtById: ReadonlyMap<string, string | Date | null>,
    now: Date,
    signal?: AbortSignal,
  ): Promise<{ removedCount: number; revision: number }> {
    signal?.throwIfAborted();
    let removedCount = 0;
    let revision = 0;
    await this.pg.withTransaction(async (tx) => {
      for (
        let offset = 0;
        offset < toUpsert.length;
        offset += MUSIC_UPSERT_BATCH_SIZE
      ) {
        signal?.throwIfAborted();
        const batch = toUpsert.slice(offset, offset + MUSIC_UPSERT_BATCH_SIZE);
        await tx
          .insert(musics)
          .values(
            batch.map((document) => {
              const { sync: _sync, ...content } = document;
              void _sync;
              return {
                ...content,
                sync: {
                  createdAt: existingSyncCreatedAtById.get(document.id) ?? now,
                  updatedAt: now,
                  lastSyncedAt: now,
                },
              };
            }),
          )
          .onConflictDoUpdate({
            target: musics.id,
            set: {
              title: sql`excluded.title`,
              type: sql`excluded.type`,
              artist: sql`excluded.artist`,
              category: sql`excluded.category`,
              bpm: sql`excluded.bpm`,
              version: sql`excluded.version`,
              isNew: sql`excluded.is_new`,
              charts: sql`excluded.charts`,
              sync: sql`excluded.sync`,
              updatedAt: now,
            },
          });
      }

      for (
        let offset = 0;
        offset < staleIds.length;
        offset += MUSIC_DELETE_BATCH_SIZE
      ) {
        signal?.throwIfAborted();
        const batch = staleIds.slice(offset, offset + MUSIC_DELETE_BATCH_SIZE);
        const deleted = await tx
          .delete(musics)
          .where(inArray(musics.id, batch))
          .returning({ id: musics.id });
        removedCount += deleted.length;
      }

      const [metaRow] = await tx
        .insert(catalogMeta)
        .values({ key: MUSIC_CATALOG_META_KEY, revision: 1, updatedAt: now })
        .onConflictDoUpdate({
          target: catalogMeta.key,
          set: {
            revision: sql`${catalogMeta.revision} + 1`,
            updatedAt: now,
          },
        })
        .returning({ revision: catalogMeta.revision });
      revision = Number(metaRow?.revision ?? 0);
    });
    return { removedCount, revision };
  }

  private async reconcileCatalogRevisionToRedis(): Promise<void> {
    if (!this.redis) {
      return;
    }
    const durableRevision = await this.getCatalogRevision();
    if (durableRevision === null || durableRevision <= 0) {
      return;
    }
    await this.publishCatalogRevision(durableRevision);
  }

  private async publishCatalogRevision(revision: number): Promise<boolean> {
    if (!this.redis) {
      return false;
    }
    const key = this.redis.key(MUSIC_CATALOG_REVISION_REDIS_KEY);
    for (
      let attempt = 1;
      attempt <= CATALOG_REVISION_PUBLISH_ATTEMPTS;
      attempt += 1
    ) {
      try {
        await this.redis.evalScript<number>(
          MONOTONIC_SET_REVISION_LUA,
          [key],
          [String(revision)],
        );
        return true;
      } catch (error) {
        if (attempt === CATALOG_REVISION_PUBLISH_ATTEMPTS) {
          this.logger.warn(
            `Failed to publish catalog revision ${revision} to Redis: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }
    return false;
  }

  private abortError(signal?: AbortSignal): Error {
    return signal?.reason instanceof Error
      ? signal.reason
      : new Error('Music sync aborted');
  }
}

interface ResponseLike {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}
