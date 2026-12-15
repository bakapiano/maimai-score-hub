/**
 * Pure MongoDB-document -> PostgreSQL-row transforms used by
 * `migrate-mongo-to-pg.ts`. Kept side-effect free so they are unit-testable.
 */
import type {
  NewAndroidAppReleasePolicyRow,
  NewAndroidAppReleaseRow,
  NewAuthSessionRow,
  NewAutoUpdateProbeStateRow,
  NewAutoUpdateRunRow,
  NewAutoUpdateTaskRow,
  NewBotStatusRow,
  NewDailyProductMetricsRow,
  NewJobRow,
  NewMusicAliasRow,
  NewMusicRow,
  NewPasskeyCredentialRow,
  NewProberExportJobRow,
  NewProberExportStateRow,
  NewQrLoginAttemptRow,
  NewScoreChangeRow,
  NewSdgbJobRow,
  NewStatsCardArtifactRow,
  NewStatsCardShareRow,
  NewSyncStateRow,
  NewUserRow,
  NewUserScoreRow,
} from '../../common/pg/schema';
import {
  date,
  dateOr,
  extractBinary,
  getSanitizationStats,
  int,
  jsonClean,
  num,
  oid,
  parseAchievement,
  parseStrictChartIndex,
  resetSanitizationStats,
  sanitizePgString,
  StreamingUserScoresDigest,
  userScoresDigest,
} from './transform-helpers';

export {
  date,
  extractBinary,
  getSanitizationStats,
  jsonClean,
  num,
  oid,
  parseAchievement,
  resetSanitizationStats,
  sanitizePgString,
  StreamingUserScoresDigest,
  userScoresDigest,
};

export type MongoDoc = Record<string, unknown>;

function str(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return sanitizePgString(String(value as string));
}

function strOr(value: unknown, fallback = ''): string {
  return str(value) ?? fallback;
}

function strArr(value: unknown): string[] {
  return Array.isArray(value)
    ? value.map((v) => sanitizePgString(String(v)))
    : [];
}

function bool(value: unknown, fallback = false): boolean {
  return value === null || value === undefined ? fallback : Boolean(value);
}

function nonEmptyStr(value: unknown): string | null {
  const s = str(value);
  if (s === null) {
    return null;
  }
  return s.trim().length > 0 ? s : null;
}

function buffer(value: unknown): Buffer {
  return extractBinary(value);
}

const now = () => new Date();

// ---------------------------------------------------------------------------

export function toUser(d: MongoDoc): NewUserRow {
  const created = dateOr(d.createdAt, now());
  return {
    id: oid(d._id)!,
    friendCode: strOr(d.friendCode),
    username: nonEmptyStr(d.username),
    passwordHash: str(d.passwordHash),
    passwordUpdatedAt: date(d.passwordUpdatedAt),
    divingFishImportToken: str(d.divingFishImportToken),
    lxnsImportToken: str(d.lxnsImportToken),
    profile: d.profile ? jsonClean(d.profile) : null,
    profileRatingScoreVersion: int(d.profileRatingScoreVersion),
    friendProfileUpdatedAt: date(d.friendProfileUpdatedAt),
    lastActiveAt: date(d.lastActiveAt),
    cabinetUserId: int(d.cabinetUserId),
    autoUpdate: bool(d.autoUpdate),
    createdAt: created,
    updatedAt: dateOr(d.updatedAt, created),
  };
}

export function toAuthSession(d: MongoDoc): NewAuthSessionRow {
  const created = dateOr(d.createdAt, now());
  return {
    id: oid(d._id)!,
    userId: oid(d.userId)!,
    tokenHash: strOr(d.tokenHash),
    previousTokenHash: str(d.previousTokenHash),
    rotatedAt: date(d.rotatedAt),
    deviceLabel: strOr(d.deviceLabel, 'unknown'),
    userAgent: str(d.userAgent),
    lastUsedAt: dateOr(d.lastUsedAt, created),
    expiresAt: dateOr(d.expiresAt, created),
    revokedAt: date(d.revokedAt),
    createdAt: created,
    updatedAt: dateOr(d.updatedAt, created),
  };
}

