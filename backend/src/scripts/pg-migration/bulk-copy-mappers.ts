/**
 * Column definitions and PostgreSQL `COPY ... FROM STDIN` text-format row
 * mappers for `bulk-copy-loader.ts`.
 */
import {
  copyEsc,
  copyIntArray,
  copyJson,
  copyTextArray,
  copyVal,
  QUEUE_COLLECTION_MAPPERS,
  QUEUE_COPY_TABLES,
} from './bulk-copy-ops-mappers';
import {
  type MongoDoc,
  parseScoreChange,
  splitSync,
  toAndroidAppRelease,
  toAndroidAppReleasePolicy,
  toAuthSession,
  toBotStatus,
  toDailyProductMetrics,
  toMusic,
  toMusicAlias,
  toPasskey,
  toQrLoginAttempt,
  toStatsCardArtifact,
  toStatsCardShare,
  toUser,
} from './transform';

export { copyEsc, copyIntArray, copyJson, copyTextArray, copyVal };

export const BULK_COPY_TABLES = {
  users: [
    'id',
    'friend_code',
    'username',
    'password_hash',
    'password_updated_at',
    'diving_fish_import_token',
    'lxns_import_token',
    'profile',
    'profile_rating_score_version',
    'friend_profile_updated_at',
    'last_active_at',
    'cabinet_user_id',
    'auto_update',
    'created_at',
    'updated_at',
  ],
  auth_sessions: [
    'id',
    'user_id',
    'token_hash',
    'previous_token_hash',
    'rotated_at',
    'device_label',
    'user_agent',
    'last_used_at',
    'expires_at',
    'revoked_at',
    'created_at',
    'updated_at',
  ],
  passkey_credentials: [
    'id',
    'user_id',
    'credential_id',
    'public_key',
    'counter',
    'transports',
    'device_type',
    'backed_up',
    'name',
    'last_used_at',
    'created_at',
    'updated_at',
  ],
  qr_login_attempts: [
    'id',
    'status',
    'purpose',
    'owner_user_id',
    'expected_friend_code',
    'cabinet_user_id',
    'rival_name',
    'computed_rating',
    'bot_user_friend_code',
    'dxnet_job_id',
    'resolved_friend_code',
    'token',
    'refresh_token',
    'error',
    'created_at',
    'updated_at',
  ],
  musics: [
    'id',
    'title',
    'type',
    'artist',
    'category',
    'bpm',
    'version',
    'is_new',
    'charts',
    'sync',
    'created_at',
    'updated_at',
  ],
  music_aliases: [
    'source',
    'source_music_id',
    'music_ids',
    'alias',
    'normalized_alias',
    'sync_run_id',
    'synced_at',
    'created_at',
    'updated_at',
  ],
  bot_statuses: [
    'friend_code',
    'available',
    'last_reported_at',
    'friend_count',
    'friends_updated_at',
    'friends_snapshot_updated_at',
    'friends',
    'remark',
    'cabinet_user_id',
    'worker_id',
    'revision',
    'consumers_ready',
  ],
  android_app_releases: [
    'release_id',
    'channel',
    'package_name',
    'version_code',
    'version_name',
    'required_bridge_api_version',
    'min_sdk',
    'apk_url',
    'apk_sha256',
    'apk_size',
    'certificate_sha256',
    'download_hosts',
    'mandatory',
    'rollout_percent',
    'notes',
    'published_at',
    'manifest_base64',
    'signature_base64',
    'signature_algorithm',
    'revoked',
    'created_at',
    'updated_at',
  ],
  android_app_release_policies: [
    'channel',
    'package_name',
    'certificate_sha256',
    'manifest_public_key_base64',
    'allowed_download_hosts',
    'max_apk_bytes',
    'enabled',
    'created_at',
    'updated_at',
  ],
  daily_product_metrics: [
    'date',
    'dau_site',
    'dau_score',
    'dau_sync',
    'dau_login',
    'dau_auto_update',
    'wau_site',
    'wau_score',
    'wau_sync',
    'wau_login',
    'wau_auto_update',
    'mau_site',
    'mau_score',
    'mau_sync',
    'mau_login',
    'mau_auto_update',
    'page_dau',
    'feature_dau',
    'page_views',
    'product_events',
    'users_total',
    'users_cabinet_bound',
    'users_auto_update_enabled',
    'users_prober_configured',
    'finalized',
    'source',
    'created_at',
    'updated_at',
  ],
  stats_card_shares: [
    'id',
    'user_id',
    'code',
    'enabled',
    'generation',
    'display',
    'created_at',
    'updated_at',
  ],
  stats_card_artifacts: [
    'id',
    'share_id',
    'user_id',
    'theme',
    'generation',
    'content_hash',
    'renderer_version',
    'revision',
    'svg_gzip',
    'etag',
    'generated_at',
    'created_at',
    'updated_at',
  ],
  sync_states: [
    'friend_code',
    'id',
    'owner_user_id',
    'job_id',
    'score_version',
    'etag',
    'last_source_type',
    'last_source_id',
    'last_merged_at',
    'score_updated_at',
    'auto_export_result',
    'created_at',
    'updated_at',
  ],
  user_scores: [
    'friend_code',
    'music_id',
    'chart_index',
    'type',
    'cid',
    'score',
    'achievement',
    'dx_score',
    'fc',
    'fs',
    'rating',
    'is_new',
    'observed_at',
    'updated_at',
  ],
  score_changes: [
    'id',
    'change_set_id',
    'friend_code',
    'owner_user_id',
    'observed_at',
    'source_type',
    'source_id',
    'sync_id',
    'before_score_version',
    'after_score_version',
    'music_id',
    'chart_index',
    'type',
    'before',
    'after',
    'changed_fields',
    'achievement_delta',
    'dx_score_delta',
    'rating_delta',
    'fc_rank_delta',
    'fs_rank_delta',
    'legacy_object_id',
    'created_at',
  ],
  ...QUEUE_COPY_TABLES,
} as const;

