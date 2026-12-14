-- 0002_redteam_r1.sql — Round 1 adversarial review schema additions.
--
-- Forward-only migration covering:
--   1. dxnet_routing_control default enabled_claim_flows + untouched singleton repair (C1)
--   2. sync_source_receipts global source idempotency ledger (B2/C4/A11)
--   3. score_changes.legacy_object_id + partial cursor index for Mongo cutover cursors (B6)
--   4. daily_product_metrics dau_score / wau_score / mau_score (B11)
--   5. auto_update_probe_states_due_fcfs_idx NULLS FIRST ordering (C11)
--   6. auto_update_fcfs_staged idempotency ledger (C12)
--   7. sdgb_jobs execution_token / lease_expires_at + active lease partial index (C2)

ALTER TABLE "dxnet_routing_control"
  ALTER COLUMN "enabled_claim_flows" SET DEFAULT ARRAY['manual_update','qr_identity']::text[];

UPDATE "dxnet_routing_control"
   SET "enabled_claim_flows" = ARRAY['manual_update','qr_identity']::text[]
 WHERE "key" = 'singleton'
   AND "epoch" = 0
   AND cardinality("enabled_claim_flows") = 0;

CREATE TABLE IF NOT EXISTS "sync_source_receipts" (
  "source_type" text NOT NULL,
  "source_id" text NOT NULL,
  "friend_code" text NOT NULL,
  "committed_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "sync_source_receipts_pkey" PRIMARY KEY("source_type","source_id")
);
CREATE INDEX IF NOT EXISTS "sync_source_receipts_friend_code_idx"
  ON "sync_source_receipts" USING btree ("friend_code");

ALTER TABLE "score_changes"
  ADD COLUMN IF NOT EXISTS "legacy_object_id" text;
CREATE INDEX IF NOT EXISTS "score_changes_friend_legacy_timeline_idx"
  ON "score_changes" USING btree ("friend_code","observed_at" DESC NULLS LAST,"legacy_object_id" DESC NULLS LAST)
  WHERE legacy_object_id IS NOT NULL;

ALTER TABLE "daily_product_metrics"
  ADD COLUMN IF NOT EXISTS "dau_score" integer DEFAULT 0 NOT NULL,
  ADD COLUMN IF NOT EXISTS "wau_score" integer DEFAULT 0 NOT NULL,
  ADD COLUMN IF NOT EXISTS "mau_score" integer DEFAULT 0 NOT NULL;

DROP INDEX IF EXISTS "auto_update_probe_states_due_fcfs_idx";
CREATE INDEX "auto_update_probe_states_due_fcfs_idx"
  ON "auto_update_probe_states" USING btree ("next_fcfs_update_at" ASC NULLS FIRST,"pending_fcfs_requested_at" ASC NULLS FIRST)
  WHERE enabled AND cardinality(pending_fcfs_music_ids) > 0;

CREATE TABLE IF NOT EXISTS "auto_update_fcfs_staged" (
  "bucket_key" text NOT NULL,
  "friend_code" text NOT NULL,
  "created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "auto_update_fcfs_staged_pkey" PRIMARY KEY("bucket_key","friend_code")
);
CREATE INDEX IF NOT EXISTS "auto_update_fcfs_staged_created_at_idx"
  ON "auto_update_fcfs_staged" USING btree ("created_at");

ALTER TABLE "sdgb_jobs"
  ADD COLUMN IF NOT EXISTS "execution_token" text,
  ADD COLUMN IF NOT EXISTS "lease_expires_at" timestamp (3) with time zone;
CREATE INDEX IF NOT EXISTS "sdgb_jobs_active_lease_idx"
  ON "sdgb_jobs" USING btree ("status","lease_expires_at")
  WHERE status IN ('queued', 'processing');