export function toPasskey(d: MongoDoc): NewPasskeyCredentialRow {
  const created = dateOr(d.createdAt, now());
  return {
    id: oid(d._id)!,
    userId: oid(d.userId)!,
    credentialId: strOr(d.credentialId),
    publicKey: buffer(d.publicKey),
    counter: int(d.counter) ?? 0,
    transports: strArr(d.transports),
    deviceType: d.deviceType === 'multiDevice' ? 'multiDevice' : 'singleDevice',
    backedUp: bool(d.backedUp),
    name: strOr(d.name, 'Passkey'),
    lastUsedAt: date(d.lastUsedAt),
    createdAt: created,
    updatedAt: dateOr(d.updatedAt, created),
  };
}

export function toQrLoginAttempt(d: MongoDoc): NewQrLoginAttemptRow {
  const created = dateOr(d.createdAt, now());
  return {
    id: strOr(d.id),
    status: strOr(d.status, 'pending') as NewQrLoginAttemptRow['status'],
    purpose: d.purpose === 'cabinet_binding' ? 'cabinet_binding' : 'login',
    ownerUserId: oid(d.ownerUserId),
    expectedFriendCode: str(d.expectedFriendCode),
    cabinetUserId: int(d.cabinetUserId) ?? 0,
    rivalName: str(d.rivalName),
    computedRating: num(d.computedRating),
    botUserFriendCode: str(d.botUserFriendCode),
    dxnetJobId: str(d.dxnetJobId),
    resolvedFriendCode: str(d.resolvedFriendCode),
    token: str(d.token),
    refreshToken: str(d.refreshToken),
    error: str(d.error),
    createdAt: created,
    updatedAt: dateOr(d.updatedAt, created),
  };
}

export function toMusic(d: MongoDoc): NewMusicRow {
  const created = dateOr(d.createdAt, now());
  return {
    id: strOr(d.id),
    title: strOr(d.title),
    type: strOr(d.type),
    artist: str(d.artist),
    category: str(d.category),
    bpm: d.bpm === undefined ? null : jsonClean<number | string | null>(d.bpm),
    version: str(d.version),
    isNew: d.isNew === null || d.isNew === undefined ? null : Boolean(d.isNew),
    charts: Array.isArray(d.charts) ? jsonClean(d.charts) : [],
    sync: d.sync ? jsonClean(d.sync) : null,
    createdAt: created,
    updatedAt: dateOr(d.updatedAt, created),
  };
}

export function toMusicAlias(d: MongoDoc): NewMusicAliasRow {
  const created = dateOr(d.createdAt, now());
  return {
    source: strOr(d.source, 'yuzuchan') as NewMusicAliasRow['source'],
    sourceMusicId: strOr(d.sourceMusicId),
    musicIds: strArr(d.musicIds),
    alias: strOr(d.alias),
    normalizedAlias: strOr(d.normalizedAlias),
    syncRunId: strOr(d.syncRunId, 'migrated'),
    syncedAt: dateOr(d.syncedAt, created),
    createdAt: created,
    updatedAt: dateOr(d.updatedAt, created),
  };
}

export function toBotStatus(d: MongoDoc): NewBotStatusRow {
  const friends = Array.isArray(d.friends)
    ? jsonClean<NewBotStatusRow['friends']>(d.friends)
    : [];
  const friendsUpdatedAt = date(d.friendsUpdatedAt);
  const explicitSnapshotAt = date(d.friendsSnapshotUpdatedAt);
  const friendsSnapshotUpdatedAt =
    explicitSnapshotAt ??
    (Array.isArray(friends) && friends.length > 0 ? friendsUpdatedAt : null);
  return {
    friendCode: strOr(d.friendCode),
    available: bool(d.available),
    lastReportedAt: dateOr(d.lastReportedAt, now()),
    friendCount: int(d.friendCount),
    friendsUpdatedAt,
    friendsSnapshotUpdatedAt,
    friends: friends ?? [],
    remark: str(d.remark),
    cabinetUserId: int(d.cabinetUserId),
    workerId: str(d.workerId),
    revision: str(d.revision),
    consumersReady: strArr(d.consumersReady),
  };
}

