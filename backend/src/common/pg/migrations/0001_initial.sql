-- 0001_initial.sql — maimai Score Hub PostgreSQL 17 baseline schema.
--
-- Generated from backend/src/common/pg/schema/*.ts (drizzle-kit 0.31) and then
-- hand-adjusted for features drizzle-kit cannot express:
--   * score_changes is PARTITION BY RANGE (observed_at); monthly partitions
--     (score_changes_pYYYY_MM + local UNIQUE (source_type, source_id, music_id,
--     chart_index)) are created by ensureScoreChangePartitions().
--   * fillfactor = 70 on hot, frequently-updated tables (HOT updates).
--   * Mongo TTL indexes are replaced by PgRetentionService batched deletes.
--
-- Forward-only: never edit after it has been applied; add 0002_*.sql instead.

CREATE TABLE "android_app_release_policies" (
	"channel" text PRIMARY KEY NOT NULL,
	"package_name" text NOT NULL,
	"certificate_sha256" text NOT NULL,
	"manifest_public_key_base64" text NOT NULL,
	"allowed_download_hosts" text[] NOT NULL,
	"max_apk_bytes" bigint NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "android_app_releases" (
	"release_id" text PRIMARY KEY NOT NULL,
	"channel" text NOT NULL,
	"package_name" text NOT NULL,
	"version_code" integer NOT NULL,
	"version_name" text NOT NULL,
	"required_bridge_api_version" integer NOT NULL,
	"min_sdk" integer NOT NULL,
	"apk_url" text NOT NULL,
	"apk_sha256" text NOT NULL,
	"apk_size" bigint NOT NULL,
	"certificate_sha256" text NOT NULL,
	"download_hosts" text[] NOT NULL,
	"mandatory" boolean NOT NULL,
	"rollout_percent" integer NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"published_at" timestamp (3) with time zone NOT NULL,
	"manifest_base64" text NOT NULL,
	"signature_base64" text NOT NULL,
	"signature_algorithm" text NOT NULL,
	"revoked" boolean DEFAULT false NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "auth_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"token_hash" text NOT NULL,
	"previous_token_hash" text,
	"rotated_at" timestamp (3) with time zone,
	"device_label" text NOT NULL,
	"user_agent" text,
	"last_used_at" timestamp (3) with time zone NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL,
	"revoked_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "bot_statuses" (
	"friend_code" text PRIMARY KEY NOT NULL,
	"available" boolean NOT NULL,
	"last_reported_at" timestamp (3) with time zone NOT NULL,
	"friend_count" integer,
	"friends_updated_at" timestamp (3) with time zone,
	"friends" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"remark" text,
	"cabinet_user_id" bigint,
	"worker_id" text,
	"revision" text,
	"consumers_ready" text[] DEFAULT '{}'::text[] NOT NULL
) WITH (fillfactor = 70);

CREATE TABLE "daily_product_metrics" (
	"date" text PRIMARY KEY NOT NULL,
	"dau_site" integer DEFAULT 0 NOT NULL,
	"dau_sync" integer DEFAULT 0 NOT NULL,
	"dau_login" integer DEFAULT 0 NOT NULL,
	"dau_auto_update" integer DEFAULT 0 NOT NULL,
	"wau_site" integer DEFAULT 0 NOT NULL,
	"wau_sync" integer DEFAULT 0 NOT NULL,
	"wau_login" integer DEFAULT 0 NOT NULL,
	"wau_auto_update" integer DEFAULT 0 NOT NULL,
	"mau_site" integer DEFAULT 0 NOT NULL,
	"mau_sync" integer DEFAULT 0 NOT NULL,
	"mau_login" integer DEFAULT 0 NOT NULL,
	"mau_auto_update" integer DEFAULT 0 NOT NULL,
	"page_dau" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"feature_dau" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"page_views" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"product_events" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"users_total" integer DEFAULT 0 NOT NULL,
	"users_cabinet_bound" integer DEFAULT 0 NOT NULL,
	"users_auto_update_enabled" integer DEFAULT 0 NOT NULL,
	"users_prober_configured" integer DEFAULT 0 NOT NULL,
	"finalized" boolean DEFAULT false NOT NULL,
	"source" text DEFAULT 'live' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "dxnet_routing_control" (
	"key" text PRIMARY KEY DEFAULT 'singleton' NOT NULL,
	"epoch" integer DEFAULT 0 NOT NULL,
	"bot_allowlist" text[],
	"enabled_claim_flows" text[] DEFAULT '{}'::text[] NOT NULL,
	"claim_canary_by_flow" jsonb DEFAULT '{}'::jsonb NOT NULL
) WITH (fillfactor = 70);

CREATE TABLE "music_aliases" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"source" text NOT NULL,
	"source_music_id" text NOT NULL,
	"music_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"alias" text NOT NULL,
	"normalized_alias" text NOT NULL,
	"sync_run_id" text NOT NULL,
	"synced_at" timestamp (3) with time zone NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "musics" (
	"id" text PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"type" text NOT NULL,
	"artist" text,
	"category" text,
	"bpm" jsonb,
	"version" text,
	"is_new" boolean,
	"charts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"sync" jsonb,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "passkey_credentials" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"credential_id" text NOT NULL,
	"public_key" "bytea" NOT NULL,
	"counter" bigint DEFAULT 0 NOT NULL,
	"transports" text[] DEFAULT '{}'::text[] NOT NULL,
	"device_type" text NOT NULL,
	"backed_up" boolean DEFAULT false NOT NULL,
	"name" text NOT NULL,
	"last_used_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "qr_login_attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"purpose" text DEFAULT 'login' NOT NULL,
	"owner_user_id" text,
	"expected_friend_code" text,
	"cabinet_user_id" bigint NOT NULL,
	"rival_name" text,
	"computed_rating" double precision,
	"bot_user_friend_code" text,
	"dxnet_job_id" text,
	"resolved_friend_code" text,
	"token" text,
	"refresh_token" text,
	"error" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "schema_migrations" (
	"key" text PRIMARY KEY NOT NULL,
	"applied_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"details" jsonb
);

CREATE TABLE "stats_card_artifacts" (
	"id" text PRIMARY KEY NOT NULL,
	"share_id" text NOT NULL,
	"user_id" text NOT NULL,
	"theme" text NOT NULL,
	"generation" integer NOT NULL,
	"content_hash" text NOT NULL,
	"renderer_version" text NOT NULL,
	"revision" text NOT NULL,
	"svg_gzip" "bytea" NOT NULL,
	"etag" text NOT NULL,
	"generated_at" timestamp (3) with time zone NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "stats_card_shares" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"code" text,
	"enabled" boolean DEFAULT false NOT NULL,
	"generation" integer DEFAULT 0 NOT NULL,
	"display" jsonb NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "users" (
	"id" text PRIMARY KEY NOT NULL,
	"friend_code" text NOT NULL,
	"username" text,
	"password_hash" text,
	"password_updated_at" timestamp (3) with time zone,
	"diving_fish_import_token" text,
	"lxns_import_token" text,
	"profile" jsonb,
	"profile_rating_score_version" integer,
	"last_active_at" timestamp (3) with time zone,
	"cabinet_user_id" bigint,
	"auto_update" boolean DEFAULT false NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "score_changes" (
	"id" text NOT NULL,
	"change_set_id" text NOT NULL,
	"friend_code" text NOT NULL,
	"owner_user_id" text,
	"observed_at" timestamp (3) with time zone NOT NULL,
	"source_type" text NOT NULL,
	"source_id" text NOT NULL,
	"sync_id" text NOT NULL,
	"before_score_version" integer,
	"after_score_version" integer NOT NULL,
	"music_id" text NOT NULL,
	"chart_index" smallint NOT NULL,
	"type" text NOT NULL,
	"before" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"after" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"changed_fields" text[] DEFAULT '{}'::text[] NOT NULL,
	"achievement_delta" double precision,
	"dx_score_delta" integer,
	"rating_delta" double precision,
	"fc_rank_delta" integer,
	"fs_rank_delta" integer,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "score_changes_pkey" PRIMARY KEY("id","observed_at")
) PARTITION BY RANGE ("observed_at");

CREATE TABLE "sync_states" (
	"friend_code" text PRIMARY KEY NOT NULL,
	"id" text NOT NULL,
	"owner_user_id" text,
	"job_id" text,
	"score_version" integer DEFAULT 0 NOT NULL,
	"etag" text,
	"last_source_type" text,
	"last_source_id" text,
	"last_merged_at" timestamp (3) with time zone,
	"score_updated_at" timestamp (3) with time zone,
	"auto_export_result" jsonb,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
) WITH (fillfactor = 70);

CREATE TABLE "user_scores" (
	"friend_code" text NOT NULL,
	"music_id" text NOT NULL,
	"chart_index" smallint NOT NULL,
	"type" text NOT NULL,
	"cid" text NOT NULL,
	"score" text,
	"achievement" integer,
	"dx_score" text,
	"fc" text,
	"fs" text,
	"rating" double precision,
	"is_new" boolean,
	"observed_at" timestamp (3) with time zone,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_scores_pkey" PRIMARY KEY("friend_code","music_id","chart_index")
);

CREATE TABLE "auto_update_probe_states" (
	"friend_code" text PRIMARY KEY NOT NULL,
	"cabinet_user_id" bigint NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"tier" text DEFAULT 'cold' NOT NULL,
	"last_rival_hash" text,
	"last_rival_probe_at" timestamp (3) with time zone,
	"next_rival_probe_at" timestamp (3) with time zone,
	"last_score_changed_at" timestamp (3) with time zone,
	"map_fingerprint" text,
	"map_distance_sum" double precision,
	"last_map_probe_at" timestamp (3) with time zone,
	"last_map_delta_at" timestamp (3) with time zone,
	"next_map_probe_at" timestamp (3) with time zone,
	"last_auto_update_activity_at" timestamp (3) with time zone,
	"pending_full_update_at" timestamp (3) with time zone,
	"rival_error_count" integer DEFAULT 0 NOT NULL,
	"map_error_count" integer DEFAULT 0 NOT NULL,
	"last_fcfs_update_at" timestamp (3) with time zone,
	"next_fcfs_update_at" timestamp (3) with time zone,
	"pending_fcfs_music_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"pending_fcfs_window_start" timestamp (3) with time zone,
	"pending_fcfs_window_end" timestamp (3) with time zone,
	"pending_fcfs_requested_at" timestamp (3) with time zone,
	"pending_fcfs_count" integer DEFAULT 0 NOT NULL,
	"fcfs_error_count" integer DEFAULT 0 NOT NULL,
	"backoff_until" timestamp (3) with time zone,
	"habit_multiplier" double precision DEFAULT 1 NOT NULL,
	"load_multiplier" double precision DEFAULT 1 NOT NULL,
	"scheduler_version" text DEFAULT 'rival-first-v1' NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
) WITH (fillfactor = 70);

CREATE TABLE "auto_update_runs" (
	"bucket_key" text PRIMARY KEY NOT NULL,
	"triggered_at" timestamp (3) with time zone NOT NULL,
	"ran_on" text DEFAULT 'unknown' NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"finished_at" timestamp (3) with time zone,
	"last_error" text,
	"total_users" integer DEFAULT 0 NOT NULL,
	"triggered" integer DEFAULT 0 NOT NULL,
	"skipped_no_change" integer DEFAULT 0 NOT NULL,
	"failed" integer DEFAULT 0 NOT NULL
);

CREATE TABLE "auto_update_tasks" (
	"id" text PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"friend_code" text NOT NULL,
	"cabinet_user_id" bigint NOT NULL,
	"status" text NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"run_at" timestamp (3) with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"metrics" jsonb,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"friend_code" text,
	"job_type" text DEFAULT 'send_friend_request' NOT NULL,
	"priority" smallint DEFAULT 0 NOT NULL,
	"routing" jsonb,
	"routing_version" integer GENERATED ALWAYS AS (((routing ->> 'version'))::integer) STORED,
	"execution" jsonb,
	"cabinet_friendship" jsonb,
	"deadline_at" timestamp (3) with time zone,
	"error_code" text,
	"completion_pending" boolean DEFAULT false NOT NULL,
	"bot_user_friend_code" text,
	"friend_request_sent_at" text,
	"friend_request_wait_started_at" text,
	"status" text NOT NULL,
	"stage" text NOT NULL,
	"result" jsonb,
	"profile" jsonb,
	"error" text,
	"score_progress" jsonb,
	"update_score_duration" double precision,
	"diffs_to_scrape" integer[],
	"music_ids" text[],
	"score_fetch_targets" jsonb,
	"fcfs_only" boolean DEFAULT false NOT NULL,
	"context" jsonb,
	"context_source" text GENERATED ALWAYS AS ((context ->> 'source')) STORED,
	"run_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "prober_export_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"trigger" text NOT NULL,
	"kind" text DEFAULT 'manual' NOT NULL,
	"friend_code" text NOT NULL,
	"owner_user_id" text,
	"sync_id" text NOT NULL,
	"requested_score_version" integer,
	"exported_score_version" integer,
	"source_job_id" text,
	"source_task_id" text,
	"targets" text[] DEFAULT '{}'::text[] NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"result" jsonb,
	"error" text,
	"claimed_at" timestamp (3) with time zone,
	"claim_token" text,
	"completed_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "prober_export_states" (
	"friend_code" text PRIMARY KEY NOT NULL,
	"owner_user_id" text,
	"providers" jsonb NOT NULL,
	"claim_token" text,
	"claim_until" timestamp (3) with time zone,
	"claimed_by" text,
	"heartbeat_at" timestamp (3) with time zone,
	"next_reconcile_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
) WITH (fillfactor = 70);

CREATE TABLE "sdgb_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"job_type" text NOT NULL,
	"lane" text NOT NULL,
	"routing_version" integer DEFAULT 1 NOT NULL,
	"priority" smallint DEFAULT 0 NOT NULL,
	"idempotency_key" text,
	"status" text NOT NULL,
	"stage" text,
	"cleanup_status" text DEFAULT 'not_required' NOT NULL,
	"cleanup_error_code" text,
	"cleanup_updated_at" timestamp (3) with time zone,
	"cleanup_blocked_until" timestamp (3) with time zone,
	"progress" jsonb,
	"payload" jsonb NOT NULL,
	"result" jsonb,
	"result_storage" text,
	"result_ref" text,
	"result_summary" jsonb,
	"error" text,
	"error_code" text,
	"executing" boolean DEFAULT false NOT NULL,
	"claimed_at" timestamp (3) with time zone,
	"execution_token" text,
	"execution_worker_id" text,
	"execution_membership_epoch" bigint,
	"execution_network_epoch" bigint,
	"completion_execution_hash" text,
	"attempt" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 3 NOT NULL,
	"retry_at" timestamp (3) with time zone,
	"retry_reason" text,
	"failure_class" text,
	"last_worker_id" text,
	"outcome_unknown" boolean DEFAULT false NOT NULL,
	"requester_tag" text,
	"owner_user_id" text,
	"owner_friend_code" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);

ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "passkey_credentials" ADD CONSTRAINT "passkey_credentials_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
CREATE INDEX "android_app_release_policies_package_idx" ON "android_app_release_policies" USING btree ("package_name");
CREATE UNIQUE INDEX "android_app_releases_version_key" ON "android_app_releases" USING btree ("channel","package_name","version_code" DESC NULLS LAST);
CREATE INDEX "android_app_releases_published_at_idx" ON "android_app_releases" USING btree ("published_at");
CREATE INDEX "android_app_releases_revoked_idx" ON "android_app_releases" USING btree ("revoked");
CREATE UNIQUE INDEX "auth_sessions_token_hash_key" ON "auth_sessions" USING btree ("token_hash");
CREATE INDEX "auth_sessions_previous_token_hash_idx" ON "auth_sessions" USING btree ("previous_token_hash") WHERE previous_token_hash IS NOT NULL;
CREATE INDEX "auth_sessions_user_active_idx" ON "auth_sessions" USING btree ("user_id","revoked_at","last_used_at" DESC NULLS LAST);
CREATE INDEX "auth_sessions_expires_at_idx" ON "auth_sessions" USING btree ("expires_at");
CREATE UNIQUE INDEX "music_aliases_source_alias_key" ON "music_aliases" USING btree ("source","source_music_id","normalized_alias");
CREATE INDEX "music_aliases_music_ids_gin" ON "music_aliases" USING gin ("music_ids");
CREATE INDEX "music_aliases_source_run_idx" ON "music_aliases" USING btree ("source","sync_run_id");
CREATE INDEX "musics_type_idx" ON "musics" USING btree ("type");
CREATE UNIQUE INDEX "passkey_credentials_credential_id_key" ON "passkey_credentials" USING btree ("credential_id");
CREATE INDEX "passkey_credentials_user_created_idx" ON "passkey_credentials" USING btree ("user_id","created_at" DESC NULLS LAST);
CREATE INDEX "qr_login_attempts_owner_user_id_idx" ON "qr_login_attempts" USING btree ("owner_user_id") WHERE owner_user_id IS NOT NULL;
CREATE INDEX "qr_login_attempts_created_at_idx" ON "qr_login_attempts" USING btree ("created_at");
CREATE UNIQUE INDEX "stats_card_artifacts_share_theme_key" ON "stats_card_artifacts" USING btree ("share_id","theme");
CREATE INDEX "stats_card_artifacts_user_id_idx" ON "stats_card_artifacts" USING btree ("user_id");
CREATE UNIQUE INDEX "stats_card_shares_user_id_key" ON "stats_card_shares" USING btree ("user_id");
CREATE UNIQUE INDEX "stats_card_shares_code_key" ON "stats_card_shares" USING btree ("code") WHERE code IS NOT NULL;
CREATE UNIQUE INDEX "users_friend_code_key" ON "users" USING btree ("friend_code");
CREATE UNIQUE INDEX "users_username_key" ON "users" USING btree ("username") WHERE username IS NOT NULL;
CREATE INDEX "users_auto_update_cabinet_idx" ON "users" USING btree ("auto_update","cabinet_user_id");
CREATE INDEX "users_cabinet_user_id_idx" ON "users" USING btree ("cabinet_user_id") WHERE cabinet_user_id IS NOT NULL;
CREATE INDEX "users_created_at_idx" ON "users" USING btree ("created_at" DESC NULLS LAST);
CREATE INDEX "score_changes_friend_timeline_idx" ON "score_changes" USING btree ("friend_code","observed_at" DESC NULLS LAST,"id" DESC NULLS LAST);
CREATE INDEX "score_changes_friend_chart_idx" ON "score_changes" USING btree ("friend_code","music_id","chart_index","observed_at" DESC NULLS LAST);
CREATE INDEX "score_changes_daily_changed_users_idx" ON "score_changes" USING btree ("observed_at","friend_code");
CREATE UNIQUE INDEX "sync_states_id_key" ON "sync_states" USING btree ("id");
CREATE INDEX "sync_states_owner_user_id_idx" ON "sync_states" USING btree ("owner_user_id") WHERE owner_user_id IS NOT NULL;
CREATE INDEX "sync_states_job_id_idx" ON "sync_states" USING btree ("job_id") WHERE job_id IS NOT NULL;
CREATE INDEX "sync_states_export_version_idx" ON "sync_states" USING btree ("friend_code","score_version","id");
CREATE INDEX "sync_states_score_updated_at_idx" ON "sync_states" USING btree ("score_updated_at");
CREATE INDEX "user_scores_chart_achievement_idx" ON "user_scores" USING btree ("music_id","chart_index","achievement" DESC NULLS LAST);
CREATE INDEX "auto_update_probe_states_due_rival_idx" ON "auto_update_probe_states" USING btree ("next_rival_probe_at","tier") WHERE enabled;
CREATE INDEX "auto_update_probe_states_due_map_idx" ON "auto_update_probe_states" USING btree ("next_map_probe_at","tier") WHERE enabled;
CREATE INDEX "auto_update_probe_states_due_fcfs_idx" ON "auto_update_probe_states" USING btree ("next_fcfs_update_at") WHERE enabled AND cardinality(pending_fcfs_music_ids) > 0;
CREATE INDEX "auto_update_probe_states_due_full_update_idx" ON "auto_update_probe_states" USING btree ("pending_full_update_at") WHERE enabled AND pending_full_update_at IS NOT NULL;
CREATE INDEX "auto_update_probe_states_cabinet_user_id_idx" ON "auto_update_probe_states" USING btree ("cabinet_user_id");
CREATE INDEX "auto_update_runs_triggered_at_idx" ON "auto_update_runs" USING btree ("triggered_at");
CREATE INDEX "auto_update_tasks_created_at_idx" ON "auto_update_tasks" USING btree ("created_at");
CREATE INDEX "auto_update_tasks_active_type_status_due_idx" ON "auto_update_tasks" USING btree ("type","status","run_at","updated_at") WHERE status IN ('queued', 'processing');
CREATE INDEX "auto_update_tasks_enrichment_status_updated_idx" ON "auto_update_tasks" USING btree ("type","status","updated_at" DESC NULLS LAST) WHERE type IN ('fcfs_enrichment', 'settled_full_update', 'daily_full_update');
CREATE INDEX "auto_update_tasks_friend_type_created_idx" ON "auto_update_tasks" USING btree ("friend_code","type","created_at" DESC NULLS LAST);
CREATE INDEX "jobs_created_at_idx" ON "jobs" USING btree ("created_at");
CREATE INDEX "jobs_bot_status_idx" ON "jobs" USING btree ("bot_user_friend_code","status");
CREATE INDEX "jobs_latest_by_type_friend_idx" ON "jobs" USING btree ("job_type","friend_code","created_at" DESC NULLS LAST);
CREATE INDEX "jobs_status_created_at_idx" ON "jobs" USING btree ("status","created_at" DESC NULLS LAST);
CREATE INDEX "jobs_status_updated_at_idx" ON "jobs" USING btree ("status","updated_at" DESC NULLS LAST);
CREATE INDEX "jobs_daily_full_update_lookup_idx" ON "jobs" USING btree ("context_source",(context ->> 'dailyTaskId'),"created_at" DESC NULLS LAST) WHERE context ? 'dailyTaskId';
CREATE INDEX "jobs_fcfs_update_lookup_idx" ON "jobs" USING btree ("context_source",(context ->> 'fcfsTaskId'),"created_at" DESC NULLS LAST) WHERE context ? 'fcfsTaskId';
CREATE INDEX "jobs_settled_full_update_lookup_idx" ON "jobs" USING btree ("context_source",(context ->> 'settledTaskId'),"created_at" DESC NULLS LAST) WHERE context ? 'settledTaskId';
CREATE INDEX "jobs_active_status_type_created_idx" ON "jobs" USING btree ("status","job_type","created_at") WHERE status IN ('queued', 'processing');
CREATE INDEX "jobs_active_bot_routing_status_idx" ON "jobs" USING btree ("bot_user_friend_code","status","routing_version") WHERE status IN ('queued', 'processing');
CREATE INDEX "jobs_active_deadline_sweep_idx" ON "jobs" USING btree ("status","routing_version","deadline_at") WHERE status IN ('queued', 'processing');
CREATE INDEX "jobs_active_run_at_idx" ON "jobs" USING btree ("run_at","created_at") WHERE status IN ('queued', 'processing');
CREATE INDEX "prober_export_jobs_friend_recent_idx" ON "prober_export_jobs" USING btree ("friend_code","created_at" DESC NULLS LAST);
CREATE INDEX "prober_export_jobs_created_at_idx" ON "prober_export_jobs" USING btree ("created_at");
CREATE INDEX "prober_export_jobs_status_updated_at_idx" ON "prober_export_jobs" USING btree ("status","updated_at" DESC NULLS LAST);
CREATE INDEX "prober_export_jobs_active_claimed_created_idx" ON "prober_export_jobs" USING btree ("status","claimed_at","created_at") WHERE status IN ('queued', 'processing');
CREATE INDEX "prober_export_jobs_active_kind_created_idx" ON "prober_export_jobs" USING btree ("status","kind","created_at") WHERE status IN ('queued', 'processing');
CREATE INDEX "prober_export_jobs_active_trigger_idx" ON "prober_export_jobs" USING btree ("status","trigger") WHERE status IN ('queued', 'processing');
CREATE INDEX "prober_export_states_owner_user_id_idx" ON "prober_export_states" USING btree ("owner_user_id") WHERE owner_user_id IS NOT NULL;
CREATE INDEX "prober_export_states_claim_until_idx" ON "prober_export_states" USING btree ("claim_until") WHERE claim_until IS NOT NULL;
CREATE INDEX "prober_export_states_next_reconcile_at_idx" ON "prober_export_states" USING btree ("next_reconcile_at") WHERE next_reconcile_at IS NOT NULL;
CREATE UNIQUE INDEX "sdgb_jobs_idempotency_key_key" ON "sdgb_jobs" USING btree ("idempotency_key") WHERE idempotency_key IS NOT NULL;
CREATE INDEX "sdgb_jobs_created_at_idx" ON "sdgb_jobs" USING btree ("created_at");
CREATE INDEX "sdgb_jobs_updated_at_idx" ON "sdgb_jobs" USING btree ("updated_at" DESC NULLS LAST);
CREATE INDEX "sdgb_jobs_owner_type_status_idx" ON "sdgb_jobs" USING btree ("owner_user_id","job_type","status","created_at" DESC NULLS LAST);
CREATE INDEX "sdgb_jobs_active_status_type_idx" ON "sdgb_jobs" USING btree ("status","job_type","created_at") WHERE status IN ('queued', 'processing');
CREATE INDEX "sdgb_jobs_active_lane_retry_idx" ON "sdgb_jobs" USING btree ("status","lane","retry_at","created_at") WHERE status IN ('queued', 'processing');
CREATE INDEX "sdgb_jobs_active_claimed_at_idx" ON "sdgb_jobs" USING btree ("status","claimed_at") WHERE status IN ('queued', 'processing');

-- Catch-all partition so out-of-range observed_at values never fail inserts.
-- ensureScoreChangePartitions() keeps it empty by pre-creating months ahead.
CREATE TABLE "score_changes_default" PARTITION OF "score_changes" DEFAULT;
CREATE UNIQUE INDEX "score_changes_default_source_chart_key" ON "score_changes_default" USING btree ("source_type","source_id","music_id","chart_index","observed_at");

-- Seed the DXNet routing singleton (idempotent).
INSERT INTO "dxnet_routing_control" ("key") VALUES ('singleton') ON CONFLICT ("key") DO NOTHING;

