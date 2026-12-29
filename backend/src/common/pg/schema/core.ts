import type {
  DxnetClaimFlow,
  ScoreViewFilter,
  StatsCardDisplay,
  StatsCardTheme,
} from '@maimai-score-hub/shared';
import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  customType,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

import type { UserNetProfile } from '../../../modules/users/user.types';
import { createdAt, tsz, updatedAt } from './_columns';

/** `bytea` <-> Node `Buffer`. */
export const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'bytea';
  },
});

// ---------------------------------------------------------------------------
// users  (Mongo: userentities)
// ---------------------------------------------------------------------------

/**
 * `id` keeps the legacy 24-hex Mongo ObjectId string so JWT `sub`, session
 * rows and every `ownerUserId` reference survive the migration unchanged.
 * New rows get an ObjectId-compatible id from `newEntityId()`.
 */
export const users = pgTable(
  'users',
  {
    id: text('id').primaryKey(),
    friendCode: text('friend_code').notNull(),
    username: text('username'),
    passwordHash: text('password_hash'),
    passwordUpdatedAt: tsz('password_updated_at'),
    divingFishImportToken: text('diving_fish_import_token'),
    lxnsImportToken: text('lxns_import_token'),
    profile: jsonb('profile').$type<UserNetProfile | null>(),
    /** Sync score_version fence for profile.rating materialization writes. */
    profileRatingScoreVersion: integer('profile_rating_score_version'),
    /** Monotonic observation timestamp for bot friend-list profile patches (B-R3-08). */
    friendProfileUpdatedAt: tsz('friend_profile_updated_at'),
    lastActiveAt: tsz('last_active_at'),
    cabinetUserId: bigint('cabinet_user_id', { mode: 'number' }),
    autoUpdate: boolean('auto_update').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('users_friend_code_key').on(t.friendCode),
    uniqueIndex('users_username_key')
      .on(t.username)
      .where(sql`username IS NOT NULL`),
    index('users_auto_update_cabinet_idx')
      .on(t.autoUpdate, t.cabinetUserId)
      .where(sql`auto_update = true`),
    index('users_cabinet_user_id_idx')
      .on(t.cabinetUserId)
      .where(sql`cabinet_user_id IS NOT NULL`),
    index('users_created_at_idx').on(t.createdAt.desc()),
  ],
);

// ---------------------------------------------------------------------------
// auth_sessions / passkey_credentials / qr_login_attempts
// ---------------------------------------------------------------------------

export const authSessions = pgTable(
  'auth_sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    previousTokenHash: text('previous_token_hash'),
    rotatedAt: tsz('rotated_at'),
    deviceLabel: text('device_label').notNull(),
    userAgent: text('user_agent'),
    lastUsedAt: tsz('last_used_at').notNull(),
    /** Retention: rows with expires_at < now() are purged by PgRetentionService. */
    expiresAt: tsz('expires_at').notNull(),
    revokedAt: tsz('revoked_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('auth_sessions_token_hash_key').on(t.tokenHash),
    index('auth_sessions_previous_token_hash_idx')
      .on(t.previousTokenHash)
      .where(sql`previous_token_hash IS NOT NULL`),
    index('auth_sessions_user_active_idx').on(
      t.userId,
      t.revokedAt,
      t.lastUsedAt.desc(),
    ),
    index('auth_sessions_expires_at_idx').on(t.expiresAt),
  ],
);

export type PasskeyDeviceType = 'singleDevice' | 'multiDevice';

export const passkeyCredentials = pgTable(
  'passkey_credentials',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    credentialId: text('credential_id').notNull(),
    publicKey: bytea('public_key').notNull(),
    counter: bigint('counter', { mode: 'number' }).notNull().default(0),
    transports: text('transports')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    deviceType: text('device_type').$type<PasskeyDeviceType>().notNull(),
    backedUp: boolean('backed_up').notNull().default(false),
    name: text('name').notNull(),
    lastUsedAt: tsz('last_used_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('passkey_credentials_credential_id_key').on(t.credentialId),
    index('passkey_credentials_user_created_idx').on(
      t.userId,
      t.createdAt.desc(),
    ),
  ],
);

export type MiniProgramProviderRow = 'wechat' | 'qq';