export function toAndroidAppRelease(d: MongoDoc): NewAndroidAppReleaseRow {
  const created = dateOr(d.createdAt, now());
  return {
    releaseId: strOr(d.releaseId),
    channel: strOr(d.channel),
    packageName: strOr(d.packageName),
    versionCode: int(d.versionCode) ?? 0,
    versionName: strOr(d.versionName),
    requiredBridgeApiVersion: int(d.requiredBridgeApiVersion) ?? 0,
    minSdk: int(d.minSdk) ?? 0,
    apkUrl: strOr(d.apkUrl),
    apkSha256: strOr(d.apkSha256),
    apkSize: int(d.apkSize) ?? 0,
    certificateSha256: strOr(d.certificateSha256),
    downloadHosts: strArr(d.downloadHosts),
    mandatory: bool(d.mandatory),
    rolloutPercent: int(d.rolloutPercent) ?? 0,
    notes: strOr(d.notes),
    publishedAt: dateOr(d.publishedAt, created),
    manifestBase64: strOr(d.manifestBase64),
    signatureBase64: strOr(d.signatureBase64),
    signatureAlgorithm: strOr(d.signatureAlgorithm),
    revoked: bool(d.revoked),
    createdAt: created,
    updatedAt: dateOr(d.updatedAt, created),
  };
}

export function toAndroidAppReleasePolicy(
  d: MongoDoc,
): NewAndroidAppReleasePolicyRow {
  const created = dateOr(d.createdAt, now());
  return {
    channel: strOr(d.channel),
    packageName: strOr(d.packageName),
    certificateSha256: strOr(d.certificateSha256),
    manifestPublicKeyBase64: strOr(d.manifestPublicKeyBase64),
    allowedDownloadHosts: strArr(d.allowedDownloadHosts),
    maxApkBytes: int(d.maxApkBytes) ?? 0,
    enabled: bool(d.enabled, true),
    createdAt: created,
    updatedAt: dateOr(d.updatedAt, created),
  };
}

export function toDailyProductMetrics(d: MongoDoc): NewDailyProductMetricsRow {
  const created = dateOr(d.createdAt, now());
  const n = (k: string) => int(d[k]) ?? 0;
  return {
    date: strOr(d.date),
    dauSite: n('dauSite'),
    dauScore: n('dauScore'),
    dauSync: n('dauSync'),
    dauLogin: n('dauLogin'),
    dauAutoUpdate: n('dauAutoUpdate'),
    wauSite: n('wauSite'),
    wauScore: n('wauScore'),
    wauSync: n('wauSync'),
    wauLogin: n('wauLogin'),
    wauAutoUpdate: n('wauAutoUpdate'),
    mauSite: n('mauSite'),
    mauScore: n('mauScore'),
    mauSync: n('mauSync'),
    mauLogin: n('mauLogin'),
    mauAutoUpdate: n('mauAutoUpdate'),
    pageDau: jsonClean(d.pageDau ?? {}),
    featureDau: jsonClean(d.featureDau ?? {}),
    pageViews: jsonClean(d.pageViews ?? {}),
    productEvents: jsonClean(d.productEvents ?? {}),
    usersTotal: n('usersTotal'),
    usersCabinetBound: n('usersCabinetBound'),
    usersAutoUpdateEnabled: n('usersAutoUpdateEnabled'),
    usersProberConfigured: n('usersProberConfigured'),
    finalized: bool(d.finalized),
    source: d.source === 'backfill' ? 'backfill' : 'live',
    createdAt: created,
    updatedAt: dateOr(d.updatedAt, created),
  };
}

export function toStatsCardShare(d: MongoDoc): NewStatsCardShareRow {
  const created = dateOr(d.createdAt, now());
  return {
    id: oid(d._id)!,
    userId: strOr(d.userId),
    code: nonEmptyStr(d.code),
    enabled: bool(d.enabled),
    generation: int(d.generation) ?? 0,
    display: jsonClean(d.display ?? {}),
    createdAt: created,
    updatedAt: dateOr(d.updatedAt, created),
  };
}

