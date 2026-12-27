/* eslint-disable max-lines */
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { and, asc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { createHash, randomUUID } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import type {
  ManualScoreUpdateItem,
  ManualScoreUpdateResponse,
  SdgbWorkerMusicEntry,
  SdgbWorkerUserMusicDetail,
} from '@maimai-score-hub/shared';

import { isEntityId, PgService, type PgTransaction } from '../../../common/pg';
import {
  catalogMeta,
  musics,
  scoreChanges,
  syncSourceReceipts,
  syncStates,
  users,
  userScores,
  type ChartPayload,
  type MusicRow,
  type NewScoreChangeRow,
  type NewUserScoreRow,
  type SyncStateRow,
  type UserScoreRow,
} from '../../../common/pg/schema';
import { RedisService } from '../../../common/redis/redis.service';
import {
  buildB50RatingSummary,
  getRating,
  normalizeAchievement,
} from '../../../common/rating';
import { convertSyncScoresToDivingFishRecords } from '../../../common/prober/diving-fish/converter';
import { uploadRecords as uploadDivingFishRecords } from '../../../common/prober/diving-fish/api';
import { convertSyncScoresToLxnsPayload } from '../../../common/prober/lxns/converter';
import { uploadLxnsScores } from '../../../common/prober/lxns/client';
import {
  ProberExportSupersededError,
  type ProberUploadOptions,
} from '../../../common/prober/prober-export.errors';
import type { UserNetProfile } from '../../users/user.types';
import type {
  ScoreChangeField,
  ScoreChangeSourceType,
  ScoreChangeValue,
  SyncAutoExportResult,
  SyncScore,
} from '../sync.types';
import {
  makeLxnsChartKey,
  ProberExportMapService,
  type ProberExportMap,
} from './prober-export-map.service';

const LXNS_SONG_NOT_FOUND_RE =
  /LXNS responded 400\b.*invalid score\b.*song not found/i;

function isLxnsSongNotFoundError(err: unknown): boolean {
  return err instanceof Error && LXNS_SONG_NOT_FOUND_RE.test(err.message);
}

type JobLike = {
  id: string;
  friendCode: string;
  jobType?: string;
  result?: unknown;
  context?: Record<string, unknown> | null;
};

type ScoreSnapshot = SyncScore;
type ObservedScoreField = 'score' | 'dxScore' | 'fc' | 'fs' | 'playCount';
// undefined means this source did not observe the field; null is an observed
// empty value. Keep partial observations partial until the transactional merge.
type ScoreObservation = Omit<SyncScore, ObservedScoreField | 'rating'> &
  Partial<Pick<SyncScore, ObservedScoreField>> & {
    detailLevel: number | null;
    /** An unplayed/empty row can reset an existing chart without seeding one. */
    onlyIfExisting?: boolean;
  };
type CurrentSync = SyncStateRow & {
  scores: SyncScore[];
};
type ScoreCommitOutcome = 'created' | 'updated' | 'no_change';
export type SyncWithScores = CurrentSync;
export type SyncCommitTxHooks = {
  beforeCommit?: (tx: PgTransaction) => Promise<void>;
  afterCommitInTx?: (
    tx: PgTransaction,
    result: {
      sync: SyncWithScores | null;
      commitOutcome: ScoreCommitOutcome;
      changedChartCount: number;
      hasUnresolvedCharts?: boolean;
    },
  ) => Promise<void>;
};
export type ScoreChangeDraft = {
  musicId: string;
  chartIndex: number;
  type: string;
  before: ScoreChangeValue;
  after: ScoreChangeValue;
  changedFields: ScoreChangeField[];
  achievementDelta: number | null;
  dxScoreDelta: number | null;
  ratingDelta: number | null;
  fcRankDelta: number | null;
  fsRankDelta: number | null;
};
type ScoreCommitBuild<T> = { delta: ScoreObservation[]; meta: T };
type ScoreCommitResult<T> = {
  sync: CurrentSync | null;
  outcome: ScoreCommitOutcome;
  changedChartCount: number;
  changes: ScoreChangeDraft[];
  beforeScoreVersion: number | null;
  afterScoreVersion: number | null;
  refreshCache: boolean;
  meta: T;
};
type SyncForExport = {
  id: string;
  friendCode: string;
  scores: SyncScore[];
};
export type CurrentExportSnapshot = {
  syncId: string;
  friendCode: string;
  scoreVersion: number;
  scores: SyncScore[];
};
type MusicCache = {
  at: number;
  catalogRevision: number | null;
  rows: MusicRow[];
  byId: Map<string, MusicRow>;
  byTitleKey: Map<string, MusicRow>;
  byCid: Map<
    string,
    { music: MusicRow; chart: ChartPayload; chartIndex: number }
  >;
};
type VsScorePayload = {
  dxScore?: string | null;
  score?: string | null;
  fs?: string | null;
  fc?: string | null;
};
type VsScoreRow = {
  category: string;
  type: string;
  title: string;
  chartIndex: number;
  payload: VsScorePayload;
};
type TargetedVsScore = {
  musicId?: unknown;
  dxScore?: unknown;
  score?: unknown;
  fs?: unknown;
  fc?: unknown;
};
type SerializedSyncScore = Omit<SyncScore, 'observedAt'> & {
  observedAt?: string | null;
};
type CachedLatestSync = {
  id: string;
  createdAt: string;
  updatedAt: string;
  lastMergedAt: string;
  scoreUpdatedAt: string;
  scoreVersion: number;
  etag: string | null;
  scores: SerializedSyncScore[];
};
type GzippedLatestSyncEnvelope = {
  v: 1;
  enc: 'gzip+b64';
  data: string;
};
type StoredLatestSyncCache = CachedLatestSync | GzippedLatestSyncEnvelope;

// Rank tables are used to validate observed flags and report signed changes.
const FC_RANK = ['fc', 'fcp', 'ap', 'app'] as const;
const FS_RANK = ['fs', 'fsp', 'fdx', 'fdxp'] as const;
const UPSERT_BATCH_SIZE = 500;
const SCORE_CHANGE_BATCH_SIZE = 500;
const SYNC_LATEST_CACHE_TTL_SECONDS = 24 * 60 * 60;
const SYNC_LATEST_CACHE_MAX_INFLATED_BYTES = 16 * 1024 * 1024;

function isGzippedLatestSyncEnvelope(
  value: unknown,
): value is GzippedLatestSyncEnvelope {
  return (
    typeof value === 'object' &&
    value !== null &&
    'enc' in value &&
    (value as { enc?: unknown }).enc === 'gzip+b64' &&
    'data' in value &&
    typeof (value as { data?: unknown }).data === 'string'
  );
}

function isCachedLatestSync(value: unknown): value is CachedLatestSync {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === 'string' &&
    typeof candidate.scoreVersion === 'number' &&
    Array.isArray(candidate.scores)
  );
}

const EMPTY_USER_NET_PROFILE: UserNetProfile = {
  avatarUrl: null,
  title: null,
  titleColor: null,
  username: null,
  rating: null,
  ratingBgUrl: null,
  courseRankUrl: null,
  classRankUrl: null,
  awakeningCount: null,
};
const EMPTY_USER_NET_PROFILE_JSON = JSON.stringify(EMPTY_USER_NET_PROFILE);

function rankIdx(table: readonly string[], v: string | null): number {
  if (v === null) {
    return -1;
  }
  const i = table.indexOf(v);
  return i < 0 ? -1 : i;
}
function observedFlag(
  table: readonly string[],
  value: unknown,
): string | null | undefined {
  if (value === null) {
    return null;
  }
  return typeof value === 'string' && table.includes(value) ? value : undefined;
}
/** Parse a numeric score string. dxScore is plain int, score is "100.3107%". */
function numScore(v: string | null): number {
  if (v === null) {
    return -Infinity;
  }
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : -Infinity;
}
function observedNumeric(value: unknown): string | null | undefined {
  if (value === null) {
    return null;
  }
  return typeof value === 'string' && numScore(value) >= 0 ? value : undefined;
}
function observedPlayCount(value: unknown): number | null | undefined {
  if (value === null) {
    return null;
  }
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value
    : undefined;
}

function validObservation(value: unknown): Date | null {
  const parsed =
    value instanceof Date
      ? value
      : typeof value === 'string' || typeof value === 'number'
        ? new Date(value)
        : null;
  return parsed && Number.isFinite(parsed.getTime()) ? parsed : null;
}

function observedVsFields(input: TargetedVsScore) {
  return {
    score: observedNumeric(input.score),
    dxScore: observedNumeric(input.dxScore),
    fc: observedFlag(FC_RANK, input.fc),
    fs: observedFlag(FS_RANK, input.fs),
  };
}

function scoreStringToAchievementInt(score: string | null): number | null {
  const normalized = normalizeAchievement(score);
  if (normalized === null) {
    return null;
  }
  return Math.round(normalized * 10000);
}

function compareScoresByChartKey(
  a: Pick<SyncScore, 'musicId' | 'chartIndex'>,
  b: Pick<SyncScore, 'musicId' | 'chartIndex'>,
): number {
  if (a.musicId !== b.musicId) {
    return a.musicId < b.musicId ? -1 : 1;
  }
  return a.chartIndex - b.chartIndex;
}

function normalizeScoreCid(score: SyncScore): SyncScore {
  return {
    ...score,
    cid: score.musicId + '_' + (score.chartIndex === 10 ? 0 : score.chartIndex),
  };
}