export type BulkTableName = keyof typeof BULK_COPY_TABLES;

export function mapUserLine(doc: MongoDoc, scrubPii: boolean): string[] {
  const r = toUser(doc);
  if (scrubPii) {
    r.passwordHash = null;
    r.divingFishImportToken = r.divingFishImportToken
      ? 'redacted-df-token'
      : null;
    r.lxnsImportToken = r.lxnsImportToken ? 'redacted-lxns-token' : null;
  }
  return [
    copyVal(r.id),
    copyVal(r.friendCode),
    copyVal(r.username),
    copyVal(r.passwordHash),
    copyVal(r.passwordUpdatedAt),
    copyVal(r.divingFishImportToken),
    copyVal(r.lxnsImportToken),
    copyJson(r.profile),
    copyVal(r.profileRatingScoreVersion),
    copyVal(r.friendProfileUpdatedAt),
    copyVal(r.lastActiveAt),
    copyVal(r.cabinetUserId),
    copyVal(r.autoUpdate),
    copyVal(r.createdAt),
    copyVal(r.updatedAt),
  ];
}

export function mapAuthSessionLine(
  doc: MongoDoc,
  scrubPii: boolean,
): { userId: string; line: string[] } {
  const r = toAuthSession(doc);
  if (scrubPii) {
    r.tokenHash = `redacted-${r.id}`;
    r.previousTokenHash = null;
  }
  return {
    userId: r.userId,
    line: [
      copyVal(r.id),
      copyVal(r.userId),
      copyVal(r.tokenHash),
      copyVal(r.previousTokenHash),
      copyVal(r.rotatedAt),
      copyVal(r.deviceLabel),
      copyVal(r.userAgent),
      copyVal(r.lastUsedAt),
      copyVal(r.expiresAt),
      copyVal(r.revokedAt),
      copyVal(r.createdAt),
      copyVal(r.updatedAt),
    ],
  };
}

export function mapPasskeyLine(
  doc: MongoDoc,
  scrubPii: boolean,
): { userId: string; line: string[] } {
  const r = toPasskey(doc);
  if (scrubPii) {
    r.publicKey = Buffer.from('redacted-passkey-pub');
  }
  return {
    userId: r.userId,
    line: [
      copyVal(r.id),
      copyVal(r.userId),
      copyVal(r.credentialId),
      copyVal(r.publicKey),
      copyVal(r.counter),
      copyTextArray(r.transports),
      copyVal(r.deviceType),
      copyVal(r.backedUp),
      copyVal(r.name),
      copyVal(r.lastUsedAt),
      copyVal(r.createdAt),
      copyVal(r.updatedAt),
    ],
  };
}