export function toStatsCardArtifact(d: MongoDoc): NewStatsCardArtifactRow {
  const created = dateOr(d.createdAt, now());
  return {
    id: oid(d._id)!,
    shareId: strOr(d.shareId),
    userId: strOr(d.userId),
    theme: d.theme === 'dark' ? 'dark' : 'light',
    generation: int(d.generation) ?? 0,
    contentHash: strOr(d.contentHash),
    rendererVersion: strOr(d.rendererVersion),
    revision: strOr(d.revision),
    svgGzip: buffer(d.svgGzip),
    etag: strOr(d.etag),
    generatedAt: dateOr(d.generatedAt, created),
    createdAt: created,
    updatedAt: dateOr(d.updatedAt, created),
  };
}

// --- sync ------------------------------------------------------------------

export interface SyncWinnerMeta {
  hasValidUpdatedAt: boolean;
  sourceUpdatedAtMs: number | null;
  sourceCreatedAtMs: number | null;
  scoreVersion: number;
  scoreCount: number;
  hasScoresArray: boolean;
}

/**
 * Deterministic duplicate-`syncs` winner selection (A06):
 *   1. Never let an empty/malformed duplicate overwrite a populated sync.
 *   2. Prefer validated source `updatedAt` timestamps (never synthetic `now()`).
 *   3. Tie-break on `scoreVersion` (`__v`), then `scoreCount`.
 */
export function shouldDuplicateSyncWin(
  candidate: SyncWinnerMeta,
  current: SyncWinnerMeta,
): boolean {
  if (
    current.scoreCount > 0 &&
    (!candidate.hasScoresArray || candidate.scoreCount === 0)
  ) {
    return false;
  }
  if (
    current.scoreCount === 0 &&
    candidate.hasScoresArray &&
    candidate.scoreCount > 0
  ) {
    return true;
  }
  if (
    candidate.sourceUpdatedAtMs !== null &&
    current.sourceUpdatedAtMs !== null
  ) {
    if (candidate.sourceUpdatedAtMs !== current.sourceUpdatedAtMs) {
      return candidate.sourceUpdatedAtMs > current.sourceUpdatedAtMs;
    }
    if (candidate.scoreVersion !== current.scoreVersion) {
      return candidate.scoreVersion > current.scoreVersion;
    }
    return candidate.scoreCount > current.scoreCount;
  }
  if (
    candidate.sourceUpdatedAtMs !== null &&
    current.sourceUpdatedAtMs === null
  ) {
    return true;
  }
  if (
    candidate.sourceUpdatedAtMs === null &&
    current.sourceUpdatedAtMs !== null
  ) {
    return false;
  }
  if (candidate.scoreVersion !== current.scoreVersion) {
    return candidate.scoreVersion > current.scoreVersion;
  }
  return candidate.scoreCount > current.scoreCount;
}

const MIN_CHART_INDEX = 0;
const MAX_CHART_INDEX = 10;

export interface SyncSplit {
  state: NewSyncStateRow;
  scores: NewUserScoreRow[];
  /** Total raw entries present in `d.scores` before validation/dedup. */
  rawScoreCount: number;
  /** Charts dropped because the same (musicId, chartIndex) appeared twice. */
  duplicateCharts: number;
  /** Malformed chart entries rejected (missing musicId or invalid/fractional chartIndex) (A10). */
  rejectedCharts: number;
  /** Up to 20 human-readable sample reasons for rejected charts. */
  rejectedChartSamples: string[];
  /** Validated source metadata kept separate from DB timestamp defaults (A06). */
  sourceMeta: SyncWinnerMeta;
}

function parseSyncScoreEntry(
  raw: unknown,
  idx: number,
  friendCode: string,
  fallbackUpdatedAt: Date,
): { row: NewUserScoreRow } | { reason: string } {
  if (!raw || typeof raw !== 'object') {
    return { reason: `fc=${friendCode}[${idx}]: non-object chart entry` };
  }
  const s = raw as MongoDoc;
  const musicId = nonEmptyStr(s.musicId);
  const rawChartIndex = parseStrictChartIndex(
    s.chartIndex,
    MIN_CHART_INDEX,
    MAX_CHART_INDEX,
  );
  if (musicId === null || rawChartIndex === null) {
    return {
      reason: `fc=${friendCode}[${idx}]: musicId=${String(s.musicId)} chartIndex=${String(s.chartIndex)}`,
    };
  }
  const observedAt = date(s.observedAt);
  return {
    row: {
      friendCode,
      musicId,
      chartIndex: rawChartIndex,
      type: strOr(s.type),
      cid: strOr(s.cid),
      score: str(s.score),
      achievement: parseAchievement(s.score),
      dxScore: str(s.dxScore),
      fc: str(s.fc),
      fs: str(s.fs),
      rating: num(s.rating),
      isNew:
        s.isNew === null || s.isNew === undefined ? null : Boolean(s.isNew),
      observedAt,
      updatedAt: observedAt ?? fallbackUpdatedAt,
    },
  };
}

