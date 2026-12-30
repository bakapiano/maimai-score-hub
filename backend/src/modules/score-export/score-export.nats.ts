import type { UserNetProfile } from '../users/user.types';
import type {
  ChartEntry,
  CompactCard,
  ExportImageFormat,
  HistoryExportCard,
  LevelBucket,
  PlatePlan,
  VersionBucket,
} from './score-export.types';

export const SCORE_EXPORT_RENDER_SUBJECT = 'render.score_export.v1';
export const SCORE_EXPORT_PING_SUBJECT = 'render.score_export.v1.ping';
export const SCORE_EXPORT_QUEUE_GROUP = 'score_export_workers';

/**
 * Strip non-rendering metadata (`music.charts`, `notes`, `charter`, `artist`,
 * unused score fields) before serializing `level` / `version` buckets over NATS.
 * Keeps full wire compatibility with existing `score-export-worker` consumers.
 */
export function slimChartEntryForNats(entry: ChartEntry): ChartEntry {
  const slim: ChartEntry = {
    music: {
      id: entry.music.id,
      type: entry.music.type,
      title: entry.music.title,
    } as ChartEntry['music'],
    chart: {
      level: entry.chart?.level,
      detailLevel: entry.chart?.detailLevel,
    } as ChartEntry['chart'],
    chartIndex: entry.chartIndex,
  };
  if (entry.score) {
    slim.score = {
      score: entry.score.score,
      rating: entry.score.rating,
      fc: entry.score.fc,
      fs: entry.score.fs,
    } as ChartEntry['score'];
  }
  return slim;
}

export function slimLevelBucketForNats(bucket: LevelBucket): LevelBucket {
  return {
    levelKey: bucket.levelKey,
    levelNumeric: bucket.levelNumeric,
    details: bucket.details.map((detail) => ({
      detailKey: detail.detailKey,
      detailNumeric: detail.detailNumeric,
      items: detail.items.map(slimChartEntryForNats),
    })),
  };
}

export function slimVersionBucketForNats(bucket: VersionBucket): VersionBucket {
  return {
    versionKey: bucket.versionKey,
    levels: bucket.levels.map((level) => ({
      levelKey: level.levelKey,
      levelNumeric: level.levelNumeric,
      items: level.items.map(slimChartEntryForNats),
    })),
  };
}

export type ScoreExportRenderRequest =
  | {
      kind: 'best50';
      objectKey: string;
      filename: string;
      format: ExportImageFormat;
      payload: {
        rating: number;
        newSum: number;
        oldSum: number;
        newCards: CompactCard[];
        oldCards: CompactCard[];
        profile: UserNetProfile | null;
      };
    }
  | {
      kind: 'level';
      objectKey: string;
      filename: string;
      format: ExportImageFormat;
      payload: {
        bucket: LevelBucket;
        levelKey: string;
        profile: UserNetProfile | null;
        rating: number;
      };
    }
  | {
      kind: 'version';
      objectKey: string;
      filename: string;
      format: ExportImageFormat;
      payload: {
        bucket: VersionBucket;
        versionKey: string;
        profile: UserNetProfile | null;
        rating: number;
        plan: PlatePlan;
      };
    }
  | {
      kind: 'history';
      objectKey: string;
      filename: string;
      format: ExportImageFormat;
      payload: {
        date: string;
        dayStartHour: number;
        timeZone: string;
        cards: Array<
          Omit<HistoryExportCard, 'observedAt'> & { observedAt: string }
        >;
        profile: UserNetProfile | null;
        rating: number;
      };
    }
  | {
      kind: 'customView';
      objectKey: string;
      filename: string;
      format: ExportImageFormat;
      payload: {
        viewTitle: string;
        filterSummary?: string;
        totalMatched: number;
        cards: CompactCard[];
        profile: UserNetProfile | null;
        rating: number;
      };
    };

export type ScoreExportRenderResponse =
  | {
      ok: true;
      objectKey: string;
      sizeBytes: number;
      renderMs: number;
      uploadMs: number;
      workerId: string;
    }
  | {
      ok: false;
      error: string;
      workerId?: string;
    };