export function mapSyncLines(doc: MongoDoc): {
  state: ReturnType<typeof splitSync>['state'];
  stateLine: string[];
  scoreLines: string[][];
  scores: ReturnType<typeof splitSync>['scores'];
  rawScoreCount: number;
  duplicateCharts: number;
  rejectedCharts: number;
  rejectedChartSamples: string[];
  sourceMeta: ReturnType<typeof splitSync>['sourceMeta'];
} {
  const {
    state: s,
    scores,
    rawScoreCount,
    duplicateCharts,
    rejectedCharts,
    rejectedChartSamples,
    sourceMeta,
  } = splitSync(doc);
  const stateLine = [
    copyVal(s.friendCode),
    copyVal(s.id),
    copyVal(s.ownerUserId),
    copyVal(s.jobId),
    copyVal(s.scoreVersion),
    copyVal(s.etag),
    copyVal(s.lastSourceType),
    copyVal(s.lastSourceId),
    copyVal(s.lastMergedAt),
    copyVal(s.scoreUpdatedAt),
    copyJson(s.autoExportResult),
    copyVal(s.createdAt),
    copyVal(s.updatedAt),
  ];
  const scoreLines = scores.map((sc) => [
    copyVal(sc.friendCode),
    copyVal(sc.musicId),
    copyVal(sc.chartIndex),
    copyVal(sc.type),
    copyVal(sc.cid),
    copyVal(sc.score),
    copyVal(sc.achievement),
    copyVal(sc.dxScore),
    copyVal(sc.fc),
    copyVal(sc.fs),
    copyVal(sc.rating),
    copyVal(sc.isNew),
    copyVal(sc.observedAt),
    copyVal(sc.updatedAt),
  ]);
  return {
    state: s,
    stateLine,
    scoreLines,
    scores,
    rawScoreCount,
    duplicateCharts,
    rejectedCharts,
    rejectedChartSamples,
    sourceMeta,
  };
}

export type MappedScoreChangeLineResult =
  | { ok: true; line: string[] }
  | { ok: false; reason: string };

export function mapScoreChangeLine(doc: MongoDoc): MappedScoreChangeLineResult {
  const parsed = parseScoreChange(doc);
  if (!parsed.ok) {
    return parsed;
  }
  const c = parsed.row;
  return {
    ok: true,
    line: [
      copyVal(c.id),
      copyVal(c.changeSetId),
      copyVal(c.friendCode),
      copyVal(c.ownerUserId),
      copyVal(c.observedAt),
      copyVal(c.sourceType),
      copyVal(c.sourceId),
      copyVal(c.syncId),
      copyVal(c.beforeScoreVersion),
      copyVal(c.afterScoreVersion),
      copyVal(c.musicId),
      copyVal(c.chartIndex),
      copyVal(c.type),
      copyJson(c.before),
      copyJson(c.after),
      copyTextArray(c.changedFields),
      copyVal(c.achievementDelta),
      copyVal(c.dxScoreDelta),
      copyVal(c.ratingDelta),
      copyVal(c.fcRankDelta),
      copyVal(c.fsRankDelta),
      copyVal(c.legacyObjectId),
      copyVal(c.createdAt),
    ],
  };
}

type SmallRowMapper = (
  doc: MongoDoc,
  scrubPii: boolean,
) => { table: BulkTableName; line: string[] };