function userScoreRowToSyncScore(row: UserScoreRow): SyncScore {
  const base: SyncScore = {
    musicId: row.musicId,
    cid: row.cid,
    chartIndex: row.chartIndex,
    type: row.type,
    dxScore: row.dxScore ?? null,
    score: row.score ?? null,
    fs: row.fs ?? null,
    fc: row.fc ?? null,
    rating: row.rating ?? null,
    isNew: row.isNew ?? null,
  };
  if (row.playCount !== null && row.playCount !== undefined) {
    base.playCount = row.playCount;
  }
  if (row.observedAt !== null && row.observedAt !== undefined) {
    base.observedAt =
      row.observedAt instanceof Date
        ? row.observedAt
        : new Date(row.observedAt);
  }
  return base;
}

function syncScoreToUserScoreInsert(
  friendCode: string,
  score: SyncScore,
  now: Date,
): NewUserScoreRow {
  return {
    friendCode,
    musicId: score.musicId,
    chartIndex: score.chartIndex,
    type: score.type,
    cid: score.cid,
    score: score.score,
    achievement: scoreStringToAchievementInt(score.score),
    dxScore: score.dxScore,
    fc: score.fc,
    fs: score.fs,
    rating: score.rating,
    isNew: score.isNew,
    playCount: score.playCount ?? null,
    observedAt: score.observedAt ?? null,
    updatedAt: now,
  };
}

function hasScoreDataChanged(
  previous: ScoreSnapshot | undefined,
  next: Omit<ScoreSnapshot, 'observedAt'>,
): boolean {
  if (!previous) {
    return true;
  }
  return (
    previous.score !== next.score ||
    previous.dxScore !== next.dxScore ||
    previous.fc !== next.fc ||
    previous.fs !== next.fs ||
    previous.rating !== next.rating ||
    previous.cid !== next.cid ||
    previous.type !== next.type ||
    previous.isNew !== next.isNew ||
    (previous.playCount ?? null) !== (next.playCount ?? null)
  );
}

function computeSyncEtag(input: {
  id: string;
  scoreVersion: number;
  scoreUpdatedAt: Date | null;
  scoreCount: number;
}): string {
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        input.id,
        input.scoreVersion,
        input.scoreUpdatedAt?.toISOString() ?? '',
        input.scoreCount,
      ]),
    )
    .digest('hex')
    .slice(0, 16);
  return `"sync-${input.id}-v${input.scoreVersion}-${digest}"`;
}

function hasPlayStateChanged(
  previous: ScoreSnapshot,
  next: Omit<ScoreSnapshot, 'observedAt'>,
): boolean {
  return (
    previous.score !== next.score ||
    previous.dxScore !== next.dxScore ||
    previous.fc !== next.fc ||
    previous.fs !== next.fs
  );
}

/**
 * Last successful submission wins for each explicitly observed field.
 * Partial sources preserve omitted fields during transactional merge.
 * A chart timestamp represents the latest accepted play-state change of that chart;
 * unchanged charts and rating-only catalog ds recalculations keep their existing
 * observedAt to avoid PG write amplification and preserve LXNS play_time accuracy.
 */
function mergeScoreObservation(
  old: ScoreSnapshot | undefined,
  fresh: ScoreObservation,
): ScoreSnapshot {
  const score = fresh.score === undefined ? (old?.score ?? null) : fresh.score;
  const fc = fresh.fc === undefined ? (old?.fc ?? null) : fresh.fc;
  const playCount =
    fresh.playCount === undefined ? (old?.playCount ?? null) : fresh.playCount;
  const achievement = normalizeAchievement(score);
  const base: Omit<ScoreSnapshot, 'observedAt'> = {
    musicId: fresh.musicId,
    cid: fresh.cid,
    chartIndex: fresh.chartIndex,
    type: fresh.type,
    isNew: fresh.isNew,
    dxScore:
      fresh.dxScore === undefined ? (old?.dxScore ?? null) : fresh.dxScore,
    score,
    fc,
    fs: fresh.fs === undefined ? (old?.fs ?? null) : fresh.fs,
    rating:
      fresh.detailLevel !== null && achievement !== null
        ? getRating(fresh.detailLevel, achievement, fc)
        : null,
    ...(playCount !== null ? { playCount } : {}),
  };
  if (old && !hasScoreDataChanged(old, base)) {
    return old;
  }
  return {
    ...base,
    observedAt:
      old && !hasPlayStateChanged(old, base)
        ? old.observedAt
        : fresh.observedAt,
  };
}

@Injectable()
export class SyncService {
  private readonly logger = new Logger(SyncService.name);
  private musicCache: MusicCache | null = null;
  private musicCacheLoad: {
    revision: number | null;
    promise: Promise<MusicCache>;
  } | null = null;

  constructor(
    private readonly pg: PgService,
    private readonly proberExportMap: ProberExportMapService,
    @Optional() private readonly redis?: RedisService,
  ) {}

  async createFromJob(job: JobLike, opts?: { ownerUserId?: string | null }) {
    if (job.jobType && job.jobType !== 'update_score') {
      return null;
    }
    if (!job.result) {
      return null;
    }

    const mapped = await this.mapResultToScores(job.result);
    if (!mapped.scores.length) {
      this.logger.warn(
        `No scores mapped for job ${job.id}; skipping sync write.`,
      );
      return null;
    }

    const ownerUserId =
      opts?.ownerUserId !== undefined
        ? opts.ownerUserId
        : typeof job.context?.ownerUserId === 'string'
          ? job.context.ownerUserId
          : null;

    const committed = await this.commitScoreDelta({
      friendCode: job.friendCode,
      ownerUserId,
      sourceType:
        job.context?.autoUpdateFcfs === true
          ? 'auto_update_fcfs'
          : 'dxnet_update_score',
      sourceId: job.id,
      hasUnresolvedCharts: mapped.hasUnresolved,
      buildDelta: () => ({ delta: mapped.scores, meta: null }),
    });
    return committed.sync
      ? {
          ...committed.sync,
          commitOutcome: committed.outcome,
          changedChartCount: committed.changedChartCount,
          changes: committed.changes,
          hasUnresolvedCharts: mapped.hasUnresolved,
        }
      : null;
  }

  async createFromRivalMusic(
    input: {
      friendCode: string;
      sourceId: string;
      music: SdgbWorkerMusicEntry[];
      ownerUserId: string;
    },
    opts?: { ownerUserId?: string | null },
  ) {
    const rawOwnerUserId =
      opts?.ownerUserId !== undefined ? opts.ownerUserId : input.ownerUserId;
    const ownerUserId = this.normalizeOwnerUserId(rawOwnerUserId);
    if (!ownerUserId) {
      throw new BadRequestException('ownerUserId is required for rival sync');
    }

    const mapped = await this.mapRivalMusicToScores(input.music);
    if (!mapped.scores.length) {
      this.logger.warn(
        `No scores mapped for rival source ${input.sourceId}; skipping sync write.`,
      );
      return null;
    }

    const committed = await this.commitScoreDelta({
      friendCode: input.friendCode,
      ownerUserId,
      requireOwnerUserId: true,
      sourceType: 'auto_update_rival',
      sourceId: input.sourceId,
      hasUnresolvedCharts: mapped.hasUnresolved,
      buildDelta: () => ({ delta: mapped.scores, meta: null }),
    });
    return committed.sync
      ? {
          ...committed.sync,
          commitOutcome: committed.outcome,
          changedChartCount: committed.changedChartCount,
          changes: committed.changes,
          hasUnresolvedCharts: mapped.hasUnresolved,
        }
      : null;
  }

  async createFromUserMusic(input: {
    friendCode: string;
    sourceId: string;
    musicDetails: SdgbWorkerUserMusicDetail[];
    ownerUserId?: string | null;
    txHooks?: SyncCommitTxHooks;
  }) {
    const mapped = await this.mapUserMusicToScores(input.musicDetails);
    if (!mapped.scores.length) {
      this.logger.warn(
        `No scores mapped for user-music source ${input.sourceId}; skipping sync write.`,
      );
      return null;
    }

    const committed = await this.commitScoreDelta({
      friendCode: input.friendCode,
      ownerUserId: input.ownerUserId,
      sourceType: 'cabinet_qr_update',
      sourceId: input.sourceId,
      txHooks: input.txHooks,
      hasUnresolvedCharts: mapped.hasUnresolved,
      buildDelta: () => ({ delta: mapped.scores, meta: null }),
    });
    return committed.sync
      ? {
          ...committed.sync,
          commitOutcome: committed.outcome,
          changedChartCount: committed.changedChartCount,
          changes: committed.changes,
          hasUnresolvedCharts: mapped.hasUnresolved,
        }
      : null;
  }

  async createFromManualScores(input: {
    friendCode: string;
    ownerUserId: string;
    scores: readonly ManualScoreUpdateItem[];
  }): Promise<ManualScoreUpdateResponse> {
    const delta = await this.mapManualScores(input.scores);
    const sourceId = randomUUID();
    const committed = await this.commitScoreDelta({
      friendCode: input.friendCode,
      ownerUserId: input.ownerUserId,
      sourceType: 'manual_score_update',
      sourceId,
      hasUnresolvedCharts: false,
      buildDelta: () => ({ delta, meta: null }),
    });
    if (!committed.sync) {
      throw new BadRequestException({
        code: 'NO_SCORE_DATA',
        message: '未提供可合并的铺面成绩',
      });
    }

    return {
      sourceId,
      syncId: committed.sync.id,
      outcome: committed.outcome,
      submittedChartCount: input.scores.length,
      changedChartCount: committed.changedChartCount,
      scoreCount: committed.sync.scores.length,
      scoreVersion: committed.sync.scoreVersion,
    };
  }

