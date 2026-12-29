export interface UserProfile {
  id: string
  friendCode: string
  username?: string | null
  hasPassword?: boolean
  hasDivingFishImportToken?: boolean
  hasLxnsImportToken?: boolean
  hasCabinetUserId?: boolean
  autoUpdate?: boolean
  profile?: {
    username?: string | null
    playerName?: string | null
    rating?: number | null
    title?: string | null
    titleColor?: string | null
    avatarUrl?: string | null
    courseRankUrl?: string | null
    classRankUrl?: string | null
    awakeningCount?: number | null
    [key: string]: unknown
  } | null
}

export interface SyncScore {
  musicId: string
  cid?: number
  chartIndex: number
  type: string
  dxScore?: string | null
  score?: string | null
  fs?: string | null
  fc?: string | null
  rating?: number | null
  isNew?: boolean | null
  playCount?: number | null
}

export interface ProberProviderState {
  enabled: boolean
  lastSuccessVersion: number | null
  status: 'idle' | 'processing' | 'failed'
  error: string | null
  updatedAt: string | null
}

export interface LatestSyncData {
  id: string
  createdAt: string
  updatedAt: string
  lastMergedAt?: string
  scoreUpdatedAt?: string
  scoreVersion?: number
  scores?: SyncScore[]
  autoExportResult?: {
    divingFish?: { status: string; message?: string } | null
    lxns?: { status: string; message?: string } | null
  } | null
  proberExportState?: {
    providers: {
      divingFish: ProberProviderState
      lxns: ProberProviderState
    }
  } | null
}

export interface MusicChartPayload {
  cid?: number
  level?: string
  detailLevel?: number | null
  dxMax?: number | null
  notes?: number[] | unknown
  charter?: string | null
}

export interface MusicRow {
  id: string
  title: string
  type: string
  artist?: string | null
  category?: string | null
  bpm?: number | string | null
  version?: string | null
  isNew?: boolean | null
  charts?: MusicChartPayload[]
}

export interface MusicAliasEntry {
  musicId: string
  aliases: string[]
}

export interface EnrichedScoreItem {
  key: string
  rankIndex: number
  musicId: string
  title: string
  artist: string
  category: string
  version: string
  bpm: string
  charter: string
  chartIndex: number
  diffLabel: string
  diffName: string
  diffClass: string
  levelColor: string
  idColor: string
  typeLabel: string
  typeAsset: string
  isDx: boolean
  isNew: boolean
  level: string
  detailLevel: number
  detailLevelText: string
  scoreNum: number
  scoreText: string
  rankText: string
  rankClass: string
  rankAsset: string
  rating: number
  fc: string
  fcLabel: string
  fcAsset: string
  fs: string
  fsLabel: string
  fsAsset: string
  dxScore: string
  dxStarAsset: string
  coverUrl: string
  notes?: number[] | null
  ratingFloor?: number
  playCount?: number | null
  rowTintBg?: string
  played?: boolean
}

export interface DxnetScoreJob {
  id: string
  status: 'queued' | 'processing' | 'completed' | 'failed' | 'canceled'
  stage?: string | null
  error?: string | null
  errorCode?: string | null
  friendRequestSentAt?: string | null
  scoreProgress?: {
    completedDiffs: number[]
    totalDiffs: number
  } | null
  createdAt?: string
  updatedAt?: string
}

export interface DxnetRecentStats {
  completedCount: number
  failedCount: number
  successRate: number
}

export interface CabinetScoreJob {
  id: string
  method: 'cabinet_qr'
  status: 'queued' | 'processing' | 'completed' | 'failed'
  stage:
    | 'queued'
    | 'qr_auth'
    | 'preview'
    | 'login'
    | 'get_music'
    | 'logout'
    | 'cleanup'
    | 'persist'
  cleanupStatus: 'not_required' | 'pending' | 'succeeded' | 'unconfirmed'
  progress: { detailsFetched: number } | null
  syncId: string | null
  scoreCount: number | null
  error: { code: string; message: string; retryAfter?: string } | null
  createdAt: string
  updatedAt: string
}

export interface LoginByQrFastResponse {
  kind: 'fast'
  token: string
  refreshToken?: string
  user: UserProfile
}

export interface LoginByQrAsyncResponse {
  kind: 'async'
  attemptId: string
}

export interface QrLoginPollResponse {
  attemptId: string
  status: 'pending' | 'adding_rival' | 'waiting_snapshot' | 'matched' | 'failed'
  token: string | null
  refreshToken?: string | null
  error: string | null
  user?: UserProfile
}

export interface FriendLoginRequestResponse {
  skipAuth?: boolean
  token?: string | null
  refreshToken?: string | null
  jobId?: string
  botFriendCode?: string | number | null
  createdAt?: string | null
  job?: {
    status?: string | null
    stage?: string | null
    botUserFriendCode?: string | number | null
    friendRequestSentAt?: string | null
    createdAt?: string | null
    error?: string | null
    profile?: UserProfile['profile']
  }
}

export interface FriendLoginPollResponse {
  status?: string
  token?: string
  refreshToken?: string
  profile?: UserProfile['profile']
  error?: string | null
  job?: {
    status?: string | null
    stage?: string | null
    botUserFriendCode?: string | number | null
    friendRequestSentAt?: string | null
    createdAt?: string | null
    error?: string | null
    profile?: UserProfile['profile']
  }
}

export interface ScoreHistoryDayOption {
  day: string
  count: number
}

export interface ScoreHistoryCalendarResponse {
  days: ScoreHistoryDayOption[]
  hasEarlier: boolean
}

export interface ScoreChangeSnapshot {
  score?: string | null
  dxScore?: string | null
  fc?: string | null
  fs?: string | null
  rating?: number | null
}

export interface ScoreChangeItem {
  id: string
  musicId: string
  chartIndex: number
  type: string
  observedAt: string
  before: ScoreChangeSnapshot
  after: ScoreChangeSnapshot
  changedFields: string[]
  achievementDelta: number | null
  dxScoreDelta: number | null
  ratingDelta: number | null
}

export interface ScoreHistoryFeedResponse {
  items: ScoreChangeItem[]
}

export interface ScoreChangeHistoryResponse {
  items: ScoreChangeItem[]
  nextCursor: string | null
}

export interface ManualScoreUpdateItem {
  musicId: string
  chartIndex: number
  type: string
  score?: string | null
  dxScore?: string | null
  fc?: string | null
  fs?: string | null
}

export interface AuthSessionSummary {
  id: string
  deviceLabel: string
  createdAt: string
  lastUsedAt: string
  current: boolean
}

export interface StatsCardState {
  enabled: boolean
  code?: string | null
  showRating?: boolean
  showRecent?: boolean
  [key: string]: unknown
}
