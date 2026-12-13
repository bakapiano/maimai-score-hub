/**
 * Pure MongoDB-document -> PostgreSQL-row transforms used by
 * `migrate-mongo-to-pg.ts`. Kept side-effect free so they are unit-testable.
 */
import { createHash } from 'node:crypto';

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

export type MongoDoc = Record<string, unknown>;

/** ObjectId | string | null -> 24-hex string | null */
export function oid(value: unknown): string | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (typeof value === 'string') {
    return value;
  }
  const v = value as { toHexString?: () => string; $oid?: string };
  if (typeof v.toHexString === 'function') {
    return v.toHexString();
  }
  if (typeof v.$oid === 'string') {
    return v.$oid;
  }
  return String(value as string);
}

export function date(value: unknown): Date | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  const d = new Date(value as string);
  return Number.isNaN(d.getTime()) ? null : d;
}

function dateOr(value: unknown, fallback: Date): Date {
  return date(value) ?? fallback;
}

export function num(value: unknown): number | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const n =
    typeof value === 'object' && value !== null && 'toNumber' in value
      ? (value as { toNumber: () => number }).toNumber()
      : Number(value);
  return Number.isFinite(n) ? n : null;
}

function int(value: unknown): number | null {
  const n = num(value);
  return n === null ? null : Math.trunc(n);
}

function str(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return String(value as string);
}

function strOr(value: unknown, fallback = ''): string {
  return str(value) ?? fallback;
}

function strArr(value: unknown): string[] {
  return Array.isArray(value) ? value.map((v) => String(v)) : [];
}

function bool(value: unknown, fallback = false): boolean {
  return value === null || value === undefined ? fallback : Boolean(value);
}

/** Strips Mongo-internal keys and converts nested ObjectIds/Dates to JSON-safe values. */
export function jsonClean<T = unknown>(value: unknown): T {
  if (value === undefined) {
    return null as T;
  }
  return JSON.parse(
    JSON.stringify(value, (key, v: unknown) => {
      if (key === '_id' || key === '__v') {
        return undefined;
      }
      if (v && typeof v === 'object' && '$oid' in v) {
        return (v as { $oid: string }).$oid;
      }
      return v;
    }),
  ) as T;
}

function nonEmptyStr(value: unknown): string | null {
  const s = str(value);
  if (s === null) {
    return null;
  }
  return s.trim().length > 0 ? s : null;
}