  private async commitScoreDelta<T>(input: {
    friendCode: string;
    ownerUserId?: string | null;
    requireOwnerUserId?: boolean;
    sourceType: ScoreChangeSourceType;
    sourceId: string;
    txHooks?: SyncCommitTxHooks;
    hasUnresolvedCharts?: boolean;
    buildDelta: (
      currentScores: readonly SyncScore[],
    ) => ScoreCommitBuild<T> | Promise<ScoreCommitBuild<T>>;
  }): Promise<ScoreCommitResult<T>> {
    const ownerUserId = this.normalizeOwnerUserId(input.ownerUserId);
    if (input.requireOwnerUserId && !ownerUserId) {
      throw new BadRequestException('ownerUserId is required');
    }

    const result = await this.pg.withTransaction(
      (tx) => this.commitScoreDeltaInTx(tx, { ...input, ownerUserId }),
      { maxAttempts: 3 },
    );
    if (result.sync && result.refreshCache) {
      await this.refreshLatestCacheBestEffort(input.friendCode, result.sync);
    }
    return result;
  }

  // Single PG ACID transaction: invoke optional beforeCommit hook (e.g. SDGB
  // execution-token lock), lock users FIRST (matching AccountDeletionService
  // lock order: users -> sync_states -> sync_source_receipts -> user_scores -> score_changes),
  // claim (source_type, source_id) idempotency receipt, diff & upsert ONLY changed charts,
  // insert score_changes, conditionally update users.profile.rating when changed,
  // and invoke optional afterCommitInTx hook before committing.
  private async commitScoreDeltaInTx<T>(
    tx: PgTransaction,
    input: {
      friendCode: string;
      ownerUserId: string | null;
      requireOwnerUserId?: boolean;
      sourceType: ScoreChangeSourceType;
      sourceId: string;
      txHooks?: SyncCommitTxHooks;
      hasUnresolvedCharts?: boolean;
      buildDelta: (
        currentScores: readonly SyncScore[],
      ) => ScoreCommitBuild<T> | Promise<ScoreCommitBuild<T>>;
    },
  ): Promise<ScoreCommitResult<T>> {
    if (input.txHooks?.beforeCommit) {
      await input.txHooks.beforeCommit(tx);
    }

    const result = await this.executeScoreDeltaInTx(tx, input);

    if (input.txHooks?.afterCommitInTx) {
      await input.txHooks.afterCommitInTx(tx, {
        sync: result.sync,
        commitOutcome: result.outcome,
        changedChartCount: result.changedChartCount,
        ...(input.hasUnresolvedCharts !== undefined
          ? { hasUnresolvedCharts: input.hasUnresolvedCharts }
          : {}),
      });
    }

    return result;
  }

  private async executeScoreDeltaInTx<T>(
    tx: PgTransaction,
    input: {
      friendCode: string;
      ownerUserId: string | null;
      requireOwnerUserId?: boolean;
      sourceType: ScoreChangeSourceType;
      sourceId: string;
      hasUnresolvedCharts?: boolean;
      buildDelta: (
        currentScores: readonly SyncScore[],
      ) => ScoreCommitBuild<T> | Promise<ScoreCommitBuild<T>>;
    },
  ): Promise<ScoreCommitResult<T>> {
    const owner = await this.lockOwnerUserInTx(
      tx,
      input.friendCode,
      input.ownerUserId,
      input.requireOwnerUserId,
    );
    const [lockedState] = await tx
      .select()
      .from(syncStates)
      .where(eq(syncStates.friendCode, input.friendCode))
      .for('update');

    const previousScores: SyncScore[] = lockedState
      ? (
          await tx
            .select()
            .from(userScores)
            .where(eq(userScores.friendCode, input.friendCode))
            .orderBy(asc(userScores.musicId), asc(userScores.chartIndex))
        ).map(userScoreRowToSyncScore)
      : [];

    const built = await input.buildDelta(previousScores);
    const observedAt = new Date();
    const observedDelta = built.delta.map((score) => ({
      ...score,
      observedAt: validObservation(score.observedAt) ?? observedAt,
    }));
    const { merged, upserts } = this.mergeWithPrevious(
      previousScores,
      observedDelta,
    );

    if (!lockedState && !merged.length) {
      return {
        sync: null,
        outcome: 'no_change',
        changedChartCount: 0,
        changes: [],
        beforeScoreVersion: null,
        afterScoreVersion: null,
        refreshCache: false,
        meta: built.meta,
      };
    }

    const changes = this.diffScores(previousScores, merged);

    const claimed = await this.claimSourceReceiptInTx(tx, {
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      friendCode: input.friendCode,
      committedAt: observedAt,
      hasUnresolvedCharts: input.hasUnresolvedCharts ?? null,
      changedChartCount: changes.length,
    });
    if (!claimed) {
      return {
        sync: lockedState ? { ...lockedState, scores: previousScores } : null,
        outcome: 'no_change',
        changedChartCount: 0,
        changes: [],
        beforeScoreVersion: lockedState?.scoreVersion ?? null,
        afterScoreVersion: lockedState?.scoreVersion ?? null,
        refreshCache: false,
        meta: built.meta,
      };
    }

    if (!lockedState) {
      return this.createInitialSyncInTx(tx, {
        owner,
        friendCode: input.friendCode,
        ownerUserId: input.ownerUserId,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        observedAt,
        merged,
        upserts,
        changes,
        meta: built.meta,
      });
    }

    return this.updateExistingSyncInTx(tx, {
      owner,
      lockedState,
      friendCode: input.friendCode,
      ownerUserId: input.ownerUserId,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      observedAt,
      merged,
      upserts,
      changes,
      meta: built.meta,
    });
  }

  private async lockOwnerUserInTx(
    tx: PgTransaction,
    friendCode: string,
    ownerUserId: string | null,
    requireOwnerUserId = false,
  ): Promise<{
    id: string;
    profile: UserNetProfile | null;
    profileRatingScoreVersion: number | null;
  }> {
    if (requireOwnerUserId && !ownerUserId) {
      throw new NotFoundException('User not found');
    }
    const [owner] = await tx
      .select({
        id: users.id,
        profile: users.profile,
        profileRatingScoreVersion: users.profileRatingScoreVersion,
      })
      .from(users)
      .where(eq(users.friendCode, friendCode))
      .for('update');

    if (!owner || (ownerUserId && owner.id !== ownerUserId)) {
      throw new NotFoundException('User not found');
    }
    return owner;
  }

  private async claimSourceReceiptInTx(
    tx: PgTransaction,
    input: {
      sourceType: ScoreChangeSourceType;
      sourceId: string;
      friendCode: string;
      committedAt: Date;
      hasUnresolvedCharts: boolean | null;
      changedChartCount: number;
    },
  ): Promise<boolean> {
    const claimed = await tx
      .insert(syncSourceReceipts)
      .values(input)
      .onConflictDoNothing({
        target: [syncSourceReceipts.sourceType, syncSourceReceipts.sourceId],
      })
      .returning({ sourceId: syncSourceReceipts.sourceId });
    return claimed.length > 0;
  }

  private async updateExistingSyncInTx<T>(
    tx: PgTransaction,
    input: {
      owner: {
        profile: UserNetProfile | null;
        profileRatingScoreVersion: number | null;
      };
      lockedState: SyncStateRow;
      friendCode: string;
      ownerUserId: string | null;
      sourceType: ScoreChangeSourceType;
      sourceId: string;
      observedAt: Date;
      merged: SyncScore[];
      upserts: SyncScore[];
      changes: ScoreChangeDraft[];
      meta: T;
    },
  ): Promise<ScoreCommitResult<T>> {
    const { changes } = input;
    const changedChartCount = changes.length;
    const hasScoreChanges = changedChartCount > 0 || input.upserts.length > 0;
    const beforeScoreVersion = input.lockedState.scoreVersion ?? 0;
    const afterScoreVersion = hasScoreChanges
      ? beforeScoreVersion + 1
      : beforeScoreVersion;
    const nextScoreUpdatedAt =
      changedChartCount > 0
        ? input.observedAt
        : input.lockedState.scoreUpdatedAt;
    const nextOwnerUserId =
      input.ownerUserId ?? input.lockedState.ownerUserId ?? null;
    const etag =
      hasScoreChanges || !input.lockedState.etag
        ? computeSyncEtag({
            id: input.lockedState.id,
            scoreVersion: afterScoreVersion,
            scoreUpdatedAt: nextScoreUpdatedAt,
            scoreCount: input.merged.length,
          })
        : input.lockedState.etag;

    const [updatedState] = await tx
      .update(syncStates)
      .set({
        ownerUserId: nextOwnerUserId,
        jobId: input.sourceId,
        scoreVersion: afterScoreVersion,
        etag,
        lastSourceType: input.sourceType,
        lastSourceId: input.sourceId,
        lastMergedAt: input.observedAt,
        scoreUpdatedAt: nextScoreUpdatedAt,
        updatedAt: input.observedAt,
      })
      .where(eq(syncStates.friendCode, input.friendCode))
      .returning();

    if (input.upserts.length > 0) {
      await this.upsertUserScoresInTx(
        tx,
        input.friendCode,
        input.upserts,
        input.observedAt,
      );
    }

    if (changedChartCount > 0) {
      await this.insertScoreChangesInTx(tx, {
        friendCode: input.friendCode,
        syncId: updatedState.id,
        ownerUserId: nextOwnerUserId,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        beforeScoreVersion,
        afterScoreVersion,
        observedAt: input.observedAt,
        changes,
      });
    }

    await this.refreshProfileRatingIfChangedInTx(
      tx,
      input.owner,
      input.friendCode,
      input.merged,
      afterScoreVersion,
    );

    return {
      sync: { ...updatedState, scores: input.merged },
      outcome: changedChartCount > 0 ? 'updated' : 'no_change',
      changedChartCount,
      changes,
      beforeScoreVersion,
      afterScoreVersion,
      refreshCache: hasScoreChanges || etag !== input.lockedState.etag,
      meta: input.meta,
    };
  }

