export type {
  ScoreChangeField,
  ScoreChangeSourceType,
  ScoreChangeValue,
} from '../../common/pg/schema';

export type SyncScore = {
  musicId: string;
  cid: string;
  chartIndex: number;
  type: string;
  dxScore: string | null;
  score: string | null;
  fs: string | null;
  fc: string | null;
  rating: number | null;
  isNew: boolean | null;
  playCount?: number | null;
  /** Backend time of the latest accepted observation of this chart. */
  observedAt?: Date | null;
};

export type SyncAutoExportResult = {
  divingFish?: { status: string; message?: string } | null;
  lxns?: { status: string; message?: string } | null;
};
