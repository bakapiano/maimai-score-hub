export type CatalogChart = {
  cid?: string;
  level?: string;
  detailLevel?: number;
  notes?: unknown;
  charter?: string;
};

export type CatalogMusic = {
  id: string;
  title: string;
  type: string;
  artist?: string | null;
  category?: string | null;
  bpm?: number | string | null;
  version?: string | null;
  isNew?: boolean | null;
  charts?: CatalogChart[];
};

export type UserScoreEntry = {
  musicId: string;
  chartIndex: number;
  type?: string;
  score?: string | number | null;
  dxScore?: string | number | null;
  rating?: number | null;
  fc?: string | null;
  fs?: string | null;
};

export type UserProfileResponse = {
  id: string;
  friendCode: string;
  username?: string | null;
  hasCabinetUserId?: boolean;
  autoUpdate?: boolean;
  hasDivingFishImportToken?: boolean;
  hasLxnsImportToken?: boolean;
  profile?: {
    userName?: string | null;
    username?: string | null;
    rating?: number | null;
    trophyName?: string | null;
    courseRank?: number | string | null;
    classRank?: number | string | null;
  } | null;
};

export type LatestSyncResponse = {
  updatedAt?: string | null;
  lastSyncedAt?: string | null;
  scores?: UserScoreEntry[];
};

export type CabinetScoreJobResponse = {
  id: string;
  status: string;
  stage?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  message?: string | null;
};

export type DxnetJobResponse = {
  id: string;
  status: string;
  stage?: string | null;
  botUserFriendCode?: string | null;
  botFriendCode?: string | null;
  error?: string | null;
  errorCode?: string | null;
  message?: string | null;
};

export type ProberExportJobResponse = {
  id?: string;
  exportJobId?: string;
  provider?: string;
  status?: string;
  error?: string | null;
  message?: string | null;
};