export const SMALL_COLLECTION_MAPPERS: Record<string, SmallRowMapper> = {
  musics: (doc) => {
    const r = toMusic(doc);
    return {
      table: 'musics',
      line: [
        copyVal(r.id),
        copyVal(r.title),
        copyVal(r.type),
        copyVal(r.artist),
        copyVal(r.category),
        copyJson(r.bpm),
        copyVal(r.version),
        copyVal(r.isNew),
        copyJson(r.charts),
        copyJson(r.sync),
        copyVal(r.createdAt),
        copyVal(r.updatedAt),
      ],
    };
  },
  music_aliases: (doc) => {
    const r = toMusicAlias(doc);
    return {
      table: 'music_aliases',
      line: [
        copyVal(r.source),
        copyVal(r.sourceMusicId),
        copyTextArray(r.musicIds),
        copyVal(r.alias),
        copyVal(r.normalizedAlias),
        copyVal(r.syncRunId),
        copyVal(r.syncedAt),
        copyVal(r.createdAt),
        copyVal(r.updatedAt),
      ],
    };
  },
  bot_statuses: (doc) => {
    const r = toBotStatus(doc);
    return {
      table: 'bot_statuses',
      line: [
        copyVal(r.friendCode),
        copyVal(r.available),
        copyVal(r.lastReportedAt),
        copyVal(r.friendCount),
        copyVal(r.friendsUpdatedAt),
        copyVal(r.friendsSnapshotUpdatedAt),
        copyJson(r.friends),
        copyVal(r.remark),
        copyVal(r.cabinetUserId),
        copyVal(r.workerId),
        copyVal(r.revision),
        copyTextArray(r.consumersReady),
      ],
    };
  },
  android_app_releases: (doc) => {
    const r = toAndroidAppRelease(doc);
    return {
      table: 'android_app_releases',
      line: [
        copyVal(r.releaseId),
        copyVal(r.channel),
        copyVal(r.packageName),
        copyVal(r.versionCode),
        copyVal(r.versionName),
        copyVal(r.requiredBridgeApiVersion),
        copyVal(r.minSdk),
        copyVal(r.apkUrl),
        copyVal(r.apkSha256),
        copyVal(r.apkSize),
        copyVal(r.certificateSha256),
        copyTextArray(r.downloadHosts),
        copyVal(r.mandatory),
        copyVal(r.rolloutPercent),
        copyVal(r.notes),
        copyVal(r.publishedAt),
        copyVal(r.manifestBase64),
        copyVal(r.signatureBase64),
        copyVal(r.signatureAlgorithm),
        copyVal(r.revoked),
        copyVal(r.createdAt),
        copyVal(r.updatedAt),
      ],
    };
  },
  android_app_release_policies: (doc) => {
    const r = toAndroidAppReleasePolicy(doc);
    return {
      table: 'android_app_release_policies',
      line: [
        copyVal(r.channel),
        copyVal(r.packageName),
        copyVal(r.certificateSha256),
        copyVal(r.manifestPublicKeyBase64),
        copyTextArray(r.allowedDownloadHosts),
        copyVal(r.maxApkBytes),
        copyVal(r.enabled),
        copyVal(r.createdAt),
        copyVal(r.updatedAt),
      ],
    };
  },
  daily_product_metrics: (doc) => {
    const r = toDailyProductMetrics(doc);
    return {
      table: 'daily_product_metrics',
      line: [
        copyVal(r.date),
        copyVal(r.dauSite),
        copyVal(r.dauScore),
        copyVal(r.dauSync),
        copyVal(r.dauLogin),
        copyVal(r.dauAutoUpdate),
        copyVal(r.wauSite),
        copyVal(r.wauScore),
        copyVal(r.wauSync),
        copyVal(r.wauLogin),
        copyVal(r.wauAutoUpdate),
        copyVal(r.mauSite),
        copyVal(r.mauScore),
        copyVal(r.mauSync),
        copyVal(r.mauLogin),
        copyVal(r.mauAutoUpdate),
        copyJson(r.pageDau),
        copyJson(r.featureDau),
        copyJson(r.pageViews),
        copyJson(r.productEvents),
        copyVal(r.usersTotal),
        copyVal(r.usersCabinetBound),
        copyVal(r.usersAutoUpdateEnabled),
        copyVal(r.usersProberConfigured),
        copyVal(r.finalized),
        copyVal(r.source),
        copyVal(r.createdAt),
        copyVal(r.updatedAt),
      ],
    };
  },
  qr_login_attempts: (doc, scrubPii) => {
    const r = toQrLoginAttempt(doc);
    if (scrubPii) {
      r.token = null;
      r.refreshToken = null;
    }
    return {
      table: 'qr_login_attempts',
      line: [
        copyVal(r.id),
        copyVal(r.status),
        copyVal(r.purpose),
        copyVal(r.ownerUserId),
        copyVal(r.expectedFriendCode),
        copyVal(r.cabinetUserId),
        copyVal(r.rivalName),
        copyVal(r.computedRating),
        copyVal(r.botUserFriendCode),
        copyVal(r.dxnetJobId),
        copyVal(r.resolvedFriendCode),
        copyVal(r.token),
        copyVal(r.refreshToken),
        copyVal(r.error),
        copyVal(r.createdAt),
        copyVal(r.updatedAt),
      ],
    };
  },
  stats_card_shares: (doc) => {
    const r = toStatsCardShare(doc);
    return {
      table: 'stats_card_shares',
      line: [
        copyVal(r.id),
        copyVal(r.userId),
        copyVal(r.code),
        copyVal(r.enabled),
        copyVal(r.generation),
        copyJson(r.display),
        copyVal(r.createdAt),
        copyVal(r.updatedAt),
      ],
    };
  },
  stats_card_artifacts: (doc) => {
    const r = toStatsCardArtifact(doc);
    return {
      table: 'stats_card_artifacts',
      line: [
        copyVal(r.id),
        copyVal(r.shareId),
        copyVal(r.userId),
        copyVal(r.theme),
        copyVal(r.generation),
        copyVal(r.contentHash),
        copyVal(r.rendererVersion),
        copyVal(r.revision),
        copyVal(r.svgGzip),
        copyVal(r.etag),
        copyVal(r.generatedAt),
        copyVal(r.createdAt),
        copyVal(r.updatedAt),
      ],
    };
  },
  ...QUEUE_COLLECTION_MAPPERS,
};