  private async createInitialSyncInTx<T>(
    tx: PgTransaction,
    input: {
      owner: {
        profile: UserNetProfile | null;
        profileRatingScoreVersion: number | null;
      };
      friendCode: string;
      ownerUserId: string | null;
      sourceType: ScoreChangeSourceType;
      sourceId: string;
      observedAt: Date;
      merged: SyncScore[];
      upserts: SyncScore[];
      changes: ScoreChangeDraft[];
      meta: T;
    },
  ): Promise<ScoreCommitResult<T>> {
    const syncId = randomUUID();
    const scoreVersion = 0;
    const etag = computeSyncEtag({
      id: syncId,
      scoreVersion,
      scoreUpdatedAt: input.observedAt,
      scoreCount: input.merged.length,
    });

    const [createdState] = await tx
      .insert(syncStates)
      .values({
        friendCode: input.friendCode,
        id: syncId,
        ownerUserId: input.ownerUserId,
        jobId: input.sourceId,
        scoreVersion,
        etag,
        lastSourceType: input.sourceType,
        lastSourceId: input.sourceId,
        lastMergedAt: input.observedAt,
        scoreUpdatedAt: input.observedAt,
        createdAt: input.observedAt,
        updatedAt: input.observedAt,
      })
      .returning();

    await this.upsertUserScoresInTx(
      tx,
      input.friendCode,
      input.upserts,
      input.observedAt,
    );
    const { changes } = input;
    // Initial baseline sync populates user_scores only; skip inserting
    // thousands of pre-existing charts into score_changes so score history
    // and calendar heatmaps only record real post-baseline play deltas.
    await this.refreshProfileRatingIfChangedInTx(
      tx,
      input.owner,
      input.friendCode,
      input.merged,
      scoreVersion,
    );

    return {
      sync: { ...createdState, scores: input.merged },
      outcome: 'created',
      changedChartCount: changes.length,
      changes,
      beforeScoreVersion: null,
      afterScoreVersion: scoreVersion,
      refreshCache: true,
      meta: input.meta,
    };
  }

  private async upsertUserScoresInTx(
    tx: PgTransaction,
    friendCode: string,
    scores: readonly SyncScore[],
    now: Date,
  ): Promise<void> {
    if (!scores.length) {
      return;
    }
    for (let offset = 0; offset < scores.length; offset += UPSERT_BATCH_SIZE) {
      const batch = scores
        .slice(offset, offset + UPSERT_BATCH_SIZE)
        .map((score) => syncScoreToUserScoreInsert(friendCode, score, now));
      await tx
        .insert(userScores)
        .values(batch)
        .onConflictDoUpdate({
          target: [
            userScores.friendCode,
            userScores.musicId,
            userScores.chartIndex,
          ],
          set: {
            type: sql`excluded.type`,
            cid: sql`excluded.cid`,
            score: sql`excluded.score`,
            achievement: sql`excluded.achievement`,
            dxScore: sql`excluded.dx_score`,
            fc: sql`excluded.fc`,
            fs: sql`excluded.fs`,
            rating: sql`excluded.rating`,
            isNew: sql`excluded.is_new`,
            playCount: sql`COALESCE(excluded.play_count, ${userScores.playCount})`,
            observedAt: sql`excluded.observed_at`,
            updatedAt: sql`excluded.updated_at`,
          },
        });
    }
  }

  private async insertScoreChangesInTx(
    tx: PgTransaction,
    input: {
      friendCode: string;
      syncId: string;
      ownerUserId: string | null;
      sourceType: ScoreChangeSourceType;
      sourceId: string;
      beforeScoreVersion: number | null;
      afterScoreVersion: number;
      observedAt: Date;
      changes: ScoreChangeDraft[];
    },
  ): Promise<void> {
    if (!input.changes.length) {
      return;
    }
    const changeSetId = randomUUID();
    for (
      let offset = 0;
      offset < input.changes.length;
      offset += SCORE_CHANGE_BATCH_SIZE
    ) {
      const batch: NewScoreChangeRow[] = input.changes
        .slice(offset, offset + SCORE_CHANGE_BATCH_SIZE)
        .map((change) => ({
          id: randomUUID(),
          changeSetId,
          friendCode: input.friendCode,
          ownerUserId: input.ownerUserId,
          observedAt: input.observedAt,
          sourceType: input.sourceType,
          sourceId: input.sourceId,
          syncId: input.syncId,
          beforeScoreVersion: input.beforeScoreVersion,
          afterScoreVersion: input.afterScoreVersion,
          musicId: change.musicId,
          chartIndex: change.chartIndex,
          type: change.type,
          before: change.before,
          after: change.after,
          changedFields: change.changedFields,
          achievementDelta: change.achievementDelta,
          dxScoreDelta:
            change.dxScoreDelta === null
              ? null
              : Math.round(change.dxScoreDelta),
          ratingDelta: change.ratingDelta,
          fcRankDelta: change.fcRankDelta,
          fsRankDelta: change.fsRankDelta,
          createdAt: input.observedAt,
        }));
      await tx.insert(scoreChanges).values(batch);
    }
  }

  private async refreshProfileRatingIfChangedInTx(
    tx: PgTransaction,
    owner: {
      profile: UserNetProfile | null;
      profileRatingScoreVersion: number | null;
    },
    friendCode: string,
    scores: readonly SyncScore[],
    scoreVersion: number,
  ): Promise<void> {
    // Read current IDs directly inside tx: the score-import metadata cache can
    // still contain a song removed by a recent catalog sync.
    const catalogRows = await tx.select({ id: musics.id }).from(musics);
    const summary = buildB50RatingSummary(
      scores,
      new Set(catalogRows.map((music) => music.id)),
    );
    const rating = Math.round(summary.totalSum);

    const currentRating =
      owner.profile && typeof owner.profile === 'object'
        ? owner.profile.rating
        : null;
    const versionMatches =
      owner.profileRatingScoreVersion !== null &&
      owner.profileRatingScoreVersion >= scoreVersion;
    if (currentRating === rating && versionMatches) {
      return;
    }

    await tx
      .update(users)
      .set({
        profile: sql`(${sql.raw(`'${EMPTY_USER_NET_PROFILE_JSON}'::jsonb`)} || CASE WHEN jsonb_typeof(${users.profile}) = 'object' THEN ${users.profile} ELSE '{}'::jsonb END || jsonb_build_object('rating', ${rating}::int))`,
        profileRatingScoreVersion: scoreVersion,
      })
      .where(
        and(
          eq(users.friendCode, friendCode),
          or(
            isNull(users.profileRatingScoreVersion),
            lte(users.profileRatingScoreVersion, scoreVersion),
          ),
          or(
            sql`(${users.profile} ->> 'rating') IS DISTINCT FROM ${String(rating)}`,
            sql`${users.profileRatingScoreVersion} IS DISTINCT FROM ${scoreVersion}`,
          ),
        ),
      );
  }

  async getLatestMeta(friendCode: string) {
    const [sync] = await this.pg.db
      .select({
        id: syncStates.id,
        createdAt: syncStates.createdAt,
        updatedAt: syncStates.updatedAt,
        lastMergedAt: syncStates.lastMergedAt,
        scoreUpdatedAt: syncStates.scoreUpdatedAt,
        scoreVersion: syncStates.scoreVersion,
      })
      .from(syncStates)
      .where(eq(syncStates.friendCode, friendCode))
      .limit(1);

    if (!sync) {
      throw new NotFoundException('No sync found');
    }

    return {
      id: sync.id,
      createdAt: sync.createdAt,
      updatedAt: sync.updatedAt,
      lastMergedAt: sync.lastMergedAt ?? sync.updatedAt ?? sync.createdAt,
      scoreUpdatedAt: sync.scoreUpdatedAt ?? sync.updatedAt ?? sync.createdAt,
      scoreVersion: sync.scoreVersion ?? 0,
    };
  }

  async getLatestWithScores(friendCode: string) {
    const snapshot = await this.loadConsistentSnapshot({
      friendCode,
      notFoundMessage: 'No sync found',
      populateCache: true,
    });
    const { state } = snapshot;

    return {
      id: state.id,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
      lastMergedAt: state.lastMergedAt ?? state.updatedAt ?? state.createdAt,
      scoreUpdatedAt:
        state.scoreUpdatedAt ?? state.updatedAt ?? state.createdAt,
      scoreVersion: state.scoreVersion ?? 0,
      scores: snapshot.scores.map(normalizeScoreCid),
    };
  }

