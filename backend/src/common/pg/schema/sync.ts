import { sql } from 'drizzle-orm';
import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

import { createdAt, tsz, updatedAt } from './_columns';

// ---------------------------------------------------------------------------
// sync_states  (Mongo: syncs, minus the embedded scores[] array)
// ---------------------------------------------------------------------------

/**
 * One row per player. `score_version` replaces the Mongoose `__v`
 * Compare-And-Set token and is bumped once per committed score merge, inside
 * the same transaction that upserts `user_scores` and inserts `score_changes`.
 *
 * Merge protocol (single PG transaction):
 *   1. `SELECT ... FROM sync_states WHERE friend_code = $1 FOR UPDATE`
 *   2. diff incoming charts against `user_scores`
 *   3. `INSERT INTO user_scores ... ON CONFLICT (friend_code, music_id, chart_index) DO UPDATE` (changed charts only)
 *   4. `INSERT INTO score_changes ... ON CONFLICT DO NOTHING`
 *   5. `UPDATE sync_states SET score_version = score_version + 1, etag = $etag, ...`
 *   6. after COMMIT: refresh / invalidate Redis `sync:latest:<friendCode>`
 */
export const syncStates = pgTable(
  'sync_states',
  {
    friendCode: text('friend_code').primaryKey(),
    /** Public sync id (legacy `syncs.id`). */
    id: text('id').notNull(),
    ownerUserId: text('owner_user_id'),
    /** Legacy source field retained during the stable-current migration. */
    jobId: text('job_id'),
    scoreVersion: integer('score_version').notNull().default(0),
    /** Strong ETag of the serialized full-score payload at `score_version`. */
    etag: text('etag'),
    lastSourceType: text('last_source_type'),
    lastSourceId: text('last_source_id'),
    lastMergedAt: tsz('last_merged_at'),
    scoreUpdatedAt: tsz('score_updated_at'),
    /** Latest prober auto-export outcome surfaced alongside the sync payload. */
    autoExportResult: jsonb('auto_export_result').$type<Record<
      string,
      unknown
    > | null>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('sync_states_id_key').on(t.id),
    index('sync_states_owner_user_id_idx')
      .on(t.ownerUserId)
      .where(sql`owner_user_id IS NOT NULL`),
    index('sync_states_job_id_idx')
      .on(t.jobId)
      .where(sql`job_id IS NOT NULL`),
    index('sync_states_score_updated_at_idx').on(t.scoreUpdatedAt),
  ],
);

// ---------------------------------------------------------------------------
// user_scores  (Mongo: syncs.scores[] — ~13.9M rows normalized)
// ---------------------------------------------------------------------------

/**
 * One row per (player, chart). `score` / `dx_score` / `fc` / `fs` keep the
 * exact legacy string payloads so API responses round-trip byte-for-byte;
 * `achievement` is the parsed integer (`100.5000%` -> 1005000) used by the
 * leaderboard / percentile index.
 */
export const userScores = pgTable(
  'user_scores',
  {
    friendCode: text('friend_code').notNull(),
    musicId: text('music_id').notNull(),
    chartIndex: smallint('chart_index').notNull(),
    type: text('type').notNull(),
    cid: text('cid').notNull(),
    score: text('score'),
    achievement: integer('achievement'),
    dxScore: text('dx_score'),
    fc: text('fc'),
    fs: text('fs'),
    rating: doublePrecision('rating'),
    isNew: boolean('is_new'),
    playCount: integer('play_count'),
    /** Backend time of the latest accepted observation of this chart. */
    observedAt: tsz('observed_at'),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({
      name: 'user_scores_pkey',
      columns: [t.friendCode, t.musicId, t.chartIndex],
    }),
    index('user_scores_chart_achievement_idx').on(
      t.musicId,
      t.chartIndex,
      t.achievement.desc(),
    ),
  ],
);

// ---------------------------------------------------------------------------
// score_changes  (monthly RANGE partitions on observed_at)
// ---------------------------------------------------------------------------