/** `syncs` document -> `sync_states` row + validated, deduplicated `user_scores` rows. */
export function splitSync(d: MongoDoc): SyncSplit {
  const sourceCreated = date(d.createdAt);
  const sourceUpdated = date(d.updatedAt);
  const created = sourceCreated ?? now();
  const friendCode = strOr(d.friendCode);
  const hasScoresArray = Array.isArray(d.scores);
  const rawScores = hasScoresArray ? (d.scores as unknown[]) : [];
  const fallbackUpdatedAt = dateOr(d.scoreUpdatedAt, created);
  const byKey = new Map<string, NewUserScoreRow>();
  let duplicateCharts = 0;
  let rejectedCharts = 0;
  const rejectedChartSamples: string[] = [];

  for (let i = 0; i < rawScores.length; i += 1) {
    const parsed = parseSyncScoreEntry(
      rawScores[i],
      i,
      friendCode,
      fallbackUpdatedAt,
    );
    if ('reason' in parsed) {
      rejectedCharts += 1;
      if (rejectedChartSamples.length < 20) {
        rejectedChartSamples.push(parsed.reason);
      }
      continue;
    }
    const { row } = parsed;
    const key = `${row.musicId}:${row.chartIndex}`;
    const prev = byKey.get(key);
    if (prev) {
      duplicateCharts += 1;
      const prevAt = prev.observedAt?.getTime() ?? 0;
      if ((row.observedAt?.getTime() ?? 0) < prevAt) {
        continue;
      }
    }
    byKey.set(key, row);
  }
  const scoreVersion = int(d.__v) ?? 0;
  const scores = [...byKey.values()];
  return {
    state: {
      friendCode,
      id: strOr(d.id),
      ownerUserId: oid(d.ownerUserId),
      jobId: str(d.jobId),
      scoreVersion,
      etag: null,
      lastSourceType: str(d.lastSourceType),
      lastSourceId: str(d.lastSourceId),
      lastMergedAt: date(d.lastMergedAt),
      scoreUpdatedAt: date(d.scoreUpdatedAt),
      autoExportResult: null,
      createdAt: created,
      updatedAt: sourceUpdated ?? created,
    },
    scores,
    rawScoreCount: rawScores.length,
    duplicateCharts,
    rejectedCharts,
    rejectedChartSamples,
    sourceMeta: {
      hasValidUpdatedAt: sourceUpdated !== null,
      sourceUpdatedAtMs: sourceUpdated ? sourceUpdated.getTime() : null,
      sourceCreatedAtMs: sourceCreated ? sourceCreated.getTime() : null,
      scoreVersion,
      scoreCount: scores.length,
      hasScoresArray,
    },
  };
}

export type ParsedScoreChangeResult =
  | { ok: true; row: NewScoreChangeRow }
  | { ok: false; reason: string };

/**
 * Strictly parses a `score_changes` document using `parseStrictChartIndex()`
 * so invalid/boolean/fractional/out-of-bounds chart indices are never silently
 * coerced into chart 0 or truncated (A-R3-16).
 */