export const miniProgramIdentities = pgTable(
  'mini_program_identities',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider').$type<MiniProgramProviderRow>().notNull(),
    openid: text('openid').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('mini_program_identities_provider_openid_key').on(
      t.provider,
      t.openid,
    ),
    uniqueIndex('mini_program_identities_user_provider_key').on(
      t.userId,
      t.provider,
    ),
  ],
);

export type QqBotIdTypeRow = 'openid' | 'guild_user';

export const qqBotIdentities = pgTable(
  'qq_bot_identities',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    botAppId: text('bot_app_id').notNull(),
    idType: text('id_type').$type<QqBotIdTypeRow>().notNull().default('openid'),
    externalId: text('external_id').notNull(),
    notifyEnabled: boolean('notify_enabled').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('qq_bot_identities_app_ext_key').on(
      t.botAppId,
      t.idType,
      t.externalId,
    ),
    uniqueIndex('qq_bot_identities_user_app_type_key').on(
      t.userId,
      t.botAppId,
      t.idType,
    ),
  ],
);

export type QrLoginStatus =
  | 'pending'
  | 'adding_rival'
  | 'waiting_snapshot'
  | 'matched'
  | 'failed';
export type CabinetIdentityPurpose = 'login' | 'cabinet_binding';
export type CabinetRatingSource = 'preview' | 'computed_b50';

/** Retention: 24h after created_at (PgRetentionService). */
export const qrLoginAttempts = pgTable(
  'qr_login_attempts',
  {
    id: text('id').primaryKey(),
    status: text('status').$type<QrLoginStatus>().notNull(),
    purpose: text('purpose')
      .$type<CabinetIdentityPurpose>()
      .notNull()
      .default('login'),
    ownerUserId: text('owner_user_id'),
    expectedFriendCode: text('expected_friend_code'),
    cabinetUserId: bigint('cabinet_user_id', { mode: 'number' }).notNull(),
    rivalName: text('rival_name'),
    computedRating: doublePrecision('computed_rating'),
    expectedAwakeningCount: integer('expected_awakening_count'),
    ratingSource: text('rating_source').$type<CabinetRatingSource>(),
    beforeFriendCodes: text('before_friend_codes').array(),
    botUserFriendCode: text('bot_user_friend_code'),
    dxnetJobId: text('dxnet_job_id'),
    resolvedFriendCode: text('resolved_friend_code'),
    token: text('token'),
    refreshToken: text('refresh_token'),
    error: text('error'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('qr_login_attempts_owner_user_id_idx')
      .on(t.ownerUserId)
      .where(sql`owner_user_id IS NOT NULL`),
    index('qr_login_attempts_created_at_idx').on(t.createdAt),
  ],
);

// ---------------------------------------------------------------------------
// musics / music_aliases
// ---------------------------------------------------------------------------

export type ChartPayload = {
  cid?: string;
  level?: string;
  detailLevel?: number;
  notes?: unknown;
  charter?: string;
};

export const musics = pgTable(
  'musics',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    type: text('type').notNull(),
    artist: text('artist'),
    category: text('category'),
    /** Mixed number | string | null in the upstream catalog. */
    bpm: jsonb('bpm').$type<number | string | null>(),
    version: text('version'),
    isNew: boolean('is_new'),
    charts: jsonb('charts')
      .$type<ChartPayload[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    sync: jsonb('sync').$type<{
      createdAt?: string | Date | null;
      updatedAt?: string | Date | null;
      lastSyncedAt?: string | Date | null;
    } | null>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('musics_type_idx').on(t.type)],
);

export const MUSIC_ALIAS_SOURCES = ['yuzuchan', 'lxns'] as const;
export type MusicAliasSource = (typeof MUSIC_ALIAS_SOURCES)[number];

export const musicAliases = pgTable(
  'music_aliases',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    source: text('source').$type<MusicAliasSource>().notNull(),
    sourceMusicId: text('source_music_id').notNull(),
    musicIds: text('music_ids')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    alias: text('alias').notNull(),
    normalizedAlias: text('normalized_alias').notNull(),
    syncRunId: text('sync_run_id').notNull(),
    syncedAt: tsz('synced_at').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('music_aliases_source_alias_key').on(
      t.source,
      t.sourceMusicId,
      t.normalizedAlias,
    ),
    index('music_aliases_music_ids_gin').using('gin', t.musicIds),
    index('music_aliases_source_run_idx').on(t.source, t.syncRunId),
  ],
);

