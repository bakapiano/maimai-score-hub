/**
 * Drizzle schema barrel for the PostgreSQL 17 backend store.
 *
 * Import tables from here (`import { users, jobs } from '../../common/pg/schema'`)
 * and use `PgService.db` (typed with this schema) for queries.
 */
export * from './_columns';
export * from './core';
export * from './sync';
export * from './ops';

import * as core from './core';
import * as ops from './ops';
import * as sync from './sync';

export const pgSchema = {
  users: core.users,
  authSessions: core.authSessions,
  passkeyCredentials: core.passkeyCredentials,
  miniProgramIdentities: core.miniProgramIdentities,
  qqBotIdentities: core.qqBotIdentities,
  qrLoginAttempts: core.qrLoginAttempts,
  musics: core.musics,
  musicAliases: core.musicAliases,
  catalogMeta: core.catalogMeta,
  botStatuses: core.botStatuses,
  androidAppReleases: core.androidAppReleases,
  androidAppReleasePolicies: core.androidAppReleasePolicies,
  dailyProductMetrics: core.dailyProductMetrics,
  dxnetRoutingControl: core.dxnetRoutingControl,
  statsCardShares: core.statsCardShares,
  statsCardArtifacts: core.statsCardArtifacts,
  schemaMigrations: core.schemaMigrations,
  syncStates: sync.syncStates,
  userScores: sync.userScores,
  scoreChanges: sync.scoreChanges,
  syncSourceReceipts: sync.syncSourceReceipts,
  jobs: ops.jobs,
  sdgbJobs: ops.sdgbJobs,
  proberExportJobs: ops.proberExportJobs,
  proberExportStates: ops.proberExportStates,
  autoUpdateTasks: ops.autoUpdateTasks,
  autoUpdateProbeStates: ops.autoUpdateProbeStates,
  autoUpdateRuns: ops.autoUpdateRuns,
  autoUpdateFcfsStaged: ops.autoUpdateFcfsStaged,
  autoUpdateV2States: ops.autoUpdateV2States,
  autoUpdateV2Events: ops.autoUpdateV2Events,
  botFriendships: ops.botFriendships,
  botFriendshipLeases: ops.botFriendshipLeases,
};

export type PgSchema = typeof pgSchema;

// Row types --------------------------------------------------------------
export type UserRow = typeof core.users.$inferSelect;
export type NewUserRow = typeof core.users.$inferInsert;
export type AuthSessionRow = typeof core.authSessions.$inferSelect;
export type NewAuthSessionRow = typeof core.authSessions.$inferInsert;
export type PasskeyCredentialRow = typeof core.passkeyCredentials.$inferSelect;
export type NewPasskeyCredentialRow =
  typeof core.passkeyCredentials.$inferInsert;
export type MiniProgramIdentityRow =
  typeof core.miniProgramIdentities.$inferSelect;
export type NewMiniProgramIdentityRow =
  typeof core.miniProgramIdentities.$inferInsert;
export type QqBotIdentityRow = typeof core.qqBotIdentities.$inferSelect;
export type NewQqBotIdentityRow = typeof core.qqBotIdentities.$inferInsert;
export type QrLoginAttemptRow = typeof core.qrLoginAttempts.$inferSelect;
export type NewQrLoginAttemptRow = typeof core.qrLoginAttempts.$inferInsert;
export type MusicRow = typeof core.musics.$inferSelect;
export type NewMusicRow = typeof core.musics.$inferInsert;
export type MusicAliasRow = typeof core.musicAliases.$inferSelect;
export type NewMusicAliasRow = typeof core.musicAliases.$inferInsert;
export type CatalogMetaRow = typeof core.catalogMeta.$inferSelect;
export type NewCatalogMetaRow = typeof core.catalogMeta.$inferInsert;
export type BotStatusRow = typeof core.botStatuses.$inferSelect;
export type NewBotStatusRow = typeof core.botStatuses.$inferInsert;
export type AndroidAppReleaseRow = typeof core.androidAppReleases.$inferSelect;
export type NewAndroidAppReleaseRow =
  typeof core.androidAppReleases.$inferInsert;