export function parseScoreChange(d: MongoDoc): ParsedScoreChangeResult {
  const observedAt = dateOr(d.observedAt, dateOr(d.createdAt, now()));
  const rowId = str(d.id) ?? oid(d._id) ?? '';
  const musicId = strOr(d.musicId);
  const chartIndex = parseStrictChartIndex(d.chartIndex);
  if (chartIndex === null) {
    return {
      ok: false,
      reason: `score_changes id=${rowId || '<missing>'} musicId=${musicId || '<missing>'} invalid chartIndex=${String(d.chartIndex)}`,
    };
  }
  return {
    ok: true,
    row: {
      id: rowId,
      changeSetId: str(d.changeSetId) ?? rowId,
      friendCode: strOr(d.friendCode),
      ownerUserId: oid(d.ownerUserId),
      observedAt,
      sourceType: strOr(
        d.sourceType,
        'dxnet_update_score',
      ) as NewScoreChangeRow['sourceType'],
      sourceId: strOr(d.sourceId),
      syncId: strOr(d.syncId),
      beforeScoreVersion: int(d.beforeScoreVersion),
      afterScoreVersion: int(d.afterScoreVersion) ?? 0,
      musicId,
      chartIndex,
      type: strOr(d.type),
      before: jsonClean(d.before ?? {}),
      after: jsonClean(d.after ?? {}),
      changedFields: strArr(
        d.changedFields,
      ) as NewScoreChangeRow['changedFields'],
      achievementDelta: num(d.achievementDelta),
      dxScoreDelta: int(d.dxScoreDelta),
      ratingDelta: num(d.ratingDelta),
      fcRankDelta: int(d.fcRankDelta),
      fsRankDelta: int(d.fsRankDelta),
      legacyObjectId: oid(d._id),
      createdAt: dateOr(d.createdAt, observedAt),
    },
  };
}

export function toScoreChange(d: MongoDoc): NewScoreChangeRow {
  const parsed = parseScoreChange(d);
  if (!parsed.ok) {
    throw new Error(`Invalid score_changes document: ${parsed.reason}`);
  }
  return parsed.row;
}

// --- ops ---------------------------------------------------------------------

export function toJob(d: MongoDoc): NewJobRow {
  const created = dateOr(d.createdAt, now());
  const statusStr = strOr(d.status, 'queued');
  return {
    id: strOr(d.id),
    friendCode: str(d.friendCode),
    jobType: strOr(d.jobType, 'send_friend_request') as NewJobRow['jobType'],
    priority: int(d.priority) ?? 0,
    routing: d.routing ? jsonClean(d.routing) : null,
    execution: d.execution ? jsonClean(d.execution) : null,
    cabinetFriendship: d.cabinetFriendship
      ? jsonClean(d.cabinetFriendship)
      : null,
    deadlineAt: date(d.deadlineAt),
    errorCode: str(d.errorCode) as NewJobRow['errorCode'],
    completionPending: bool(d.completionPending),
    botUserFriendCode: str(d.botUserFriendCode),
    friendRequestSentAt: str(d.friendRequestSentAt),
    friendRequestWaitStartedAt: str(d.friendRequestWaitStartedAt),
    status: statusStr as NewJobRow['status'],
    stage: strOr(d.stage, statusStr) as NewJobRow['stage'],
    result: d.result === undefined ? null : jsonClean(d.result),
    profile: d.profile ? jsonClean(d.profile) : null,
    error: str(d.error),
    scoreProgress: d.scoreProgress ? jsonClean(d.scoreProgress) : null,
    updateScoreDuration: num(d.updateScoreDuration),
    diffsToScrape: Array.isArray(d.diffsToScrape)
      ? (d.diffsToScrape as unknown[]).map((v) => int(v) ?? 0)
      : null,
    musicIds: Array.isArray(d.musicIds) ? strArr(d.musicIds) : null,
    scoreFetchTargets: d.scoreFetchTargets
      ? jsonClean(d.scoreFetchTargets)
      : null,
    fcfsOnly: bool(d.fcfsOnly),
    context: d.context ? jsonClean(d.context) : null,
    runAt: date(d.runAt),
    createdAt: created,
    updatedAt: dateOr(d.updatedAt, created),
  };
}