  private async loadConsistentSnapshot(input: {
    friendCode: string;
    syncId?: string;
    notFoundMessage: string;
    populateCache: boolean;
  }): Promise<{
    state: Pick<
      SyncStateRow,
      | 'id'
      | 'friendCode'
      | 'createdAt'
      | 'updatedAt'
      | 'lastMergedAt'
      | 'scoreUpdatedAt'
      | 'scoreVersion'
      | 'etag'
    >;
    scores: SyncScore[];
  }> {
    const whereClause = input.syncId
      ? and(
          eq(syncStates.friendCode, input.friendCode),
          eq(syncStates.id, input.syncId),
        )
      : eq(syncStates.friendCode, input.friendCode);

    // Fast path: check sync_states + version/etag-fenced Redis cache.
    // Because the Redis envelope is written from one consistent snapshot and
    // carries (id, scoreVersion, etag), a match guarantees zero version skew.
    if (this.redis) {
      const [fastState] = await this.pg.db
        .select({
          id: syncStates.id,
          friendCode: syncStates.friendCode,
          createdAt: syncStates.createdAt,
          updatedAt: syncStates.updatedAt,
          lastMergedAt: syncStates.lastMergedAt,
          scoreUpdatedAt: syncStates.scoreUpdatedAt,
          scoreVersion: syncStates.scoreVersion,
          etag: syncStates.etag,
        })
        .from(syncStates)
        .where(whereClause)
        .limit(1);

      if (!fastState) {
        throw new NotFoundException(input.notFoundMessage);
      }

      const cached = await this.readLatestCacheBestEffort(input.friendCode);
      if (
        cached &&
        cached.id === fastState.id &&
        cached.scoreVersion === (fastState.scoreVersion ?? 0) &&
        (cached.etag ?? null) === (fastState.etag ?? null)
      ) {
        return {
          state: fastState,
          scores: cached.scores.map((score) => this.deserializeScore(score)),
        };
      }
    }

    // Cache miss (or Redis unavailable): read sync_states and user_scores in
    // ONE repeatable-read transaction so metadata and scores come from the
    // exact same committed PG snapshot, deterministically ordered by PK (B3/B7).
    const snapshot = await this.pg.withTransaction(
      async (tx) => {
        const [state] = await tx
          .select({
            id: syncStates.id,
            friendCode: syncStates.friendCode,
            createdAt: syncStates.createdAt,
            updatedAt: syncStates.updatedAt,
            lastMergedAt: syncStates.lastMergedAt,
            scoreUpdatedAt: syncStates.scoreUpdatedAt,
            scoreVersion: syncStates.scoreVersion,
            etag: syncStates.etag,
          })
          .from(syncStates)
          .where(whereClause)
          .limit(1);

        if (!state) {
          throw new NotFoundException(input.notFoundMessage);
        }

        const scoreRows = await tx
          .select()
          .from(userScores)
          .where(eq(userScores.friendCode, input.friendCode))
          .orderBy(asc(userScores.musicId), asc(userScores.chartIndex));

        return {
          state,
          scores: scoreRows
            .map(userScoreRowToSyncScore)
            .sort(compareScoresByChartKey),
        };
      },
      { isolationLevel: 'repeatable read' },
    );

    if (input.populateCache && !input.syncId) {
      await this.writeLatestCacheBestEffort(input.friendCode, {
        id: snapshot.state.id,
        createdAt: snapshot.state.createdAt,
        updatedAt: snapshot.state.updatedAt,
        lastMergedAt:
          snapshot.state.lastMergedAt ??
          snapshot.state.updatedAt ??
          snapshot.state.createdAt,
        scoreUpdatedAt:
          snapshot.state.scoreUpdatedAt ??
          snapshot.state.updatedAt ??
          snapshot.state.createdAt,
        scoreVersion: snapshot.state.scoreVersion ?? 0,
        etag: snapshot.state.etag ?? null,
        scores: snapshot.scores.map(normalizeScoreCid),
      });
    }

    return snapshot;
  }

