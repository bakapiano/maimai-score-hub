import type { UserNetProfile } from '../users/user.types';
import type {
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