export function toSdgbJob(d: MongoDoc): NewSdgbJobRow {
  const created = dateOr(d.createdAt, now());
  return {
    id: strOr(d.id),
    jobType: strOr(d.jobType, 'get_music_score') as NewSdgbJobRow['jobType'],
    lane: strOr(d.lane, 'interactive') as NewSdgbJobRow['lane'],
    routingVersion: int(d.routingVersion) ?? 1,
    priority: int(d.priority) ?? 0,
    idempotencyKey: str(d.idempotencyKey),
    status: strOr(d.status, 'queued') as NewSdgbJobRow['status'],
    stage: str(d.stage) as NewSdgbJobRow['stage'],
    cleanupStatus: strOr(
      d.cleanupStatus,
      'not_required',
    ) as NewSdgbJobRow['cleanupStatus'],
    cleanupErrorCode: str(d.cleanupErrorCode),
    cleanupUpdatedAt: date(d.cleanupUpdatedAt),
    cleanupBlockedUntil: date(d.cleanupBlockedUntil),
    progress: d.progress ? jsonClean(d.progress) : null,
    payload: jsonClean(d.payload ?? {}),
    result: d.result ? jsonClean(d.result) : null,
    resultStorage: str(d.resultStorage) as NewSdgbJobRow['resultStorage'],
    resultRef: str(d.resultRef),
    resultSummary: d.resultSummary ? jsonClean(d.resultSummary) : null,
    error: str(d.error),
    errorCode: str(d.errorCode),
    executing: bool(d.executing),
    claimedAt: date(d.claimedAt),
    executionToken: str(d.executionToken),
    leaseExpiresAt: date(d.leaseExpiresAt),
    executionWorkerId: str(d.executionWorkerId),
    executionMembershipEpoch: int(d.executionMembershipEpoch),
    executionNetworkEpoch: int(d.executionNetworkEpoch),
    completionExecutionHash: str(d.completionExecutionHash),
    attempt: int(d.attempt) ?? 0,
    maxAttempts: int(d.maxAttempts) ?? 3,
    retryAt: date(d.retryAt),
    retryReason: str(d.retryReason),
    failureClass: str(d.failureClass) as NewSdgbJobRow['failureClass'],
    lastWorkerId: str(d.lastWorkerId),
    outcomeUnknown: bool(d.outcomeUnknown),
    requesterTag: str(d.requesterTag),
    ownerUserId: oid(d.ownerUserId),
    ownerFriendCode: str(d.ownerFriendCode),
    createdAt: created,
    updatedAt: dateOr(d.updatedAt, created),
  };
}

export function toProberExportJob(d: MongoDoc): NewProberExportJobRow {
  const created = dateOr(d.createdAt, now());
  return {
    id: strOr(d.id),
    trigger: strOr(d.trigger, 'manual') as NewProberExportJobRow['trigger'],
    kind: d.kind === 'auto' ? 'auto' : 'manual',
    friendCode: strOr(d.friendCode),
    ownerUserId: oid(d.ownerUserId),
    syncId: strOr(d.syncId),
    requestedScoreVersion: int(d.requestedScoreVersion),
    exportedScoreVersion: int(d.exportedScoreVersion),
    sourceJobId: str(d.sourceJobId),
    sourceTaskId: str(d.sourceTaskId),
    targets: strArr(d.targets) as NewProberExportJobRow['targets'],
    status: strOr(d.status, 'queued') as NewProberExportJobRow['status'],
    attempts: int(d.attempts) ?? 0,
    result: d.result ? jsonClean(d.result) : null,
    error: str(d.error),
    claimedAt: date(d.claimedAt),
    claimToken: str(d.claimToken),
    completedAt: date(d.completedAt),
    createdAt: created,
    updatedAt: dateOr(d.updatedAt, created),
  };
}

const PROVIDER_DEFAULT = {
  enabled: false,
  lastSuccessVersion: null,
  lastAttemptVersion: null,
  status: 'idle' as const,
  failureCount: 0,
  nextAttemptAt: null,
  error: null,
  result: null,
  updatedAt: null,
};

export function toProberExportState(d: MongoDoc): NewProberExportStateRow {
  const created = dateOr(d.createdAt, now());
  const providers =
    jsonClean<Record<string, Record<string, unknown>>>(d.providers ?? {}) ?? {};
  return {
    friendCode: strOr(d.friendCode),
    ownerUserId: oid(d.ownerUserId),
    providers: {
      divingFish: {
        ...PROVIDER_DEFAULT,
        ...(providers.divingFish ?? {}),
      } as NewProberExportStateRow['providers']['divingFish'],
      lxns: {
        ...PROVIDER_DEFAULT,
        ...(providers.lxns ?? {}),
      } as NewProberExportStateRow['providers']['lxns'],
    },
    claimToken: str(d.claimToken),
    claimUntil: date(d.claimUntil),
    claimedBy: str(d.claimedBy),
    heartbeatAt: date(d.heartbeatAt),
    nextReconcileAt: date(d.nextReconcileAt),
    createdAt: created,
    updatedAt: dateOr(d.updatedAt, created),
  };
}