  async invalidateLatestCache(friendCode: string): Promise<void> {
    if (!this.redis) {
      return;
    }
    try {
      await this.redis.del(this.latestCacheKey(friendCode));
    } catch (error) {
      this.logger.warn(
        `Failed to invalidate sync cache for ${friendCode}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async updateAutoExportResultBySyncId(
    syncId: string,
    autoExportResult: SyncAutoExportResult,
  ) {
    await this.pg.db
      .update(syncStates)
      .set({ autoExportResult })
      .where(eq(syncStates.id, syncId));
  }

  async hasSync(friendCode: string): Promise<boolean> {
    const [sync] = await this.pg.db
      .select({ id: syncStates.id })
      .from(syncStates)
      .where(eq(syncStates.friendCode, friendCode))
      .limit(1);
    return Boolean(sync);
  }

  async getLatestSyncId(friendCode: string): Promise<string> {
    const [sync] = await this.pg.db
      .select({ id: syncStates.id })
      .from(syncStates)
      .where(eq(syncStates.friendCode, friendCode))
      .limit(1);
    if (!sync) {
      throw new NotFoundException('Sync not found');
    }
    return sync.id;
  }

  private latestCacheKey(friendCode: string): string {
    return this.redis
      ? this.redis.key(`sync:latest:${friendCode}`)
      : `sync:latest:${friendCode}`;
  }

  private serializeScore(score: SyncScore): SerializedSyncScore {
    const { observedAt, ...rest } = score;
    return {
      ...rest,
      ...(observedAt !== undefined
        ? {
            observedAt:
              observedAt instanceof Date
                ? observedAt.toISOString()
                : observedAt,
          }
        : {}),
    };
  }

  private deserializeScore(score: SerializedSyncScore): SyncScore {
    const { observedAt, ...rest } = score;
    const base: SyncScore = { ...rest };
    if (observedAt !== undefined) {
      base.observedAt =
        observedAt === null ? null : (validObservation(observedAt) ?? null);
    }
    return base;
  }

  private async readLatestCacheBestEffort(
    friendCode: string,
  ): Promise<CachedLatestSync | null> {
    if (!this.redis) {
      return null;
    }
    const key = this.latestCacheKey(friendCode);
    try {
      const stored = await this.redis.getJson<StoredLatestSyncCache>(key);
      if (!stored) {
        return null;
      }
      const decoded = this.decodeLatestCacheEntry(stored);
      if (!decoded) {
        this.logger.warn(
          `Corrupt sync cache payload for ${friendCode}; evicting key`,
        );
        await this.redis.del(key).catch(() => undefined);
        return null;
      }
      return decoded;
    } catch (error) {
      this.logger.warn(
        `Sync cache read failed for ${friendCode}: ${error instanceof Error ? error.message : String(error)}`,
      );
      await this.redis.del(key).catch(() => undefined);
      return null;
    }
  }

  private decodeLatestCacheEntry(
    stored: StoredLatestSyncCache,
  ): CachedLatestSync | null {
    if (isGzippedLatestSyncEnvelope(stored)) {
      const inflated = gunzipSync(Buffer.from(stored.data, 'base64'), {
        maxOutputLength: SYNC_LATEST_CACHE_MAX_INFLATED_BYTES,
      }).toString('utf8');
      const parsed: unknown = JSON.parse(inflated);
      return isCachedLatestSync(parsed) ? parsed : null;
    }
    return isCachedLatestSync(stored) ? stored : null;
  }

  private async refreshLatestCacheBestEffort(
    friendCode: string,
    sync: CurrentSync,
  ): Promise<void> {
    await this.writeLatestCacheBestEffort(friendCode, {
      id: sync.id,
      createdAt: sync.createdAt,
      updatedAt: sync.updatedAt,
      lastMergedAt: sync.lastMergedAt ?? sync.updatedAt ?? sync.createdAt,
      scoreUpdatedAt: sync.scoreUpdatedAt ?? sync.updatedAt ?? sync.createdAt,
      scoreVersion: sync.scoreVersion ?? 0,
      etag: sync.etag ?? null,
      scores: sync.scores.map(normalizeScoreCid),
    });
  }

  private async writeLatestCacheBestEffort(
    friendCode: string,
    payload: {
      id: string;
      createdAt: Date;
      updatedAt: Date;
      lastMergedAt: Date;
      scoreUpdatedAt: Date;
      scoreVersion: number;
      etag: string | null;
      scores: SyncScore[];
    },
  ): Promise<void> {
    if (!this.redis) {
      return;
    }
    const key = this.latestCacheKey(friendCode);
    const serialized: CachedLatestSync = {
      id: payload.id,
      createdAt: payload.createdAt.toISOString(),
      updatedAt: payload.updatedAt.toISOString(),
      lastMergedAt: payload.lastMergedAt.toISOString(),
      scoreUpdatedAt: payload.scoreUpdatedAt.toISOString(),
      scoreVersion: payload.scoreVersion,
      etag: payload.etag,
      scores: payload.scores.map((score) => this.serializeScore(score)),
    };
    try {
      const compressed = gzipSync(
        Buffer.from(JSON.stringify(serialized), 'utf8'),
      );
      const envelope: GzippedLatestSyncEnvelope = {
        v: 1,
        enc: 'gzip+b64',
        data: compressed.toString('base64'),
      };
      await this.redis.setJson(key, envelope, {
        ttlSeconds: SYNC_LATEST_CACHE_TTL_SECONDS,
      });
    } catch (error) {
      this.logger.warn(
        `Sync cache write failed for ${friendCode}: ${error instanceof Error ? error.message : String(error)}`,
      );
      await this.redis.del(key).catch(() => undefined);
    }
  }

  private mergeWithPrevious(
    previousScores: SyncScore[] | undefined,
    newScores: ScoreObservation[],
  ): { merged: ScoreSnapshot[]; upserts: ScoreSnapshot[] } {
    const previousByKey = new Map<string, ScoreSnapshot>();
    const merged = new Map<string, ScoreSnapshot>();
    if (Array.isArray(previousScores)) {
      for (const s of previousScores) {
        const key = `${s.musicId}::${s.chartIndex}`;
        previousByKey.set(key, s);
        merged.set(key, s);
      }
    }
    const touchedKeys = new Set<string>();
    for (const s of newScores) {
      const key = `${s.musicId}::${s.chartIndex}`;
      const old = merged.get(key);
      if (s.onlyIfExisting && !old) {
        continue;
      }
      merged.set(key, mergeScoreObservation(old, s));
      touchedKeys.add(key);
    }

    const upserts: ScoreSnapshot[] = [];
    for (const key of touchedKeys) {
      const previous = previousByKey.get(key);
      const next = merged.get(key)!;
      if (hasScoreDataChanged(previous, next)) {
        upserts.push(next);
      } else if (previous) {
        // Restore original row (including observedAt) if intra-batch edits
        // reverted a chart back to its pre-commit state.
        merged.set(key, previous);
      }
    }
    return {
      merged: [...merged.values()].sort(compareScoresByChartKey),
      upserts,
    };
  }

  private diffScores(
    beforeScores: readonly SyncScore[],
    afterScores: readonly SyncScore[],
  ): ScoreChangeDraft[] {
    const before = new Map(
      beforeScores.map((score) => [this.scoreKey(score), score] as const),
    );
    const changes: ScoreChangeDraft[] = [];

    for (const after of afterScores) {
      const previous = before.get(this.scoreKey(after));
      const changedFields: ScoreChangeField[] = [];
      if (!previous) {
        changedFields.push('newChart');
        if (after.score !== null) {
          changedFields.push('score');
        }
        if (after.dxScore !== null) {
          changedFields.push('dxScore');
        }
        if (after.fc !== null) {
          changedFields.push('fc');
        }
        if (after.fs !== null) {
          changedFields.push('fs');
        }
        if (after.rating !== null) {
          changedFields.push('rating');
        }
      } else {
        if (previous.score !== after.score) {
          changedFields.push('score');
        }
        if (previous.dxScore !== after.dxScore) {
          changedFields.push('dxScore');
        }
        if (previous.fc !== after.fc) {
          changedFields.push('fc');
        }
        if (previous.fs !== after.fs) {
          changedFields.push('fs');
        }
        // Catalog chart-constant (ds) updates can recalculate derived rating
        // without the player playing the chart. Update user_scores.rating &
        // profile rating, but never emit a rating-only score_changes entry.
        if (changedFields.length > 0 && previous.rating !== after.rating) {
          changedFields.push('rating');
        }
      }
      if (!changedFields.length) {
        continue;
      }

      changes.push({
        musicId: after.musicId,
        chartIndex: after.chartIndex,
        type: after.type,
        before: this.toScoreChangeValue(previous),
        after: this.toScoreChangeValue(after),
        changedFields,
        achievementDelta: this.numericDelta(previous?.score, after.score),
        dxScoreDelta: this.numericDelta(previous?.dxScore, after.dxScore),
        ratingDelta: this.numberDelta(previous?.rating, after.rating),
        fcRankDelta: this.rankDelta(FC_RANK, previous?.fc, after.fc),
        fsRankDelta: this.rankDelta(FS_RANK, previous?.fs, after.fs),
      });
    }
    return changes;
  }

  private scoreKey(score: Pick<SyncScore, 'musicId' | 'chartIndex'>): string {
    return `${score.musicId}::${score.chartIndex}`;
  }

  private toScoreChangeValue(score: SyncScore | undefined): ScoreChangeValue {
    if (!score) {
      return {};
    }
    return {
      score: score.score,
      dxScore: score.dxScore,
      fc: score.fc,
      fs: score.fs,
      rating: score.rating,
    };
  }

  private numericDelta(
    before: string | null | undefined,
    after: string | null | undefined,
  ): number | null {
    if (after === null || after === undefined) {
      return null;
    }
    const next = Number.parseFloat(after);
    if (!Number.isFinite(next)) {
      return null;
    }
    if (before === null || before === undefined) {
      return next;
    }
    const previous = Number.parseFloat(before);
    return Number.isFinite(previous) ? next - previous : null;
  }

  private numberDelta(
    before: number | null | undefined,
    after: number | null | undefined,
  ): number | null {
    if (after === null || after === undefined) {
      return null;
    }
    return after - (before ?? 0);
  }

  private rankDelta(
    table: readonly string[],
    before: string | null | undefined,
    after: string | null | undefined,
  ): number | null {
    if (
      after === undefined ||
      (after === null && (before === null || before === undefined))
    ) {
      return null;
    }
    return rankIdx(table, after) - rankIdx(table, before ?? null);
  }

  private normalizeOwnerUserId(
    value: string | null | undefined,
  ): string | null {
    if (!value) {
      return null;
    }
    if (!isEntityId(value)) {
      throw new BadRequestException('ownerUserId must be a valid ObjectId');
    }
    return value;
  }

  private async readAuthoritativeCatalogRevision(): Promise<number | null> {
    try {
      const [row] = await this.pg.db
        .select({ revision: catalogMeta.revision })
        .from(catalogMeta)
        .where(eq(catalogMeta.key, 'music'))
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

  private async getMusicCache(): Promise<MusicCache> {
    const now = Date.now();
    const authoritativeRevision = await this.readAuthoritativeCatalogRevision();
    if (
      authoritativeRevision !== null &&
      this.musicCache &&
      now - this.musicCache.at < 5 * 60 * 1000 &&
      this.musicCache.catalogRevision === authoritativeRevision
    ) {
      return this.musicCache;
    }

    if (
      authoritativeRevision !== null &&
      this.musicCacheLoad &&
      this.musicCacheLoad.revision === authoritativeRevision
    ) {
      return this.musicCacheLoad.promise;
    }

    const loadPromise = this.loadMusicCache(authoritativeRevision, now);
    const loadEntry = {
      revision: authoritativeRevision,
      promise: loadPromise,
    };
    if (authoritativeRevision !== null) {
      this.musicCacheLoad = loadEntry;
    }
    try {
      return await loadPromise;
    } finally {
      if (this.musicCacheLoad === loadEntry) {
        this.musicCacheLoad = null;
      }
    }
  }

  private async loadMusicCache(
    authoritativeRevision: number | null,
    at: number,
  ): Promise<MusicCache> {
    const rows = await this.pg.db.select().from(musics);
    const byId = new Map<string, MusicRow>();
    const byTitleKey = new Map<string, MusicRow>();
    const byCid = new Map<
      string,
      { music: MusicRow; chart: ChartPayload; chartIndex: number }
    >();
    for (const m of rows) {
      byId.set(String(m.id), m);
      const categoryKey = m.category ?? '';
      byTitleKey.set(`${categoryKey}::${m.title}::${m.type}`, m);
      if (Array.isArray(m.charts)) {
        m.charts.forEach((chart, index) => {
          if (chart?.cid) {
            byCid.set(chart.cid, {
              music: m,
              chart,
              chartIndex: m.type === 'utage' ? 10 : index,
            });
          }
        });
      }
    }

    const freshCache: MusicCache = {
      at,
      catalogRevision: authoritativeRevision,
      rows,
      byId,
      byTitleKey,
      byCid,
    };
    if (authoritativeRevision === null) {
      this.musicCache = null;
    } else if (
      !this.musicCache ||
      this.musicCache.catalogRevision === null ||
      authoritativeRevision >= this.musicCache.catalogRevision
    ) {
      this.musicCache = freshCache;
    }
    return freshCache;
  }

  private async mapWithFreshCatalogRetry<T>(
    mapper: (
      cache: MusicCache,
      logUnresolved: boolean,
    ) => { result: T; hasUnresolved: boolean },
  ): Promise<{ result: T; hasUnresolved: boolean }> {
    const initialCache = await this.getMusicCache();
    const first = mapper(initialCache, false);
    if (!first.hasUnresolved) {
      return first;
    }
    const latestRevision = await this.readAuthoritativeCatalogRevision();
    if (
      latestRevision !== null &&
      initialCache.catalogRevision === latestRevision
    ) {
      return mapper(initialCache, true);
    }
    const refreshedCache = await this.getMusicCache();
    return mapper(refreshedCache, true);
  }

  private async mapResultToScores(
    result: unknown,
  ): Promise<{ scores: ScoreObservation[]; hasUnresolved: boolean }> {
    if (!result || typeof result !== 'object') {
      return { scores: [], hasUnresolved: false };
    }

    const mapped = await this.mapWithFreshCatalogRetry(
      (cache, logUnresolved) => {
        const targeted = (result as { targetedScores?: unknown })
          .targetedScores;
        if (Array.isArray(targeted)) {
          const scores: ScoreObservation[] = [];
          let hasUnresolved = false;
          for (const row of targeted) {
            const entry = this.mapTargetedVsScore(
              row,
              cache.byCid,
              logUnresolved,
            );
            if (entry.unresolved) {
              hasUnresolved = true;
            }
            if (entry.score) {
              scores.push(entry.score);
            }
          }
          return { result: scores, hasUnresolved };
        }

        const scores: ScoreObservation[] = [];
        let hasUnresolved = false;
        for (const row of this.iterVsScoreRows(result)) {
          const entry = this.mapVsScoreRow(
            row,
            cache.byTitleKey,
            logUnresolved,
          );
          if (entry.unresolved) {
            hasUnresolved = true;
          }
          if (entry.score) {
            scores.push(entry.score);
          }
        }
        return { result: scores, hasUnresolved };
      },
    );
    return { scores: mapped.result, hasUnresolved: mapped.hasUnresolved };
  }

  private *iterVsScoreRows(result: object): Generator<VsScoreRow> {
    const categoryMap = result as Record<
      string,
      Record<string, Record<string, Record<string, VsScorePayload>>>
    >;
    for (const [category, typeMap] of Object.entries(categoryMap)) {
      if (!typeMap || typeof typeMap !== 'object') {
        continue;
      }
      yield* this.iterVsTypeRows(category, typeMap);
    }
  }

  private *iterVsTypeRows(
    category: string,
    typeMap: Record<string, Record<string, Record<string, VsScorePayload>>>,
  ): Generator<VsScoreRow> {
    for (const [type, songs] of Object.entries(typeMap)) {
      if (!songs || typeof songs !== 'object') {
        continue;
      }
      yield* this.iterVsSongRows(category, type, songs);
    }
  }

  private *iterVsSongRows(
    category: string,
    type: string,
    songs: Record<string, Record<string, VsScorePayload>>,
  ): Generator<VsScoreRow> {
    for (const [title, charts] of Object.entries(songs)) {
      if (!charts || typeof charts !== 'object') {
        continue;
      }
      for (const [indexStr, payload] of Object.entries(charts)) {
        const chartIndex = Number(indexStr);
        if (!Number.isNaN(chartIndex)) {
          yield { category, type, title, chartIndex, payload };
        }
      }
    }
  }

  private mapVsScoreRow(
    row: VsScoreRow,
    musicMap: Map<string, MusicRow>,
    logUnresolved: boolean,
  ): { score: ScoreObservation | null; unresolved: boolean } {
    const fields = observedVsFields(row.payload);
    if (Object.values(fields).every((value) => value === undefined)) {
      return { score: null, unresolved: false };
    }
    const resolvedTitle = row.title.length === 0 ? '\u3000' : row.title;
    const music = musicMap.get(
      `${row.category || ''}::${resolvedTitle}::${row.type}`,
    );
    if (!music) {
      if (logUnresolved) {
        this.logger.warn(
          `No music found for score: category="${row.category}", type="${row.type}", title="${resolvedTitle}, key="${row.category || ''}::${resolvedTitle}::${row.type}"`,
        );
      }
      return { score: null, unresolved: true };
    }
    const chart = this.resolveChartForIndex(music, row.chartIndex);
    if (!chart?.cid) {
      if (logUnresolved) {
        this.logger.warn(
          `No chart found for score: category="${row.category}", type="${row.type}", title="${row.title}", chartIndex=${row.chartIndex}`,
        );
      }
      return { score: null, unresolved: true };
    }
    return {
      score: this.buildScoreObservation(row, music, chart, fields),
      unresolved: false,
    };
  }

  private mapTargetedVsScore(
    input: unknown,
    byCid: ReadonlyMap<
      string,
      { music: MusicRow; chart: ChartPayload; chartIndex: number }
    >,
    logUnresolved: boolean,
  ): { score: ScoreObservation | null; unresolved: boolean } {
    if (!input || typeof input !== 'object') {
      return { score: null, unresolved: false };
    }
    const row = input as TargetedVsScore;
    if (typeof row.musicId !== 'string') {
      return { score: null, unresolved: false };
    }
    const reference = byCid.get(row.musicId);
    if (!reference) {
      if (logUnresolved) {
        this.logger.warn(`No chart found for targeted score: ${row.musicId}`);
      }
      return { score: null, unresolved: true };
    }
    const fields = observedVsFields(row);
    if (Object.values(fields).every((value) => value === undefined)) {
      return { score: null, unresolved: false };
    }
    return {
      score: {
        musicId: reference.music.id,
        cid: row.musicId,
        chartIndex: reference.chartIndex,
        type: reference.music.type,
        ...fields,
        onlyIfExisting: Object.values(fields).every(
          (value) => value === null || value === undefined,
        ),
        detailLevel: reference.chart.detailLevel ?? null,
        isNew: reference.music.isNew ?? null,
      },
      unresolved: false,
    };
  }

  private resolveChartForIndex(
    music: MusicRow,
    chartIndex: number,
  ): ChartPayload | undefined {
    return Array.isArray(music.charts)
      ? music.charts[chartIndex === 10 ? 0 : chartIndex]
      : undefined;
  }

  private buildScoreObservation(
    row: VsScoreRow,
    music: MusicRow,
    chart: ChartPayload,
    fields: Partial<Pick<SyncScore, ObservedScoreField>>,
  ): ScoreObservation {
    return {
      musicId: music.id,
      cid: music.id + '_' + (row.chartIndex === 10 ? 0 : row.chartIndex),
      chartIndex: row.chartIndex,
      type: row.type,
      ...fields,
      onlyIfExisting: Object.values(fields).every(
        (value) => value === null || value === undefined,
      ),
      detailLevel: chart.detailLevel ?? null,
      isNew: music.isNew ?? null,
    };
  }

  private async mapRivalMusicToScores(
    rivalMusic: SdgbWorkerMusicEntry[],
  ): Promise<{ scores: ScoreObservation[]; hasUnresolved: boolean }> {
    if (!Array.isArray(rivalMusic) || !rivalMusic.length) {
      return { scores: [], hasUnresolved: false };
    }

    const mapped = await this.mapWithFreshCatalogRetry(({ byId: musicMap }) => {
      const scores: ScoreObservation[] = [];
      let hasUnresolved = false;

      for (const entry of rivalMusic) {
        const music = musicMap.get(String(entry.musicId));
        if (!music) {
          hasUnresolved = true;
          continue;
        }

        for (const detail of entry.userRivalMusicDetailList ?? []) {
          const chartIndex = detail.level;
          const chart = this.resolveChartForIndex(music, chartIndex);
          if (!chart || chart.cid === undefined || chart.cid === null) {
            hasUnresolved = true;
            continue;
          }

          const score = (detail.achievement / 10000).toFixed(4) + '%';

          scores.push({
            musicId: music.id,
            cid: music.id + '_' + (chartIndex === 10 ? 0 : chartIndex),
            chartIndex,
            type: music.type ?? '',
            dxScore: String(detail.deluxscoreMax),
            score,
            ...(detail.achievement === 1010000 ? { fc: 'app' } : {}),
            detailLevel: chart.detailLevel ?? null,
            isNew: music.isNew ?? null,
          });
        }
      }

      return { result: scores, hasUnresolved };
    });
    return { scores: mapped.result, hasUnresolved: mapped.hasUnresolved };
  }

  private async mapUserMusicToScores(
    details: SdgbWorkerUserMusicDetail[],
  ): Promise<{ scores: ScoreObservation[]; hasUnresolved: boolean }> {
    if (!Array.isArray(details) || !details.length) {
      return { scores: [], hasUnresolved: false };
    }

    const mapped = await this.mapWithFreshCatalogRetry(({ byId: musicMap }) => {
      const scores: ScoreObservation[] = [];
      let hasUnresolved = false;
      for (const detail of details) {
        const onlyIfExisting =
          detail.playCount === 0 &&
          detail.achievement === 0 &&
          detail.deluxscoreMax === 0 &&
          detail.comboStatus === 0 &&
          detail.syncStatus === 0;
        const music = musicMap.get(String(detail.musicId));
        if (!music) {
          hasUnresolved = true;
          continue;
        }
        const chartIndex = detail.level;
        const chart = this.resolveChartForIndex(music, chartIndex);
        if (!chart || chart.cid === undefined || chart.cid === null) {
          hasUnresolved = true;
          continue;
        }
        const score = (detail.achievement / 10000).toFixed(4) + '%';
        scores.push({
          musicId: music.id,
          cid: music.id + '_' + (chartIndex === 10 ? 0 : chartIndex),
          chartIndex,
          type: music.type ?? '',
          dxScore: String(detail.deluxscoreMax),
          score,
          fc: this.mapComboStatus(detail.comboStatus),
          fs: this.mapSyncStatus(detail.syncStatus),
          playCount: observedPlayCount(detail.playCount),
          onlyIfExisting,
          detailLevel: chart.detailLevel ?? null,
          isNew: music.isNew ?? null,
        });
      }
      return { result: scores, hasUnresolved };
    });
    return { scores: mapped.result, hasUnresolved: mapped.hasUnresolved };
  }

  private async mapManualScores(
    inputs: readonly ManualScoreUpdateItem[],
  ): Promise<ScoreObservation[]> {
    const { result: mapped } = await this.mapWithFreshCatalogRetry(
      ({ byId: musicMap }) => {
        const scores: ScoreObservation[] = [];
        const issues: Array<{
          index: number;
          musicId: string;
          chartIndex: number;
          code: 'MUSIC_NOT_FOUND' | 'CHART_NOT_FOUND';
        }> = [];

        inputs.forEach((input, index) => {
          const music = musicMap.get(input.musicId);
          if (!music) {
            issues.push({
              index,
              musicId: input.musicId,
              chartIndex: input.chartIndex,
              code: 'MUSIC_NOT_FOUND',
            });
            return;
          }
          const chartIndexMatchesType =
            music.type === 'utage'
              ? input.chartIndex === 10
              : input.chartIndex !== 10;
          const chart = chartIndexMatchesType
            ? this.resolveChartForIndex(music, input.chartIndex)
            : undefined;
          if (!chart?.cid) {
            issues.push({
              index,
              musicId: input.musicId,
              chartIndex: input.chartIndex,
              code: 'CHART_NOT_FOUND',
            });
            return;
          }

          const score =
            input.achievement === undefined
              ? undefined
              : `${input.achievement.toFixed(4)}%`;
          scores.push({
            musicId: music.id,
            cid: chart.cid,
            chartIndex: input.chartIndex,
            type: music.type,
            dxScore:
              input.dxScore === undefined ? undefined : String(input.dxScore),
            score,
            fc: input.fc,
            fs: input.fs,
            detailLevel: chart.detailLevel ?? null,
            isNew: music.isNew ?? null,
          });
        });

        return {
          result: { scores, issues },
          hasUnresolved: issues.length > 0,
        };
      },
    );

    if (mapped.issues.length) {
      throw new BadRequestException({
        code: 'INVALID_SCORE_TARGETS',
        message: '部分铺面无法从当前曲库解析',
        issues: mapped.issues,
      });
    }
    return mapped.scores;
  }

  private mapComboStatus(value: number): string | null {
    return [null, 'fc', 'fcp', 'ap', 'app'][value] ?? null;
  }

  private mapSyncStatus(value: number): string | null | undefined {
    return [null, 'fs', 'fsp', 'fdx', 'fdxp', null][value];
  }

  async exportToDivingFish(
    friendCode: string,
    importToken: string,
    options?: ProberUploadOptions,
  ) {
    const sync = await this.getSyncForExport({ friendCode });
    return this.exportDivingFishSync(sync, importToken, undefined, options);
  }

  async exportSyncToDivingFish(input: {
    friendCode: string;
    syncId: string;
    importToken: string;
    beforeRequest?: () => Promise<void>;
  }) {
    const sync = await this.getSyncForExport({
      friendCode: input.friendCode,
      syncId: input.syncId,
    });
    return this.exportDivingFishSync(
      sync,
      input.importToken,
      undefined,
      input.beforeRequest ? { beforeRequest: input.beforeRequest } : undefined,
    );
  }

  async exportSnapshotToDivingFish(
    snapshot: CurrentExportSnapshot,
    importToken: string,
    signal?: AbortSignal,
    options?: ProberUploadOptions,
  ) {
    return this.exportDivingFishSync(
      {
        id: snapshot.syncId,
        friendCode: snapshot.friendCode,
        scores: snapshot.scores,
      },
      importToken,
      signal,
      options,
    );
  }

  private async exportDivingFishSync(
    sync: SyncForExport,
    importToken: string,
    signal?: AbortSignal,
    options?: ProberUploadOptions,
  ) {
    const scores: SyncScore[] = Array.isArray(sync.scores) ? sync.scores : [];
    if (!scores.length) {
      return { status: 'skipped', reason: 'no scores to export' };
    }

    const exportMap = await this.proberExportMap.getMap();
    const exportableScores = scores.filter((s) =>
      exportMap.toDivingFishId.has(s.musicId),
    );
    if (!exportableScores.length) {
      return {
        status: 'skipped',
        reason: 'no scores supported by diving-fish',
        scores: scores.length,
        exported: 0,
        skipped: scores.length,
      };
    }

    const records = convertSyncScoresToDivingFishRecords(
      exportableScores,
      exportMap.divingFishTitleByDbId,
    );

    let beforeRequestError: unknown = null;
    const uploadOptions: ProberUploadOptions | undefined =
      options?.beforeRequest
        ? {
            beforeRequest: async () => {
              try {
                await options.beforeRequest!();
              } catch (err) {
                beforeRequestError = err;
                throw err;
              }
            },
          }
        : undefined;

    try {
      const res = await uploadDivingFishRecords(
        records,
        importToken,
        signal,
        uploadOptions,
      );
      return {
        status: res.status,
        scores: scores.length,
        exported: records.length,
        skipped: scores.length - exportableScores.length,
        response: res.data,
      };
    } catch (error) {
      if (
        error instanceof ProberExportSupersededError ||
        (beforeRequestError !== null && error === beforeRequestError)
      ) {
        throw error;
      }
      const message = error instanceof Error ? error.message : 'Upload failed';
      throw new BadRequestException(message);
    }
  }

  async exportToLxns(
    friendCode: string,
    importToken: string,
    options?: ProberUploadOptions,
  ) {
    const sync = await this.getSyncForExport({ friendCode });
    return this.exportLxnsSync(sync, importToken, undefined, options);
  }

  async exportSyncToLxns(input: {
    friendCode: string;
    syncId: string;
    importToken: string;
    beforeRequest?: () => Promise<void>;
  }) {
    const sync = await this.getSyncForExport({
      friendCode: input.friendCode,
      syncId: input.syncId,
    });
    return this.exportLxnsSync(
      sync,
      input.importToken,
      undefined,
      input.beforeRequest ? { beforeRequest: input.beforeRequest } : undefined,
    );
  }

  async exportSnapshotToLxns(
    snapshot: CurrentExportSnapshot,
    importToken: string,
    signal?: AbortSignal,
    options?: ProberUploadOptions,
  ) {
    return this.exportLxnsSync(
      {
        id: snapshot.syncId,
        friendCode: snapshot.friendCode,
        scores: snapshot.scores,
      },
      importToken,
      signal,
      options,
    );
  }

  async getCurrentExportSnapshot(
    friendCode: string,
  ): Promise<CurrentExportSnapshot> {
    const snapshot = await this.loadConsistentSnapshot({
      friendCode,
      notFoundMessage: 'Sync not found',
      populateCache: true,
    });
    return {
      syncId: snapshot.state.id,
      friendCode: snapshot.state.friendCode,
      scoreVersion: snapshot.state.scoreVersion ?? 0,
      scores: snapshot.scores,
    };
  }

  async getExportVersions(
    friendCodes: string[],
  ): Promise<
    Array<{ friendCode: string; syncId: string; scoreVersion: number }>
  > {
    if (!friendCodes.length) {
      return [];
    }
    const rows = await this.pg.db
      .select({
        friendCode: syncStates.friendCode,
        id: syncStates.id,
        scoreVersion: syncStates.scoreVersion,
      })
      .from(syncStates)
      .where(inArray(syncStates.friendCode, friendCodes));
    return rows.map((row) => ({
      friendCode: row.friendCode,
      syncId: row.id,
      scoreVersion: row.scoreVersion ?? 0,
    }));
  }

  private filterLxnsExportableScores(
    scores: SyncScore[],
    exportMap: ProberExportMap,
  ): SyncScore[] {
    return scores.filter((s) => {
      const lxnsId = exportMap.toLxnsId.get(s.musicId);
      if (lxnsId === undefined) {
        return false;
      }
      if (!exportMap.lxnsValidCharts) {
        return true;
      }
      const levelIndex = s.type === 'utage' ? 0 : s.chartIndex;
      return exportMap.lxnsValidCharts.has(
        makeLxnsChartKey(lxnsId, s.type, levelIndex),
      );
    });
  }

  private async exportLxnsSync(
    sync: SyncForExport,
    importToken: string,
    signal?: AbortSignal,
    options?: ProberUploadOptions,
  ) {
    const scores: SyncScore[] = Array.isArray(sync.scores) ? sync.scores : [];
    if (!scores.length) {
      return { status: 'skipped', reason: 'no scores to export' };
    }

    const exportMap = await this.proberExportMap.getMap();
    let exportableScores = this.filterLxnsExportableScores(scores, exportMap);
    if (!exportableScores.length) {
      return {
        status: 'skipped',
        reason: 'no scores supported by lxns',
        scores: scores.length,
        exported: 0,
        skipped: scores.length,
      };
    }

    const { scores: payload } = convertSyncScoresToLxnsPayload(
      exportableScores,
      exportMap.toLxnsId,
    );

    let res: Awaited<ReturnType<typeof uploadLxnsScores>>;
    try {
      res = await uploadLxnsScores(payload, importToken, signal, options);
    } catch (err) {
      if (!isLxnsSongNotFoundError(err)) {
        throw err;
      }

      let refreshedMap: ProberExportMap;
      try {
        refreshedMap = await this.proberExportMap.refreshIfStale({
          knownMap: exportMap,
        });
      } catch (refreshErr) {
        const refreshMsg =
          refreshErr instanceof Error ? refreshErr.message : String(refreshErr);
        this.logger.warn(
          `Failed to refresh prober export map after LXNS 400 song not found: ${refreshMsg}`,
        );
        throw err;
      }

      const refreshedExportable = this.filterLxnsExportableScores(
        scores,
        refreshedMap,
      );
      const { scores: refreshedPayload } = convertSyncScoresToLxnsPayload(
        refreshedExportable,
        refreshedMap.toLxnsId,
      );
      const refreshedKeys = new Set(
        refreshedPayload.map((item) =>
          makeLxnsChartKey(item.id, item.type, item.level_index),
        ),
      );
      const removedCount = payload.filter(
        (item) =>
          !refreshedKeys.has(
            makeLxnsChartKey(item.id, item.type, item.level_index),
          ),
      ).length;
      if (removedCount === 0) {
        throw err;
      }

      if (!refreshedExportable.length) {
        this.logger.warn(
          `LXNS rejected stale catalog score(s) for friendCode=${sync.friendCode}; refreshed map removed all ${removedCount} score(s), skipping upload`,
        );
        return {
          status: 'skipped',
          reason: 'no scores supported by lxns',
          scores: scores.length,
          exported: 0,
          skipped: scores.length,
        };
      }

      this.logger.warn(
        `LXNS rejected stale catalog score(s) for friendCode=${sync.friendCode}; refreshed map removed ${removedCount} score(s) (${exportableScores.length} -> ${refreshedExportable.length}), retrying upload once`,
      );

      exportableScores = refreshedExportable;
      res = await uploadLxnsScores(
        refreshedPayload,
        importToken,
        signal,
        options,
      );
    }

    return {
      status: res.status,
      scores: scores.length,
      exported: res.exported,
      skipped: scores.length - exportableScores.length,
      response: res.response,
    };
  }

  private async getSyncForExport(input: {
    friendCode: string;
    syncId?: string;
  }): Promise<SyncForExport> {
    const snapshot = await this.loadConsistentSnapshot({
      friendCode: input.friendCode,
      syncId: input.syncId,
      notFoundMessage: 'Sync not found',
      populateCache: !input.syncId,
    });
    return {
      id: snapshot.state.id,
      friendCode: snapshot.state.friendCode,
      scores: snapshot.scores,
    };
  }
}
