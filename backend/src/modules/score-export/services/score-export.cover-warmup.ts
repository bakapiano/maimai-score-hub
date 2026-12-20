import { createCanvas } from '@napi-rs/canvas';

import type { PgService } from '../../../common/pg/pg.service';
import {
  loadAsset,
  loadDiffCards,
  type CanvasDrawable,
  type CanvasImage,
} from '../rendering/score-export.assets';
import { ensureFontsLoaded } from '../rendering/score-export.fonts';

export const COVER_CACHE_SIZE = 1024;
export const COVER_CACHE_PX = 100;
export const COVER_WARMUP_DELAY_MS = 3_000;
export const COVER_WARMUP_RECENT_USERS = 60;
export const COVER_WARMUP_LIMIT = 360;
export const COVER_WARMUP_CONCURRENCY = 8;
export const BEST50_RESULT_CACHE_SIZE = 16;

const WARMUP_COVERS_SQL = `
WITH recent_users AS (
  SELECT friend_code
  FROM sync_states
  WHERE score_updated_at IS NOT NULL
  ORDER BY score_updated_at DESC
  LIMIT $1
),
hot_from_scores AS (
  SELECT u.music_id, COUNT(*)::int AS cnt
  FROM recent_users r
  JOIN user_scores u ON u.friend_code = r.friend_code
  WHERE u.rating >= 250
  GROUP BY u.music_id
)
SELECT id AS music_id
FROM (
  SELECT m.id, 1 AS priority, COALESCE(h.cnt, 0) AS score
  FROM musics m
  LEFT JOIN hot_from_scores h ON h.music_id = m.id
  WHERE m.is_new = true AND m.type <> 'utage'
  UNION ALL
  SELECT h.music_id AS id, 2 AS priority, h.cnt AS score
  FROM hot_from_scores h
  JOIN musics m ON m.id = h.music_id
  WHERE COALESCE(m.is_new, false) = false AND m.type <> 'utage'
) ranked
ORDER BY priority ASC, score DESC
LIMIT $2
`;

/**
 * Downsample decoded 400x400 cover bitmaps to 100x100 (the largest rendered
 * cover size across B50 75px, history 77px, and plate 100px cards).
 * Shrinks per-entry RGBA memory 16x (~640 KB -> ~40 KB).
 */
export function downsampleCoverImage(img: CanvasImage): CanvasDrawable {
  const width = typeof img?.width === 'number' ? img.width : 0;
  const height = typeof img?.height === 'number' ? img.height : 0;
  if (
    typeof createCanvas !== 'function' ||
    (width <= 0 && height <= 0) ||
    (width > 0 &&
      height > 0 &&
      width <= COVER_CACHE_PX &&
      height <= COVER_CACHE_PX)
  ) {
    return img;
  }

  const canvas = createCanvas(COVER_CACHE_PX, COVER_CACHE_PX);
  const ctx = canvas.getContext('2d');
  const smoothing = ctx as unknown as {
    imageSmoothingEnabled?: boolean;
    imageSmoothingQuality?: 'low' | 'medium' | 'high';
  };
  smoothing.imageSmoothingEnabled = true;
  smoothing.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, COVER_CACHE_PX, COVER_CACHE_PX);
  return canvas;
}

export async function selectWarmupCoverMusicIds(
  pg: PgService,
  recentUsers = COVER_WARMUP_RECENT_USERS,
  limit = COVER_WARMUP_LIMIT,
): Promise<string[]> {
  const rows = await pg.query<{ music_id: string }>(WARMUP_COVERS_SQL, [
    recentUsers,
    limit,
  ]);
  return rows.map((row) => row.music_id).filter(Boolean);
}

export async function warmUpScoreExportAssetsAndCovers(options: {
  pg?: PgService;
  loadCoverImage: (musicId: string) => Promise<CanvasDrawable | null>;
  onQueryError?: (err: unknown) => void;
}): Promise<{ target: number; loaded: number; elapsedMs: number }> {
  const startedAt = Date.now();
  ensureFontsLoaded();
  await Promise.all([
    loadDiffCards(),
    loadAsset('b50_bg.png'),
    loadAsset('logo.png'),
    loadAsset('design.png'),
  ]);

  let musicIds: string[] = [];
  if (options.pg && typeof options.pg.query === 'function') {
    try {
      musicIds = await selectWarmupCoverMusicIds(options.pg);
    } catch (err) {
      options.onQueryError?.(err);
    }
  }

  let loaded = 0;
  let cursor = 0;
  const workerCount = Math.min(COVER_WARMUP_CONCURRENCY, musicIds.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < musicIds.length) {
        const musicId = musicIds[cursor++];
        try {
          const cover = await options.loadCoverImage(musicId);
          if (cover) {
            loaded += 1;
          }
        } catch {
          // Best-effort warmup; ignore individual cover read errors.
        }
      }
    }),
  );

  return {
    target: musicIds.length,
    loaded,
    elapsedMs: Date.now() - startedAt,
  };
}