export type AndroidAppReleasePolicyRow =
  typeof core.androidAppReleasePolicies.$inferSelect;
export type NewAndroidAppReleasePolicyRow =
  typeof core.androidAppReleasePolicies.$inferInsert;
export type DailyProductMetricsRow =
  typeof core.dailyProductMetrics.$inferSelect;
export type NewDailyProductMetricsRow =
  typeof core.dailyProductMetrics.$inferInsert;
export type DxnetRoutingControlRow =
  typeof core.dxnetRoutingControl.$inferSelect;
export type StatsCardShareRow = typeof core.statsCardShares.$inferSelect;
export type NewStatsCardShareRow = typeof core.statsCardShares.$inferInsert;
export type StatsCardArtifactRow = typeof core.statsCardArtifacts.$inferSelect;
export type NewStatsCardArtifactRow =
  typeof core.statsCardArtifacts.$inferInsert;
export type SyncStateRow = typeof sync.syncStates.$inferSelect;
export type NewSyncStateRow = typeof sync.syncStates.$inferInsert;
export type UserScoreRow = typeof sync.userScores.$inferSelect;
export type NewUserScoreRow = typeof sync.userScores.$inferInsert;
export type ScoreChangeRow = typeof sync.scoreChanges.$inferSelect;
export type NewScoreChangeRow = typeof sync.scoreChanges.$inferInsert;
export type SyncSourceReceiptRow = typeof sync.syncSourceReceipts.$inferSelect;
export type NewSyncSourceReceiptRow =
  typeof sync.syncSourceReceipts.$inferInsert;
export type JobRow = typeof ops.jobs.$inferSelect;
export type NewJobRow = typeof ops.jobs.$inferInsert;
export type SdgbJobRow = typeof ops.sdgbJobs.$inferSelect;
export type NewSdgbJobRow = typeof ops.sdgbJobs.$inferInsert;
export type ProberExportJobRow = typeof ops.proberExportJobs.$inferSelect;
export type NewProberExportJobRow = typeof ops.proberExportJobs.$inferInsert;
export type ProberExportStateRow = typeof ops.proberExportStates.$inferSelect;
export type NewProberExportStateRow =
  typeof ops.proberExportStates.$inferInsert;
export type AutoUpdateTaskRow = typeof ops.autoUpdateTasks.$inferSelect;
export type NewAutoUpdateTaskRow = typeof ops.autoUpdateTasks.$inferInsert;
export type AutoUpdateProbeStateRow =
  typeof ops.autoUpdateProbeStates.$inferSelect;
export type NewAutoUpdateProbeStateRow =
  typeof ops.autoUpdateProbeStates.$inferInsert;
export type AutoUpdateRunRow = typeof ops.autoUpdateRuns.$inferSelect;
export type NewAutoUpdateRunRow = typeof ops.autoUpdateRuns.$inferInsert;
export type AutoUpdateFcfsStagedRow =
  typeof ops.autoUpdateFcfsStaged.$inferSelect;
export type NewAutoUpdateFcfsStagedRow =
  typeof ops.autoUpdateFcfsStaged.$inferInsert;
export type BotFriendshipRow = typeof ops.botFriendships.$inferSelect;
export type NewBotFriendshipRow = typeof ops.botFriendships.$inferInsert;
export type BotFriendshipLeaseRow = typeof ops.botFriendshipLeases.$inferSelect;
export type NewBotFriendshipLeaseRow =
  typeof ops.botFriendshipLeases.$inferInsert;
export type AutoUpdateV2StateRow = typeof ops.autoUpdateV2States.$inferSelect;
export type NewAutoUpdateV2StateRow = typeof ops.autoUpdateV2States.$inferInsert;
export type AutoUpdateV2EventRow = typeof ops.autoUpdateV2Events.$inferSelect;
export type NewAutoUpdateV2EventRow = typeof ops.autoUpdateV2Events.$inferInsert;