export function toAutoUpdateTask(d: MongoDoc): NewAutoUpdateTaskRow {
  const created = dateOr(d.createdAt, now());
  return {
    id: strOr(d.id),
    type: strOr(d.type, 'rival_score_probe') as NewAutoUpdateTaskRow['type'],
    friendCode: strOr(d.friendCode),
    cabinetUserId: int(d.cabinetUserId) ?? 0,
    status: strOr(d.status, 'queued') as NewAutoUpdateTaskRow['status'],
    priority: int(d.priority) ?? 0,
    runAt: date(d.runAt),
    attempts: int(d.attempts) ?? 0,
    lastError: str(d.lastError),
    metrics: d.metrics ? jsonClean(d.metrics) : null,
    createdAt: created,
    updatedAt: dateOr(d.updatedAt, created),
  };
}

export function toAutoUpdateProbeState(
  d: MongoDoc,
): NewAutoUpdateProbeStateRow {
  const created = dateOr(d.createdAt, now());
  return {
    friendCode: strOr(d.friendCode),
    cabinetUserId: int(d.cabinetUserId) ?? 0,
    enabled: bool(d.enabled, true),
    tier: strOr(d.tier, 'cold') as NewAutoUpdateProbeStateRow['tier'],
    lastRivalHash: str(d.lastRivalHash),
    lastObservedRivalHash: str(d.lastObservedRivalHash) ?? str(d.lastRivalHash),
    lastRivalProbeAt: date(d.lastRivalProbeAt),
    nextRivalProbeAt: date(d.nextRivalProbeAt),
    lastScoreChangedAt: date(d.lastScoreChangedAt),
    mapFingerprint: str(d.mapFingerprint),
    mapDistanceSum: num(d.mapDistanceSum),
    lastMapProbeAt: date(d.lastMapProbeAt),
    lastMapDeltaAt: date(d.lastMapDeltaAt),
    nextMapProbeAt: date(d.nextMapProbeAt),
    lastAutoUpdateActivityAt: date(d.lastAutoUpdateActivityAt),
    pendingFullUpdateAt: date(d.pendingFullUpdateAt),
    rivalErrorCount: int(d.rivalErrorCount) ?? 0,
    mapErrorCount: int(d.mapErrorCount) ?? 0,
    lastFcfsUpdateAt: date(d.lastFcfsUpdateAt),
    nextFcfsUpdateAt: date(d.nextFcfsUpdateAt),
    pendingFcfsMusicIds: strArr(d.pendingFcfsMusicIds),
    pendingFcfsWindowStart: date(d.pendingFcfsWindowStart),
    pendingFcfsWindowEnd: date(d.pendingFcfsWindowEnd),
    pendingFcfsRequestedAt: date(d.pendingFcfsRequestedAt),
    pendingFcfsCount: int(d.pendingFcfsCount) ?? 0,
    fcfsErrorCount: int(d.fcfsErrorCount) ?? 0,
    backoffUntil: date(d.backoffUntil),
    habitMultiplier: num(d.habitMultiplier) ?? 1,
    loadMultiplier: num(d.loadMultiplier) ?? 1,
    schedulerVersion: strOr(d.schedulerVersion, 'rival-first-v1'),
    createdAt: created,
    updatedAt: dateOr(d.updatedAt, created),
  };
}

export function toAutoUpdateRun(d: MongoDoc): NewAutoUpdateRunRow {
  return {
    bucketKey: strOr(d.bucketKey),
    triggeredAt: dateOr(d.triggeredAt, now()),
    ranOn: strOr(d.ranOn, 'unknown'),
    status: strOr(d.status, 'completed') as NewAutoUpdateRunRow['status'],
    finishedAt: date(d.finishedAt),
    lastError: str(d.lastError),
    totalUsers: int(d.totalUsers) ?? 0,
    triggered: int(d.triggered) ?? 0,
    skippedNoChange: int(d.skippedNoChange) ?? 0,
    failed: int(d.failed) ?? 0,
  };
}
