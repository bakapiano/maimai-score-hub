import type {
  CabinetFriendshipStatus,
  DxnetJobErrorCode,
  DxnetJobRouting,
  ScoreFetchTarget,
} from '@maimai-score-hub/shared';
import { sql } from 'drizzle-orm';
import {
  bigint,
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

import type {
  JobStage,
  JobStatus,
  JobType,
  ScoreProgress,
} from '../../../modules/job/job.types';
import type { UserNetProfile } from '../../../modules/users/user.types';
import { ACTIVE_QUEUE_STATUS_SQL, createdAt, tsz, updatedAt } from './_columns';
import { users } from './core';

// ---------------------------------------------------------------------------
// jobs  (DXNet job state machine)   Retention: 7d after created_at
// ---------------------------------------------------------------------------

export type JobExecution = {
  deliveryEpoch: number;
  attemptsStarted: number;
  workerId: string;
  startedAt: string | Date;
};

export type JobCabinetFriendship = {
  status: CabinetFriendshipStatus;
  botFriendCode: string | null;
  deliveryEpoch: number | null;
  attemptsStarted: number | null;
  sdgbJobId: string | null;
  lastError: string | null;
  returnCode1?: number | null;
  returnCode2?: number | null;
};

export const jobs = pgTable(
  'jobs',
  {
    id: text('id').primaryKey(),
    friendCode: text('friend_code'),
    jobType: text('job_type')
      .$type<JobType>()
      .notNull()
      .default('send_friend_request' as JobType),
    priority: smallint('priority').notNull().default(0),
    /** Required for all newly created jobs; nullable only on pre-cutover rows. */
    routing: jsonb('routing').$type<DxnetJobRouting | null>(),
    /** STORED generated `(routing->>'version')::int` used by routing indexes. */
    routingVersion: integer('routing_version').generatedAlwaysAs(
      sql`((routing ->> 'version'))::integer`,
    ),
    execution: jsonb('execution').$type<JobExecution | null>(),
    cabinetFriendship: jsonb(
      'cabinet_friendship',
    ).$type<JobCabinetFriendship | null>(),
    deadlineAt: tsz('deadline_at'),
    errorCode: text('error_code').$type<DxnetJobErrorCode | null>(),
    completionPending: boolean('completion_pending').notNull().default(false),
    botUserFriendCode: text('bot_user_friend_code'),
    friendRequestSentAt: text('friend_request_sent_at'),
    friendRequestWaitStartedAt: text('friend_request_wait_started_at'),
    status: text('status').$type<JobStatus>().notNull(),
    stage: text('stage').$type<JobStage>().notNull(),
    /** Large scrape payload; keep NULL once persisted to sync (see feasibility doc §4.1). */
    result: jsonb('result').$type<unknown>(),
    profile: jsonb('profile').$type<UserNetProfile | null>(),
    error: text('error'),
    scoreProgress: jsonb('score_progress').$type<ScoreProgress | null>(),
    updateScoreDuration: doublePrecision('update_score_duration'),
    diffsToScrape: integer('diffs_to_scrape').array(),
    musicIds: text('music_ids').array(),
    scoreFetchTargets: jsonb('score_fetch_targets').$type<
      ScoreFetchTarget[] | null
    >(),
    fcfsOnly: boolean('fcfs_only').notNull().default(false),
    context: jsonb('context').$type<Record<string, unknown> | null>(),
    /** STORED generated `context->>'source'`. */
    contextSource: text('context_source').generatedAlwaysAs(
      sql`(context ->> 'source')`,
    ),
    /** Next time this job may be delivered. NULL = immediately dispatchable. */
    runAt: tsz('run_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('jobs_created_at_idx').on(t.createdAt),
    index('jobs_latest_by_type_friend_idx').on(
      t.jobType,
      t.friendCode,
      t.createdAt.desc(),
    ),
    index('jobs_status_created_at_idx').on(t.status, t.createdAt.desc()),
    index('jobs_status_updated_at_idx').on(t.status, t.updatedAt.desc()),
    index('jobs_daily_full_update_lookup_idx')
      .on(t.contextSource, sql`(context ->> 'dailyTaskId')`, t.createdAt.desc())
      .where(sql`context ? 'dailyTaskId'`),
    index('jobs_fcfs_update_lookup_idx')
      .on(t.contextSource, sql`(context ->> 'fcfsTaskId')`, t.createdAt.desc())
      .where(sql`context ? 'fcfsTaskId'`),
    index('jobs_settled_full_update_lookup_idx')
      .on(
        t.contextSource,
        sql`(context ->> 'settledTaskId')`,
        t.createdAt.desc(),
      )
      .where(sql`context ? 'settledTaskId'`),
    // Active-queue partial indexes (status IN ('queued','processing')).
    index('jobs_active_status_type_created_idx')
      .on(t.status, t.jobType, t.createdAt)
      .where(ACTIVE_QUEUE_STATUS_SQL),
    index('jobs_active_bot_routing_status_idx')
      .on(t.botUserFriendCode, t.status, t.routingVersion)
      .where(ACTIVE_QUEUE_STATUS_SQL),
    index('jobs_active_deadline_sweep_idx')
      .on(t.status, t.routingVersion, t.deadlineAt)
      .where(ACTIVE_QUEUE_STATUS_SQL),
    index('jobs_pending_completion_idx')
      .on(t.updatedAt, t.id)
      .where(sql`status = 'processing' AND completion_pending = true`),
  ],
);

// ---------------------------------------------------------------------------
// sdgb_jobs  (cabinet protocol jobs)   Retention: 1d after created_at
// ---------------------------------------------------------------------------

export type SdgbJobType =
  | 'scan_qr'
  | 'get_rival_hash'
  | 'get_user_map'
  | 'add_rival'
  | 'get_music_score';
export type SdgbJobStatus = 'queued' | 'processing' | 'completed' | 'failed';
export type SdgbJobStage =
  | 'queued'
  | 'qr_auth'
  | 'preview'
  | 'login'
  | 'get_music'
  | 'logout'
  | 'cleanup'
  | 'persist';
export type SdgbSessionCleanupStatus =
  | 'not_required'
  | 'pending'
  | 'succeeded'
  | 'unconfirmed';
export type SdgbWorkerLane = 'probe' | 'interactive';
export type SdgbFailureClass =
  | 'empty_response'
  | 'network_error'
  | 'timeout'
  | 'invalid_response'
  | 'outcome_unknown'
  | 'membership_lost';

export const sdgbJobs = pgTable(
  'sdgb_jobs',
  {
    id: text('id').primaryKey(),
    jobType: text('job_type').$type<SdgbJobType>().notNull(),
    lane: text('lane').$type<SdgbWorkerLane>().notNull(),
    routingVersion: integer('routing_version').notNull().default(1),
    priority: smallint('priority').notNull().default(0),
    idempotencyKey: text('idempotency_key'),
    status: text('status').$type<SdgbJobStatus>().notNull(),
    stage: text('stage').$type<SdgbJobStage | null>(),
    cleanupStatus: text('cleanup_status')
      .$type<SdgbSessionCleanupStatus>()
      .notNull()
      .default('not_required'),
    cleanupErrorCode: text('cleanup_error_code'),
    cleanupUpdatedAt: tsz('cleanup_updated_at'),
    cleanupBlockedUntil: tsz('cleanup_blocked_until'),
    progress: jsonb('progress').$type<{ detailsFetched: number } | null>(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    result: jsonb('result').$type<Record<string, unknown> | null>(),
    resultStorage: text('result_storage').$type<'inline' | 'redis' | null>(),
    resultRef: text('result_ref'),
    resultSummary: jsonb('result_summary').$type<Record<
      string,
      unknown
    > | null>(),
    error: text('error'),
    errorCode: text('error_code'),
    executing: boolean('executing').notNull().default(false),
    claimedAt: tsz('claimed_at'),
    executionToken: text('execution_token'),
    leaseExpiresAt: tsz('lease_expires_at'),
    executionWorkerId: text('execution_worker_id'),
    executionMembershipEpoch: bigint('execution_membership_epoch', {
      mode: 'number',
    }),
    executionNetworkEpoch: bigint('execution_network_epoch', {
      mode: 'number',
    }),
    completionExecutionHash: text('completion_execution_hash'),
    attempt: integer('attempt').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(3),
    retryAt: tsz('retry_at'),
    retryReason: text('retry_reason'),
    failureClass: text('failure_class').$type<SdgbFailureClass | null>(),
    lastWorkerId: text('last_worker_id'),
    outcomeUnknown: boolean('outcome_unknown').notNull().default(false),
    requesterTag: text('requester_tag'),
    ownerUserId: text('owner_user_id'),
    ownerFriendCode: text('owner_friend_code'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('sdgb_jobs_idempotency_key_key')
      .on(t.idempotencyKey)
      .where(sql`idempotency_key IS NOT NULL`),
    index('sdgb_jobs_created_at_idx').on(t.createdAt),
    index('sdgb_jobs_updated_at_idx').on(t.updatedAt.desc()),
    index('sdgb_jobs_owner_type_status_idx').on(
      t.ownerUserId,
      t.jobType,
      t.status,
      t.createdAt.desc(),
    ),
    index('sdgb_jobs_active_lease_idx')
      .on(t.status, t.leaseExpiresAt)
      .where(ACTIVE_QUEUE_STATUS_SQL),
    index('sdgb_jobs_failed_cleanup_pending_idx')
      .on(t.updatedAt)
      .where(sql`status = 'failed' AND cleanup_status = 'pending'`),
  ],
);

// ---------------------------------------------------------------------------
// prober_export_jobs   Retention: 7d after created_at
// ---------------------------------------------------------------------------

export type ProberExportProvider = 'divingFish' | 'lxns';
export type ProberExportTrigger =
  | 'dxnet_update_score'
  | 'auto_update_rival'
  | 'auto_update_fcfs'
  | 'cabinet_qr_update'
  | 'auto_latest'
  | 'manual';
export type ProberExportStatus =
  | 'queued'
  | 'processing'
  | 'completed'
  | 'partial_failed'
  | 'failed'
  | 'skipped';
export type ProberExportProviderStatus = 'success' | 'failed' | 'skipped';
export type ProberExportProviderResult = {
  status: ProberExportProviderStatus;
  exported?: number;
  skipped?: number;
  scores?: number;
  message?: string;
  response?: unknown;
};
export type ProberExportResult = {
  divingFish?: ProberExportProviderResult | null;
  lxns?: ProberExportProviderResult | null;
};

export const proberExportJobs = pgTable(
  'prober_export_jobs',
  {
    id: text('id').primaryKey(),
    trigger: text('trigger').$type<ProberExportTrigger>().notNull(),
    kind: text('kind').$type<'auto' | 'manual'>().notNull().default('manual'),
    friendCode: text('friend_code').notNull(),
    ownerUserId: text('owner_user_id'),
    syncId: text('sync_id').notNull(),
    requestedScoreVersion: integer('requested_score_version'),
    exportedScoreVersion: integer('exported_score_version'),
    sourceJobId: text('source_job_id'),
    sourceTaskId: text('source_task_id'),
    targets: text('targets')
      .array()
      .$type<ProberExportProvider[]>()
      .notNull()
      .default(sql`'{}'::text[]`),
    status: text('status').$type<ProberExportStatus>().notNull(),
    attempts: integer('attempts').notNull().default(0),
    result: jsonb('result').$type<ProberExportResult | null>(),
    error: text('error'),
    claimedAt: tsz('claimed_at'),
    claimToken: text('claim_token'),
    completedAt: tsz('completed_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('prober_export_jobs_friend_recent_idx').on(
      t.friendCode,
      t.createdAt.desc(),
    ),
    index('prober_export_jobs_created_at_idx').on(t.createdAt),
    index('prober_export_jobs_status_updated_at_idx').on(
      t.status,
      t.updatedAt.desc(),
    ),
    index('prober_export_jobs_active_claimed_created_idx')
      .on(t.status, t.claimedAt, t.createdAt)
      .where(ACTIVE_QUEUE_STATUS_SQL),
    index('prober_export_jobs_active_kind_created_idx')
      .on(t.status, t.kind, t.createdAt)
      .where(ACTIVE_QUEUE_STATUS_SQL),
    index('prober_export_jobs_active_trigger_idx')
      .on(t.status, t.trigger)
      .where(ACTIVE_QUEUE_STATUS_SQL),
  ],
);

// ---------------------------------------------------------------------------
// prober_export_states  (per-player export watermark; fillfactor 70)
// ---------------------------------------------------------------------------

export type ProviderExportState = {
  enabled: boolean;
  configRevision?: number;
  lastSuccessVersion: number | null;
  lastAttemptVersion: number | null;
  status: 'idle' | 'processing' | 'failed';
  failureCount: number;
  nextAttemptAt: string | Date | null;
  error: string | null;
  result: ProberExportProviderResult | null;
  updatedAt: string | Date | null;
};

export type ProberExportProviders = {
  divingFish: ProviderExportState;
  lxns: ProviderExportState;
};

export const proberExportStates = pgTable(
  'prober_export_states',
  {
    friendCode: text('friend_code').primaryKey(),
    ownerUserId: text('owner_user_id'),
    providers: jsonb('providers').$type<ProberExportProviders>().notNull(),
    claimToken: text('claim_token'),
    claimUntil: tsz('claim_until'),
    claimedBy: text('claimed_by'),
    heartbeatAt: tsz('heartbeat_at'),
    nextReconcileAt: tsz('next_reconcile_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('prober_export_states_owner_user_id_idx')
      .on(t.ownerUserId)
      .where(sql`owner_user_id IS NOT NULL`),
    index('prober_export_states_claim_until_idx')
      .on(t.claimUntil)
      .where(sql`claim_until IS NOT NULL`),
    index('prober_export_states_next_reconcile_at_idx')
      .on(t.nextReconcileAt)
      .where(sql`next_reconcile_at IS NOT NULL`),
  ],
);

// ---------------------------------------------------------------------------
// auto_update_tasks   Retention: 3d after created_at
// ---------------------------------------------------------------------------

export type AutoUpdateTaskType =
  | 'rival_score_probe'
  | 'map_auxiliary_probe'
  | 'fcfs_enrichment'
  | 'settled_full_update'
  | 'daily_full_update';
export type AutoUpdateTaskStatus =
  | 'queued'
  | 'processing'
  | 'completed'
  | 'failed'
  | 'canceled';

export const autoUpdateTasks = pgTable(
  'auto_update_tasks',
  {
    id: text('id').primaryKey(),
    type: text('type').$type<AutoUpdateTaskType>().notNull(),
    friendCode: text('friend_code').notNull(),
    cabinetUserId: bigint('cabinet_user_id', { mode: 'number' }).notNull(),
    status: text('status').$type<AutoUpdateTaskStatus>().notNull(),
    priority: integer('priority').notNull().default(0),
    runAt: tsz('run_at'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    metrics: jsonb('metrics').$type<Record<string, unknown> | null>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('auto_update_tasks_created_at_idx').on(t.createdAt),
    index('auto_update_tasks_active_type_status_due_idx')
      .on(t.type, t.status, t.runAt, t.updatedAt)
      .where(ACTIVE_QUEUE_STATUS_SQL),
    index('auto_update_tasks_enrichment_status_updated_idx')
      .on(t.type, t.status, t.updatedAt.desc())
      .where(
        sql`type IN ('fcfs_enrichment', 'settled_full_update', 'daily_full_update')`,
      ),
    index('auto_update_tasks_friend_type_created_idx').on(
      t.friendCode,
      t.type,
      t.createdAt.desc(),
    ),
  ],
);

// ---------------------------------------------------------------------------
// auto_update_probe_states  (hot scheduler state; fillfactor 70)
// ---------------------------------------------------------------------------

export type AutoUpdateTier = 'hot' | 'warm' | 'cold';

export const autoUpdateProbeStates = pgTable(
  'auto_update_probe_states',
  {
    friendCode: text('friend_code').primaryKey(),
    cabinetUserId: bigint('cabinet_user_id', { mode: 'number' }).notNull(),
    enabled: boolean('enabled').notNull().default(true),
    tier: text('tier').$type<AutoUpdateTier>().notNull().default('cold'),
    lastRivalHash: text('last_rival_hash'),
    lastObservedRivalHash: text('last_observed_rival_hash'),
    lastRivalProbeAt: tsz('last_rival_probe_at'),
    nextRivalProbeAt: tsz('next_rival_probe_at'),
    lastScoreChangedAt: tsz('last_score_changed_at'),
    mapFingerprint: text('map_fingerprint'),
    mapDistanceSum: doublePrecision('map_distance_sum'),
    lastMapProbeAt: tsz('last_map_probe_at'),
    lastMapDeltaAt: tsz('last_map_delta_at'),
    nextMapProbeAt: tsz('next_map_probe_at'),
    lastAutoUpdateActivityAt: tsz('last_auto_update_activity_at'),
    pendingFullUpdateAt: tsz('pending_full_update_at'),
    rivalErrorCount: integer('rival_error_count').notNull().default(0),
    mapErrorCount: integer('map_error_count').notNull().default(0),
    lastFcfsUpdateAt: tsz('last_fcfs_update_at'),
    nextFcfsUpdateAt: tsz('next_fcfs_update_at'),
    pendingFcfsMusicIds: text('pending_fcfs_music_ids')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    pendingFcfsWindowStart: tsz('pending_fcfs_window_start'),
    pendingFcfsWindowEnd: tsz('pending_fcfs_window_end'),
    pendingFcfsRequestedAt: tsz('pending_fcfs_requested_at'),
    pendingFcfsCount: integer('pending_fcfs_count').notNull().default(0),
    fcfsErrorCount: integer('fcfs_error_count').notNull().default(0),
    pendingFastFcfsDiffs: smallint('pending_fast_fcfs_diffs')
      .array()
      .notNull()
      .default(sql`'{}'::smallint[]`),
    pendingFastApDiffs: smallint('pending_fast_ap_diffs')
      .array()
      .notNull()
      .default(sql`'{}'::smallint[]`),
    nextFastFcfsAt: tsz('next_fast_fcfs_at'),
    fastFcfsErrorCount: integer('fast_fcfs_error_count').notNull().default(0),
    pendingSettledDiffs: smallint('pending_settled_diffs')
      .array()
      .notNull()
      .default(sql`'{}'::smallint[]`),
    settledErrorCount: integer('settled_error_count').notNull().default(0),
    dxnetFriendBlockedUntil: tsz('dxnet_friend_blocked_until'),
    backoffUntil: tsz('backoff_until'),
    habitMultiplier: doublePrecision('habit_multiplier').notNull().default(1),
    loadMultiplier: doublePrecision('load_multiplier').notNull().default(1),
    schedulerVersion: text('scheduler_version')
      .notNull()
      .default('rival-first-v1'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('auto_update_probe_states_due_rival_idx')
      .on(t.nextRivalProbeAt, t.tier)
      .where(sql`enabled`),
    index('auto_update_probe_states_due_map_idx')
      .on(t.nextMapProbeAt, t.tier)
      .where(sql`enabled`),
    index('auto_update_probe_states_due_fcfs_idx')
      .on(
        t.nextFcfsUpdateAt.asc().nullsFirst(),
        t.pendingFcfsRequestedAt.asc().nullsFirst(),
      )
      .where(sql`enabled AND cardinality(pending_fcfs_music_ids) > 0`),
    index('auto_update_probe_states_due_fast_fcfs_idx')
      .on(t.nextFastFcfsAt.asc().nullsFirst())
      .where(sql`enabled AND cardinality(pending_fast_fcfs_diffs) > 0`),
    index('auto_update_probe_states_due_full_update_idx')
      .on(t.pendingFullUpdateAt)
      .where(sql`enabled AND pending_full_update_at IS NOT NULL`),
    index('auto_update_probe_states_cabinet_user_id_idx').on(t.cabinetUserId),
  ],
);

// ---------------------------------------------------------------------------
// auto_update_runs  (once-only sweep fence)   Retention: 30d after triggered_at
// ---------------------------------------------------------------------------

export const autoUpdateRuns = pgTable(
  'auto_update_runs',
  {
    /** Cron minute bucket or a prefixed business-date batch key. */
    bucketKey: text('bucket_key').primaryKey(),
    triggeredAt: tsz('triggered_at').notNull(),
    ranOn: text('ran_on').notNull().default('unknown'),
    status: text('status')
      .$type<'running' | 'completed' | 'failed'>()
      .notNull()
      .default('running'),
    finishedAt: tsz('finished_at'),
    lastError: text('last_error'),
    totalUsers: integer('total_users').notNull().default(0),
    triggered: integer('triggered').notNull().default(0),
    skippedNoChange: integer('skipped_no_change').notNull().default(0),
    failed: integer('failed').notNull().default(0),
  },
  (t) => [index('auto_update_runs_triggered_at_idx').on(t.triggeredAt)],
);

// ---------------------------------------------------------------------------
// auto_update_fcfs_staged  (FCFS window staging idempotency ledger)  Ret: 7d
// ---------------------------------------------------------------------------

export const autoUpdateFcfsStaged = pgTable(
  'auto_update_fcfs_staged',
  {
    bucketKey: text('bucket_key').notNull(),
    friendCode: text('friend_code')
      .notNull()
      .references(() => users.friendCode, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({
      name: 'auto_update_fcfs_staged_pkey',
      columns: [t.bucketKey, t.friendCode],
    }),
    index('auto_update_fcfs_staged_created_at_idx').on(t.createdAt),
    index('auto_update_fcfs_staged_friend_code_idx').on(t.friendCode),
  ],
);

// ---------------------------------------------------------------------------
// bot_friendships + bot_friendship_leases  (Friendship Lease Pool)
// ---------------------------------------------------------------------------

export type BotFriendshipKind = 'cabinet_temp' | 'manual';
export type BotFriendshipState = 'absent' | 'adding' | 'active' | 'evicting';

export const botFriendships = pgTable(
  'bot_friendships',
  {
    botFriendCode: text('bot_friend_code').notNull(),
    userFriendCode: text('user_friend_code').notNull(),
    kind: text('kind')
      .$type<BotFriendshipKind>()
      .notNull()
      .default('cabinet_temp'),
    state: text('state')
      .$type<BotFriendshipState>()
      .notNull()
      .default('absent'),
    cooldownUntil: tsz('cooldown_until'),
    lastUsedAt: tsz('last_used_at'),
    lastConfirmedAt: tsz('last_confirmed_at'),
    evictingSince: tsz('evicting_since'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({
      name: 'bot_friendships_pkey',
      columns: [t.botFriendCode, t.userFriendCode],
    }),
    index('bot_friendships_bot_state_cooldown_idx').on(
      t.botFriendCode,
      t.state,
      t.cooldownUntil,
    ),
    index('bot_friendships_user_state_idx').on(t.userFriendCode, t.state),
  ],
);

export const botFriendshipLeases = pgTable(
  'bot_friendship_leases',
  {
    jobId: text('job_id').primaryKey(),
    botFriendCode: text('bot_friend_code').notNull(),
    userFriendCode: text('user_friend_code').notNull(),
    leasedAt: tsz('leased_at').notNull().defaultNow(),
    expiresAt: tsz('expires_at').notNull(),
  },
  (t) => [
    index('bot_friendship_leases_pair_expires_idx').on(
      t.botFriendCode,
      t.userFriendCode,
      t.expiresAt,
    ),
    index('bot_friendship_leases_expires_idx').on(t.expiresAt),
  ],
);

// ---------------------------------------------------------------------------
// auto_update_v2_states + auto_update_v2_events  (Auto-Update V2 engine)
// ---------------------------------------------------------------------------

export type AutoUpdateV2State = 'idle' | 'in_session' | 'cooling';
export type AutoUpdateV2ProbeMode = 'map' | 'rival';
export type AutoUpdateV2PllPhase =
  | 'dead_zone'
  | 'syncing'
  | 'burst'
  | 'queue_backoff';

export const autoUpdateV2States = pgTable(
  'auto_update_v2_states',
  {
    friendCode: text('friend_code').primaryKey(),
    cabinetUserId: bigint('cabinet_user_id', { mode: 'number' }).notNull(),
    enabled: boolean('enabled').notNull().default(true),
    state: text('state').$type<AutoUpdateV2State>().notNull().default('idle'),
    probeMode: text('probe_mode')
      .$type<AutoUpdateV2ProbeMode>()
      .notNull()
      .default('map'),
    mapFrozenStreak: smallint('map_frozen_streak').notNull().default(0),
    nextProbeAt: tsz('next_probe_at').notNull(),
    lastProbeAt: tsz('last_probe_at'),
    lastProbeKind: text('last_probe_kind').$type<AutoUpdateV2ProbeMode | null>(),
    probeErrorCount: integer('probe_error_count').notNull().default(0),
    probeBackoffUntil: tsz('probe_backoff_until'),
    sessionId: text('session_id'),
    sessionStartedAt: tsz('session_started_at'),
    lastCreditAt: tsz('last_credit_at'),
    creditCount: integer('credit_count').notNull().default(0),
    estimatedCreditMs: integer('estimated_credit_ms').notNull().default(720000),
    pllPhase: text('pll_phase').$type<AutoUpdateV2PllPhase | null>(),
    burstStartedAt: tsz('burst_started_at'),
    sessionHadMapOnlyCredit: boolean('session_had_map_only_credit')
      .notNull()
      .default(false),
    sessionHadScoreChange: boolean('session_had_score_change')
      .notNull()
      .default(false),
    dirtyDiffs: smallint('dirty_diffs')
      .array()
      .notNull()
      .default(sql`'{}'::smallint[]`),
    enrichPriority: smallint('enrich_priority').notNull().default(0),
    enrichDueAt: tsz('enrich_due_at'),
    activeDxnetJobId: text('active_dxnet_job_id'),
    activeDxnetStartedAt: tsz('active_dxnet_started_at'),
    dxnetErrorCount: integer('dxnet_error_count').notNull().default(0),
    dxnetBackoffUntil: tsz('dxnet_backoff_until'),
    lastRivalHash: text('last_rival_hash'),
    lastMapFingerprint: text('last_map_fingerprint'),
    lastMapDistanceSum: doublePrecision('last_map_distance_sum'),
    lastMapRecheckAt: tsz('last_map_recheck_at'),
    lastFullEnrichAt: tsz('last_full_enrich_at'),
    lastActivityAt: tsz('last_activity_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('idx_au2_due_probe')
      .on(t.nextProbeAt)
      .where(sql`enabled = true`),
    index('idx_au2_due_enrich')
      .on(t.enrichPriority.desc(), t.enrichDueAt.asc())
      .where(
        sql`enabled = true AND cardinality(dirty_diffs) > 0 AND active_dxnet_job_id IS NULL`,
      ),
    index('idx_au2_in_session')
      .on(t.friendCode)
      .where(sql`enabled = true AND state = 'in_session'`),
  ],
);

export const autoUpdateV2Events = pgTable(
  'auto_update_v2_events',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    friendCode: text('friend_code').notNull(),
    sessionId: text('session_id'),
    eventType: text('event_type').notNull(),
    probeKind: text('probe_kind').$type<AutoUpdateV2ProbeMode | null>(),
    latencyMs: integer('latency_ms'),
    payload: jsonb('payload').$type<Record<string, unknown> | null>(),
    createdAt: createdAt(),
  },
  (t) => [
    index('idx_au2_events_fc_created').on(t.friendCode, t.createdAt.desc()),
    index('idx_au2_events_created').on(t.createdAt),
  ],
);