export const catalogMeta = pgTable('catalog_meta', {
  key: text('key').primaryKey().default('music'),
  revision: bigint('revision', { mode: 'number' }).notNull().default(0),
  updatedAt: updatedAt(),
});

// ---------------------------------------------------------------------------
// bot_statuses
// ---------------------------------------------------------------------------

export type BotFriendEntry = {
  friendCode: string;
  userName: string | null;
  rating: number | null;
  awakeningCount?: number | null;
};

export const botStatuses = pgTable('bot_statuses', {
  friendCode: text('friend_code').primaryKey(),
  available: boolean('available').notNull(),
  lastReportedAt: tsz('last_reported_at').notNull(),
  friendCount: integer('friend_count'),
  friendsUpdatedAt: tsz('friends_updated_at'),
  friendsSnapshotUpdatedAt: tsz('friends_snapshot_updated_at'),
  friends: jsonb('friends')
    .$type<BotFriendEntry[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  remark: text('remark'),
  cabinetUserId: bigint('cabinet_user_id', { mode: 'number' }),
  workerId: text('worker_id'),
  revision: text('revision'),
  consumersReady: text('consumers_ready')
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
});

// ---------------------------------------------------------------------------
// android_app_releases / android_app_release_policies
// ---------------------------------------------------------------------------

export const androidAppReleases = pgTable(
  'android_app_releases',
  {
    releaseId: text('release_id').primaryKey(),
    channel: text('channel').notNull(),
    packageName: text('package_name').notNull(),
    versionCode: integer('version_code').notNull(),
    versionName: text('version_name').notNull(),
    requiredBridgeApiVersion: integer('required_bridge_api_version').notNull(),
    minSdk: integer('min_sdk').notNull(),
    apkUrl: text('apk_url').notNull(),
    apkSha256: text('apk_sha256').notNull(),
    apkSize: bigint('apk_size', { mode: 'number' }).notNull(),
    certificateSha256: text('certificate_sha256').notNull(),
    downloadHosts: text('download_hosts').array().notNull(),
    mandatory: boolean('mandatory').notNull(),
    rolloutPercent: integer('rollout_percent').notNull(),
    notes: text('notes').notNull().default(''),
    publishedAt: tsz('published_at').notNull(),
    manifestBase64: text('manifest_base64').notNull(),
    signatureBase64: text('signature_base64').notNull(),
    signatureAlgorithm: text('signature_algorithm').notNull(),
    revoked: boolean('revoked').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('android_app_releases_version_key').on(
      t.channel,
      t.packageName,
      t.versionCode.desc(),
    ),
    index('android_app_releases_published_at_idx').on(t.publishedAt),
    index('android_app_releases_revoked_idx').on(t.revoked),
  ],
);

export const androidAppReleasePolicies = pgTable(
  'android_app_release_policies',
  {
    channel: text('channel').primaryKey(),
    packageName: text('package_name').notNull(),
    certificateSha256: text('certificate_sha256').notNull(),
    manifestPublicKeyBase64: text('manifest_public_key_base64').notNull(),
    allowedDownloadHosts: text('allowed_download_hosts').array().notNull(),
    maxApkBytes: bigint('max_apk_bytes', { mode: 'number' }).notNull(),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('android_app_release_policies_package_idx').on(t.packageName)],
);

// ---------------------------------------------------------------------------
// daily_product_metrics
// ---------------------------------------------------------------------------

export const dailyProductMetrics = pgTable('daily_product_metrics', {
  /** Calendar date in Asia/Shanghai (UTC+8), format YYYY-MM-DD. */
  date: text('date').primaryKey(),
  dauSite: integer('dau_site').notNull().default(0),
  dauScore: integer('dau_score').notNull().default(0),
  dauSync: integer('dau_sync').notNull().default(0),
  dauLogin: integer('dau_login').notNull().default(0),
  dauAutoUpdate: integer('dau_auto_update').notNull().default(0),
  wauSite: integer('wau_site').notNull().default(0),
  wauScore: integer('wau_score').notNull().default(0),
  wauSync: integer('wau_sync').notNull().default(0),
  wauLogin: integer('wau_login').notNull().default(0),
  wauAutoUpdate: integer('wau_auto_update').notNull().default(0),
  mauSite: integer('mau_site').notNull().default(0),
  mauScore: integer('mau_score').notNull().default(0),
  mauSync: integer('mau_sync').notNull().default(0),
  mauLogin: integer('mau_login').notNull().default(0),
  mauAutoUpdate: integer('mau_auto_update').notNull().default(0),
  pageDau: jsonb('page_dau')
    .$type<Record<string, number>>()
    .notNull()
    .default(sql`'{}'::jsonb`),
  featureDau: jsonb('feature_dau')
    .$type<Record<string, number>>()
    .notNull()
    .default(sql`'{}'::jsonb`),
  pageViews: jsonb('page_views')
    .$type<Record<string, number>>()
    .notNull()
    .default(sql`'{}'::jsonb`),
  productEvents: jsonb('product_events')
    .$type<Record<string, number>>()
    .notNull()
    .default(sql`'{}'::jsonb`),
  usersTotal: integer('users_total').notNull().default(0),
  usersCabinetBound: integer('users_cabinet_bound').notNull().default(0),
  usersAutoUpdateEnabled: integer('users_auto_update_enabled')
    .notNull()
    .default(0),
  usersProberConfigured: integer('users_prober_configured')
    .notNull()
    .default(0),
  finalized: boolean('finalized').notNull().default(false),
  source: text('source').$type<'live' | 'backfill'>().notNull().default('live'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// ---------------------------------------------------------------------------
// dxnet_routing_control  (singleton row, key = 'singleton')
// ---------------------------------------------------------------------------

export const dxnetRoutingControl = pgTable('dxnet_routing_control', {
  key: text('key').$type<'singleton'>().primaryKey().default('singleton'),
  epoch: integer('epoch').notNull().default(0),
  botAllowlist: text('bot_allowlist').array(),
  enabledClaimFlows: text('enabled_claim_flows')
    .array()
    .$type<DxnetClaimFlow[]>()
    .notNull()
    .default(sql`ARRAY['manual_update','qr_identity']::text[]`),
  claimCanaryByFlow: jsonb('claim_canary_by_flow')
    .$type<{ manual_update?: string[] | null }>()
    .notNull()
    .default(sql`'{}'::jsonb`),
});

// ---------------------------------------------------------------------------
// stats_card_shares / stats_card_artifacts
// ---------------------------------------------------------------------------

export const statsCardShares = pgTable(
  'stats_card_shares',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    code: text('code'),
    enabled: boolean('enabled').notNull().default(false),
    generation: integer('generation').notNull().default(0),
    display: jsonb('display').$type<StatsCardDisplay>().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('stats_card_shares_user_id_key').on(t.userId),
    uniqueIndex('stats_card_shares_code_key')
      .on(t.code)
      .where(sql`code IS NOT NULL`),
  ],
);

export const statsCardArtifacts = pgTable(
  'stats_card_artifacts',
  {
    id: text('id').primaryKey(),
    shareId: text('share_id').notNull(),
    userId: text('user_id').notNull(),
    theme: text('theme').$type<StatsCardTheme>().notNull(),
    generation: integer('generation').notNull(),
    contentHash: text('content_hash').notNull(),
    rendererVersion: text('renderer_version').notNull(),
    /** Compare-and-swap token; an older renderer cannot replace a newer artifact. */
    revision: text('revision').notNull(),
    svgGzip: bytea('svg_gzip').notNull(),
    etag: text('etag').notNull(),
    generatedAt: tsz('generated_at').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('stats_card_artifacts_share_theme_key').on(t.shareId, t.theme),
    index('stats_card_artifacts_user_id_idx').on(t.userId),
  ],
);

// ---------------------------------------------------------------------------
// user_score_views  (saved custom score views)
// ---------------------------------------------------------------------------

export const userScoreViews = pgTable(
  'user_score_views',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    queryText: text('query_text'),
    filterJson: jsonb('filter_json').$type<ScoreViewFilter>().notNull(),
    pinned: boolean('pinned').notNull().default(false),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('user_score_views_user_order_idx').on(
      t.userId,
      t.pinned.desc(),
      t.sortOrder.asc(),
      t.updatedAt.desc(),
    ),
  ],
);

// ---------------------------------------------------------------------------
// schema_migrations  (one-off data migration fences, e.g. dxnet routing v2)
// ---------------------------------------------------------------------------

export const schemaMigrations = pgTable('schema_migrations', {
  key: text('key').primaryKey(),
  appliedAt: tsz('applied_at').notNull().defaultNow(),
  details: jsonb('details').$type<Record<string, unknown> | null>(),
});
