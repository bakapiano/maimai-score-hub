import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { mkdir, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';

import { MusicEntity } from '../../music/schemas/music.schema';
import type { MusicDocument } from '../../music/schemas/music.schema';
import {
  buildDivingFishDocs,
  buildIdMap,
  buildLxnsDocs,
} from '../../../common/prober/id-map';
import { getLxnsSongListUrl } from '../../../common/prober/lxns/transform';
import type { LxnsApiResponse } from '../../../common/prober/lxns/transform';
import type { DivingFishItem } from '../../../common/prober/diving-fish/transform';
import { observeFetch } from '../../../common/observability/external-call-recorder';

export type SyncSummary = {
  total: number;
  saved: number;
  skipped: number;
  failed: number;
};

export type LocalBackfillSummary = {
  total: number;
  saved: number;
  skipped: number;
  failed: number;
};

type CoverFormat = 'png' | 'webp';
export type CoverSize = 'full' | 'thumb';

const THUMB_SIZE_PX = 200;
const THUMB_WEBP_QUALITY = 75;

const DIVING_FISH_MUSIC_URL =
  'https://www.diving-fish.com/api/maimaidxprober/music_data';

@Injectable()
export class CoverService {
  private readonly logger = new Logger(CoverService.name);
  private readonly divingFishCoverBase = 'https://www.diving-fish.com/covers';
  private readonly lxnsCoverBase = 'https://assets.lxns.net/maimai/jacket';
  private readonly baseDir = join(process.cwd(), 'covers');
  private readonly thumbInFlight = new Map<string, Promise<string | null>>();

  constructor(
    @InjectModel(MusicEntity.name)
    private readonly musicModel: Model<MusicDocument>,
  ) {}

  private padId(id: string) {
    return id.length < 5 ? id.padStart(5, '0') : id;
  }

  private buildLocalPath(id: string, format: CoverFormat = 'png') {
    const padded = this.padId(id);
    return join(this.baseDir, `${padded}.${format}`);
  }

  private buildThumbPath(id: string) {
    const padded = this.padId(id);
    return join(this.baseDir, `${padded}.thumb.webp`);
  }

  getRemoteCacheDir(): string {
    return join(this.baseDir, 'remote-cache');
  }

  private async pathExists(path: string): Promise<boolean> {
    try {
      await stat(path);
      return true;
    } catch {
      return false;
    }
  }

  /** diving-fish cover URL: 5-digit zero-padded id */
  private buildDivingFishUrl(divingFishId: string) {
    const padded = this.padId(divingFishId);
    return `${this.divingFishCoverBase}/${padded}.png`;
  }

  /** lxns cover URL: raw numeric song id */
  private buildLxnsUrl(lxnsId: string) {
    return `${this.lxnsCoverBase}/${lxnsId}.png!webp`;
  }

  async getLocalPathIfExists(id: string, format: CoverFormat = 'png') {
    const path = this.buildLocalPath(id, format);
    return (await this.pathExists(path)) ? path : null;
  }

  async getPreferredLocalPath(
    id: string,
    preferWebp: boolean,
    options: { size?: CoverSize; forceFormat?: CoverFormat } = {},
  ) {
    const wantWebp = options.forceFormat
      ? options.forceFormat === 'webp'
      : preferWebp;

    if (options.size === 'thumb' && wantWebp) {
      const thumbPath = await this.getOrCreateThumbPath(id);
      if (thumbPath) {
        return { path: thumbPath, format: 'webp' as const };
      }
    }

    if (wantWebp) {
      const webp = await this.getLocalPathIfExists(id, 'webp');
      if (webp) {
        return { path: webp, format: 'webp' as const };
      }
      const png = await this.getLocalPathIfExists(id, 'png');
      return png ? { path: png, format: 'png' as const } : null;
    }

    const png = await this.getLocalPathIfExists(id, 'png');
    if (png) {
      return { path: png, format: 'png' as const };
    }
    const webp = await this.getLocalPathIfExists(id, 'webp');
    return webp ? { path: webp, format: 'webp' as const } : null;
  }

  private async getOrCreateThumbPath(id: string): Promise<string | null> {
    const thumbPath = this.buildThumbPath(id);
    if (await this.pathExists(thumbPath)) {
      return thumbPath;
    }

    const key = this.padId(id);
    const existing = this.thumbInFlight.get(key);
    if (existing) {
      return existing;
    }

    const task = this.generateThumbFromLocal(id, thumbPath).finally(() => {
      if (this.thumbInFlight.get(key) === task) {
        this.thumbInFlight.delete(key);
      }
    });
    this.thumbInFlight.set(key, task);
    return task;
  }

  private async generateThumbFromLocal(
    id: string,
    thumbPath: string,
  ): Promise<string | null> {
    const sourcePath =
      (await this.getLocalPathIfExists(id, 'png')) ??
      (await this.getLocalPathIfExists(id, 'webp'));
    if (!sourcePath) {
      return null;
    }

    try {
      await sharp(sourcePath, { failOn: 'none' })
        .resize(THUMB_SIZE_PX, THUMB_SIZE_PX, { fit: 'cover' })
        .webp({ quality: THUMB_WEBP_QUALITY })
        .toFile(thumbPath);
      return thumbPath;
    } catch (err) {
      this.logger.warn(
        `Failed to generate thumb cover for id=${id}: ${(err as Error).message}`,
      );
      return null;
    }
  }

  async getCoverCount(): Promise<number> {
    try {
      const files = await readdir(this.baseDir);
      return files.filter((f) => f.endsWith('.png')).length;
    } catch {
      return 0;
    }
  }

  private async ensureDir() {
    await mkdir(this.baseDir, { recursive: true });
  }

  private async buildCrossIdMap(signal?: AbortSignal): Promise<{
    toDivingFishId: (dbId: string) => string | null;
    toLxnsId: (dbId: string) => string | null;
  }> {
    signal?.throwIfAborted();
    this.logger.log('Fetching both sources to build ID mapping...');

    const [dfRaw, lxnsRaw] = await Promise.all([
      observeFetch(
        {
          target: 'diving_fish',
          apiGroup: 'catalog',
          method: 'GET',
          urlGroup: 'diving_fish.music_data',
          statusCode: 0,
          durationMs: 0,
        },
        () => fetch(DIVING_FISH_MUSIC_URL, { signal }),
      ).then(async (r) => {
        if (!r.ok) {
          throw new Error(`diving-fish responded ${r.status}`);
        }
        const payload: unknown = await r.json();
        if (!Array.isArray(payload)) {
          throw new Error('diving-fish returned non-array music payload');
        }
        return payload as DivingFishItem[];
      }),
      observeFetch(
        {
          target: 'lxns',
          apiGroup: 'catalog',
          method: 'GET',
          urlGroup: 'lxns.song_list',
          statusCode: 0,
          durationMs: 0,
        },
        () => fetch(getLxnsSongListUrl(), { signal }),
      ).then(async (r) => {
        if (!r.ok) {
          throw new Error(`lxns responded ${r.status}`);
        }
        return r.json() as Promise<LxnsApiResponse>;
      }),
    ]);

    const dfDocs = buildDivingFishDocs(dfRaw);
    const lxDocs = buildLxnsDocs(lxnsRaw);
    const { dfToLxns } = buildIdMap(dfDocs, lxDocs);

    this.logger.log(
      `ID mapping built: ${dfToLxns.size} diving-fish↔lxns pairs`,
    );

    return {
      toDivingFishId: (dbId) => dbId,
      toLxnsId: (dbId) => dfToLxns.get(dbId) ?? null,
    };
  }

  async syncAll(signal?: AbortSignal): Promise<SyncSummary> {
    return this.doSync(false, signal);
  }

  async forceSyncAll(signal?: AbortSignal): Promise<SyncSummary> {
    return this.doSync(true, signal);
  }

  async backfillLocalVariants(
    signal?: AbortSignal,
  ): Promise<LocalBackfillSummary> {
    signal?.throwIfAborted();
    await this.ensureDir();

    const files = await readdir(this.baseDir);
    const idSet = new Set<string>();
    for (const file of files) {
      const match = /^(\d+)\.(png|webp)$/i.exec(file);
      if (!match) {
        continue;
      }
      idSet.add(match[1]);
    }

    const ids = Array.from(idSet);
    const summary: LocalBackfillSummary = {
      total: ids.length,
      saved: 0,
      skipped: 0,
      failed: 0,
    };

    let processed = 0;
    const tasks = ids.map((id) => async () => {
      signal?.throwIfAborted();
      const pngPath = this.buildLocalPath(id, 'png');
      const webpPath = this.buildLocalPath(id, 'webp');
      const [pngExists, webpExists] = await Promise.all([
        this.pathExists(pngPath),
        this.pathExists(webpPath),
      ]);

      if (pngExists && webpExists) {
        summary.skipped += 1;
      } else if (pngExists) {
        const ok = await this.convertLocalVariant(pngPath, webpPath, 'webp');
        if (ok) {
          summary.saved += 1;
        } else {
          summary.failed += 1;
        }
      } else if (webpExists) {
        const ok = await this.convertLocalVariant(webpPath, pngPath, 'png');
        if (ok) {
          summary.saved += 1;
        } else {
          summary.failed += 1;
        }
      } else {
        summary.failed += 1;
      }

      processed += 1;
      if (processed % 100 === 0 || processed === summary.total) {
        this.logger.log(
          `Local cover backfill progress: ${processed}/${summary.total} (saved=${summary.saved}, skipped=${summary.skipped}, failed=${summary.failed})`,
        );
      }
    });

    await runWithConcurrency(tasks, 8, signal);
    return summary;
  }

  private async doSync(
    force: boolean,
    signal?: AbortSignal,
  ): Promise<SyncSummary> {
    signal?.throwIfAborted();
    this.logger.log(`Using diving-fish music data source, force=${force}`);

    const musics = await this.musicModel.find().select({ id: 1 }).lean();
    const summary: SyncSummary = {
      total: musics.length,
      saved: 0,
      skipped: 0,
      failed: 0,
    };

    signal?.throwIfAborted();
    await this.ensureDir();

    const targets = await this.selectSyncTargets(
      musics,
      force,
      summary,
      signal,
    );
    if (!targets.length) {
      this.logger.log(
        `Cover sync finished without remote fetch: all ${summary.total} covers already exist.`,
      );
      return summary;
    }

    const { toDivingFishId, toLxnsId } = await this.buildCrossIdMap(signal);

    let processed = 0;
    const tasks = targets.map((m) => async () => {
      signal?.throwIfAborted();
      const dbId = String(m.id);
      const result = await this.ensureCoverVariants(
        dbId,
        force,
        toDivingFishId,
        toLxnsId,
        signal,
      );

      if (result === 'skipped') {
        summary.skipped += 1;
      } else if (result === 'saved') {
        summary.saved += 1;
      } else {
        summary.failed += 1;
      }

      processed += 1;
      if (processed % 50 === 0 || processed === targets.length) {
        this.logger.log(
          `Cover sync progress: missing=${processed}/${targets.length}, catalog=${summary.total} (saved=${summary.saved}, skipped=${summary.skipped}, failed=${summary.failed})`,
        );
      }
    });

    await runWithConcurrency(tasks, 16, signal);

    return summary;
  }

  private async selectSyncTargets<T extends { id?: unknown }>(
    musics: T[],
    force: boolean,
    summary: SyncSummary,
    signal?: AbortSignal,
  ): Promise<T[]> {
    if (force) {
      return musics;
    }

    const targets: T[] = [];
    const checks = musics.map((music) => async () => {
      signal?.throwIfAborted();
      const dbId = String(music.id);
      const [pngExists, webpExists] = await Promise.all([
        this.pathExists(this.buildLocalPath(dbId, 'png')),
        this.pathExists(this.buildLocalPath(dbId, 'webp')),
      ]);
      if (pngExists && webpExists) {
        summary.skipped += 1;
      } else {
        targets.push(music);
      }
    });
    await runWithConcurrency(checks, 32, signal);
    return targets;
  }

  private async ensureCoverVariants(
    dbId: string,
    force: boolean,
    toDivingFishId: (dbId: string) => string | null,
    toLxnsId: (dbId: string) => string | null,
    signal?: AbortSignal,
  ): Promise<'saved' | 'skipped' | 'failed'> {
    signal?.throwIfAborted();
    const pngPath = this.buildLocalPath(dbId, 'png');
    const webpPath = this.buildLocalPath(dbId, 'webp');

    const [pngExists, webpExists] = await Promise.all([
      this.pathExists(pngPath),
      this.pathExists(webpPath),
    ]);

    if (force) {
      const saved = await this.fetchAndSaveCoverVariants(
        dbId,
        toDivingFishId,
        toLxnsId,
        signal,
      );
      return saved ? 'saved' : 'failed';
    }

    if (pngExists && webpExists) {
      return 'skipped';
    }

    if (pngExists && !webpExists) {
      const generated = await this.convertLocalVariant(
        pngPath,
        webpPath,
        'webp',
      );
      if (generated) {
        return 'saved';
      }
    }

    if (webpExists && !pngExists) {
      const generated = await this.convertLocalVariant(
        webpPath,
        pngPath,
        'png',
      );
      if (generated) {
        return 'saved';
      }
    }

    const saved = await this.fetchAndSaveCoverVariants(
      dbId,
      toDivingFishId,
      toLxnsId,
      signal,
    );
    return saved ? 'saved' : 'failed';
  }

  private async convertLocalVariant(
    inputPath: string,
    outputPath: string,
    format: CoverFormat,
  ): Promise<boolean> {
    try {
      const image = sharp(inputPath, { failOn: 'none' });
      if (format === 'webp') {
        await image.webp({ quality: 78 }).toFile(outputPath);
      } else {
        await image.png().toFile(outputPath);
      }
      return true;
    } catch (err) {
      this.logger.warn(
        `Failed to convert local cover variant: ${inputPath} -> ${outputPath} (${(err as Error).message})`,
      );
      return false;
    }
  }

  private async saveCoverVariantsFromBuffer(
    dbId: string,
    sourceBuffer: Buffer,
  ): Promise<boolean> {
    const pngPath = this.buildLocalPath(dbId, 'png');
    const webpPath = this.buildLocalPath(dbId, 'webp');
    const thumbPath = this.buildThumbPath(dbId);

    try {
      const image = sharp(sourceBuffer, { failOn: 'none' });
      await Promise.all([
        image.clone().png().toFile(pngPath),
        image.clone().webp({ quality: 78 }).toFile(webpPath),
        image
          .clone()
          .resize(THUMB_SIZE_PX, THUMB_SIZE_PX, { fit: 'cover' })
          .webp({ quality: THUMB_WEBP_QUALITY })
          .toFile(thumbPath),
      ]);
      return true;
    } catch (err) {
      this.logger.warn(
        `Failed to save cover variants for dbId=${dbId}: ${(err as Error).message}`,
      );
      return false;
    }
  }

  private async fetchAndSaveCoverVariants(
    dbId: string,
    toDivingFishId: (dbId: string) => string | null,
    toLxnsId: (dbId: string) => string | null,
    signal?: AbortSignal,
  ): Promise<boolean> {
    signal?.throwIfAborted();
    const source = await this.fetchCoverSourceBuffer(
      dbId,
      toDivingFishId,
      toLxnsId,
      signal,
    );

    if (!source) {
      return false;
    }

    signal?.throwIfAborted();
    return this.saveCoverVariantsFromBuffer(dbId, source);
  }

  private async fetchCoverSourceBuffer(
    dbId: string,
    toDivingFishId: (dbId: string) => string | null,
    toLxnsId: (dbId: string) => string | null,
    signal?: AbortSignal,
  ): Promise<Buffer | null> {
    signal?.throwIfAborted();
    const sourceDbIds = buildCoverSourceDbIds(dbId);
    const attempts: string[] = [];

    for (const sourceDbId of sourceDbIds) {
      const dfId = toDivingFishId(sourceDbId);
      if (dfId) {
        attempts.push(`diving-fish:${dfId}`);
        const url = this.buildDivingFishUrl(dfId);
        try {
          const res = await observeFetch(
            {
              target: 'diving_fish',
              apiGroup: 'cover',
              method: 'GET',
              urlGroup: 'diving_fish.cover',
              statusCode: 0,
              durationMs: 0,
              attrs: { dbId, sourceDbId },
            },
            () => fetch(url, { signal }),
          );
          if (res.ok) {
            return Buffer.from(await res.arrayBuffer());
          }
        } catch {
          signal?.throwIfAborted();
        }
      }

      const mappedLxnsId = toLxnsId(sourceDbId);
      const lxId = mappedLxnsId ?? (sourceDbId === dbId ? null : sourceDbId);
      if (lxId) {
        signal?.throwIfAborted();
        attempts.push(`lxns:${lxId}`);
        const url = this.buildLxnsUrl(lxId);
        try {
          const res = await observeFetch(
            {
              target: 'lxns',
              apiGroup: 'cover',
              method: 'GET',
              urlGroup: 'lxns.cover',
              statusCode: 0,
              durationMs: 0,
              attrs: { dbId, sourceDbId },
            },
            () => fetch(url, { signal }),
          );
          const cacheControl = res.headers.get('cache-control');
          if (res.ok && cacheControl !== 'no-cache') {
            return Buffer.from(await res.arrayBuffer());
          }
        } catch {
          signal?.throwIfAborted();
        }
      }
    }

    this.logger.warn(
      `Cover not found for dbId=${dbId} (attempts=${attempts.join(',') || '?'})`,
    );
    return null;
  }
}

function buildCoverSourceDbIds(dbId: string): string[] {
  const numericId = Number(dbId);
  if (!Number.isSafeInteger(numericId) || numericId < 100_000) {
    return [dbId];
  }

  const suffix = numericId % 10_000;
  const standardId = String(suffix);
  const dxId = String(10_000 + suffix);
  const regularIds = suffix >= 1_000 ? [dxId, standardId] : [standardId, dxId];
  return [dbId, ...regularIds.filter((id) => id !== dbId)];
}

async function runWithConcurrency<T>(
  tasks: Array<() => Promise<T>>,
  limit: number,
  signal?: AbortSignal,
): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  let next = 0;

  const workers = new Array(Math.min(limit, tasks.length))
    .fill(null)
    .map(async () => {
      while (next < tasks.length) {
        signal?.throwIfAborted();
        const idx = next++;
        results[idx] = await tasks[idx]();
      }
    });

  await Promise.all(workers);
  return results;
}