export function extractBinary(value: unknown): Buffer {
  if (value === null || value === undefined) {
    return Buffer.alloc(0);
  }
  if (Buffer.isBuffer(value)) {
    return value;
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (typeof value === 'object') {
    const v = value as {
      buffer?: unknown;
      position?: unknown;
      value?: (asRaw?: boolean) => Uint8Array | Buffer;
      $binary?: { base64?: unknown };
    };
    if (v.buffer instanceof Uint8Array) {
      const end =
        typeof v.position === 'number' &&
        v.position >= 0 &&
        v.position <= v.buffer.byteLength
          ? v.position
          : v.buffer.byteLength;
      return Buffer.from(v.buffer.subarray(0, end));
    }
    if (typeof v.value === 'function') {
      const raw = v.value(true);
      return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    }
    if (v.$binary && typeof v.$binary.base64 === 'string') {
      return Buffer.from(v.$binary.base64, 'base64');
    }
  }
  throw new Error(
    `Unsupported binary value shape in Mongo migration: ${typeof value}`,
  );
}

function buffer(value: unknown): Buffer {
  return extractBinary(value);
}

/** "100.5000%" -> 1005000 ; null when unparseable. */
export function parseAchievement(score: unknown): number | null {
  if (score === null || score === undefined) {
    return null;
  }
  const n = Number.parseFloat(String(score as string).replace('%', ''));
  return Number.isFinite(n) ? Math.round(n * 10000) : null;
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
  return {
    friendCode: strOr(d.friendCode),
    available: bool(d.available),
    lastReportedAt: dateOr(d.lastReportedAt, now()),
    friendCount: int(d.friendCount),
    friendsUpdatedAt: date(d.friendsUpdatedAt),
    friends: Array.isArray(d.friends) ? jsonClean(d.friends) : [],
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
    dauSync: n('dauSync'),
    dauLogin: n('dauLogin'),
    dauAutoUpdate: n('dauAutoUpdate'),
    wauSite: n('wauSite'),
    wauSync: n('wauSync'),
    wauLogin: n('wauLogin'),
    wauAutoUpdate: n('wauAutoUpdate'),
    mauSite: n('mauSite'),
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

export interface SyncSplit {
  state: NewSyncStateRow;
  scores: NewUserScoreRow[];
  /** Charts dropped because the same (musicId, chartIndex) appeared twice. */
  duplicateCharts: number;
}

/** `syncs` document -> `sync_states` row + deduplicated `user_scores` rows. */
export function splitSync(d: MongoDoc): SyncSplit {
  const created = dateOr(d.createdAt, now());
  const friendCode = strOr(d.friendCode);
  const byKey = new Map<string, NewUserScoreRow>();
  let duplicateCharts = 0;
  for (const s of Array.isArray(d.scores) ? (d.scores as MongoDoc[]) : []) {
    const musicId = str(s.musicId);
    const chartIndex = int(s.chartIndex);
    if (musicId === null || chartIndex === null) {
      continue;
    }
    const key = `${musicId}:${chartIndex}`;
    const observedAt = date(s.observedAt);
    const row: NewUserScoreRow = {
      friendCode,
      musicId,
      chartIndex,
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
      updatedAt: observedAt ?? dateOr(d.scoreUpdatedAt, created),
    };
    const prev = byKey.get(key);
    if (prev) {
      duplicateCharts += 1;
      const prevAt = prev.observedAt?.getTime() ?? 0;
      if ((observedAt?.getTime() ?? 0) < prevAt) {
        continue;
      }
    }
    byKey.set(key, row);
  }
  return {
    state: {
      friendCode,
      id: strOr(d.id),
      ownerUserId: oid(d.ownerUserId),
      jobId: str(d.jobId),
      scoreVersion: int(d.__v) ?? 0,
      etag: null,
      lastSourceType: str(d.lastSourceType),
      lastSourceId: str(d.lastSourceId),
      lastMergedAt: date(d.lastMergedAt),
      scoreUpdatedAt: date(d.scoreUpdatedAt),
      autoExportResult: null,
      createdAt: created,
      updatedAt: dateOr(d.updatedAt, created),
    },
    scores: [...byKey.values()],
    duplicateCharts,
  };
}

export function toScoreChange(d: MongoDoc): NewScoreChangeRow {
  const observedAt = dateOr(d.observedAt, dateOr(d.createdAt, now()));
  const rowId = str(d.id) ?? oid(d._id) ?? '';
  return {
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
    musicId: strOr(d.musicId),
    chartIndex: int(d.chartIndex) ?? 0,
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
    createdAt: dateOr(d.createdAt, observedAt),
  };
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

/**
 * O(1)-memory, order-independent streaming digest of `user_scores` rows.
 *
 * Each row hashes its canonical pipe-delimited string with MD5 (128 bits),
 * splits into two 64-bit signed big-endian integers, and XORs them into
 * running accumulators alongside an exact row counter.
 *
 * Mirrors the exact native single-pass PostgreSQL aggregate:
 *   `count(*) || ':' || lpad(to_hex(COALESCE(bit_xor(('x'||substr(h,1,16))::bit(64)::bigint), 0)), 16, '0')
 *                    || lpad(to_hex(COALESCE(bit_xor(('x'||substr(h,17,16))::bit(64)::bigint), 0)), 16, '0')`
 */
export class StreamingUserScoresDigest {
  private xorHi = 0n;
  private xorLo = 0n;
  count = 0;

  add(
    r: Pick<
      NewUserScoreRow,
      | 'friendCode'
      | 'musicId'
      | 'chartIndex'
      | 'score'
      | 'dxScore'
      | 'fc'
      | 'fs'
    >,
  ): void {
    const line = `${r.friendCode}|${r.musicId}|${r.chartIndex}|${r.score ?? ''}|${r.dxScore ?? ''}|${r.fc ?? ''}|${r.fs ?? ''}`;
    const h = createHash('md5').update(line).digest();
    this.xorHi ^= h.readBigInt64BE(0);
    this.xorLo ^= h.readBigInt64BE(8);
    this.count += 1;
  }

  /** Cancels a previously added row (XOR is self-inverse). */
  remove(
    r: Pick<
      NewUserScoreRow,
      | 'friendCode'
      | 'musicId'
      | 'chartIndex'
      | 'score'
      | 'dxScore'
      | 'fc'
      | 'fs'
    >,
  ): void {
    const line = `${r.friendCode}|${r.musicId}|${r.chartIndex}|${r.score ?? ''}|${r.dxScore ?? ''}|${r.fc ?? ''}|${r.fs ?? ''}`;
    const h = createHash('md5').update(line).digest();
    this.xorHi ^= h.readBigInt64BE(0);
    this.xorLo ^= h.readBigInt64BE(8);
    this.count -= 1;
  }

  digest(): string {
    const hi = BigInt.asUintN(64, this.xorHi).toString(16).padStart(16, '0');
    const lo = BigInt.asUintN(64, this.xorLo).toString(16).padStart(16, '0');
    return `${this.count}:${hi}${lo}`;
  }
}

/** Order-independent O(1)-memory digest of user_scores identity + payload. */
export function userScoresDigest(rows: Iterable<NewUserScoreRow>): string {
  const acc = new StreamingUserScoresDigest();
  for (const r of rows) {
    acc.add(r);
  }
  return acc.digest();
}