export type ScoreChangeSourceType =
  | 'dxnet_update_score'
  | 'auto_update_rival'
  | 'auto_update_fcfs'
  | 'cabinet_qr_update'
  | 'manual_score_update';

export type ScoreChangeField =
  | 'score'
  | 'dxScore'
  | 'fc'
  | 'fs'
  | 'rating'
  | 'newChart';

export type ScoreChangeValue = {
  score?: string | null;
  dxScore?: string | null;
  fc?: string | null;
  fs?: string | null;
  rating?: number | null;
};

/**
 * Declared here for Drizzle query typing only. The physical table is
 * `PARTITION BY RANGE (observed_at)` (see migrations/0001_initial.sql) and
 * monthly partitions are created by `ensureScoreChangePartitions()`.
 *
 * Idempotency: each monthly partition carries a local UNIQUE index on
 * `(source_type, source_id, music_id, chart_index)`; insert with
 * `ON CONFLICT DO NOTHING` (no conflict target).
 */
export const scoreChanges = pgTable(
  'score_changes',
  {
    id: text('id').notNull(),
    changeSetId: text('change_set_id').notNull(),
    friendCode: text('friend_code').notNull(),
    ownerUserId: text('owner_user_id'),
    observedAt: tsz('observed_at').notNull(),
    sourceType: text('source_type').$type<ScoreChangeSourceType>().notNull(),
    sourceId: text('source_id').notNull(),
    syncId: text('sync_id').notNull(),
    beforeScoreVersion: integer('before_score_version'),
    afterScoreVersion: integer('after_score_version').notNull(),
    musicId: text('music_id').notNull(),
    chartIndex: smallint('chart_index').notNull(),
    type: text('type').notNull(),
    before: jsonb('before')
      .$type<ScoreChangeValue>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    after: jsonb('after')
      .$type<ScoreChangeValue>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    changedFields: text('changed_fields')
      .array()
      .$type<ScoreChangeField[]>()
      .notNull()
      .default(sql`'{}'::text[]`),
    achievementDelta: doublePrecision('achievement_delta'),
    dxScoreDelta: integer('dx_score_delta'),
    ratingDelta: doublePrecision('rating_delta'),
    fcRankDelta: integer('fc_rank_delta'),
    fsRankDelta: integer('fs_rank_delta'),
    /** Preserves pre-cutover Mongo ObjectId for legacy cursor pagination (B6). */
    legacyObjectId: text('legacy_object_id'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: 'score_changes_pkey', columns: [t.id, t.observedAt] }),
    index('score_changes_friend_timeline_idx').on(
      t.friendCode,
      t.observedAt.desc(),
      t.id.desc(),
    ),
    index('score_changes_friend_legacy_timeline_idx')
      .on(t.friendCode, t.observedAt.desc(), t.legacyObjectId.desc())
      .where(sql`legacy_object_id IS NOT NULL`),
    index('score_changes_friend_chart_idx').on(
      t.friendCode,
      t.musicId,
      t.chartIndex,
      t.observedAt.desc(),
    ),
    index('score_changes_daily_changed_users_idx').on(
      t.observedAt,
      t.friendCode,
    ),
    index('score_changes_friend_calendar_idx')
      .on(t.friendCode, t.observedAt.desc())
      .where(sql`changed_fields <> ARRAY['rating']::text[]`),
  ],
);

// ---------------------------------------------------------------------------
// sync_source_receipts  (global source idempotency ledger)
// ---------------------------------------------------------------------------

export const syncSourceReceipts = pgTable(
  'sync_source_receipts',
  {
    sourceType: text('source_type').notNull(),
    sourceId: text('source_id').notNull(),
    friendCode: text('friend_code').notNull(),
    committedAt: tsz('committed_at').notNull().defaultNow(),
    hasUnresolvedCharts: boolean('has_unresolved_charts'),
    changedChartCount: integer('changed_chart_count'),
  },
  (t) => [
    primaryKey({
      name: 'sync_source_receipts_pkey',
      columns: [t.sourceType, t.sourceId],
    }),
    index('sync_source_receipts_friend_code_idx').on(t.friendCode),
  ],
);
