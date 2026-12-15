-- 0003_redteam_r2.sql — Round 2 adversarial review schema additions.
--
-- Forward-only migration covering:
--   1. bot_statuses.friends_snapshot_updated_at + backfill (B-R2-07)
--   2. auto_update_fcfs_staged_friend_code_idx for account deletion (B-R2-05)
--   3. sync_source_receipts idempotent backfill from score_changes & sync_states (A-R2-07/B-R2-02)
--   4. sdgb_jobs_failed_cleanup_pending_idx for failed-pending cleanup recovery (C-R2-01)
--   5. jobs_pending_completion_idx for ordered stale completion recovery (C-R2-04)

ALTER TABLE "bot_statuses"
  ADD COLUMN IF NOT EXISTS "friends_snapshot_updated_at" timestamp (3) with time zone;

UPDATE "bot_statuses"
   SET "friends_snapshot_updated_at" = "friends_updated_at"
 WHERE "friends_snapshot_updated_at" IS NULL
   AND "friends_updated_at" IS NOT NULL
   AND jsonb_typeof("friends") = 'array'
   AND jsonb_array_length("friends") > 0;

CREATE INDEX IF NOT EXISTS "auto_update_fcfs_staged_friend_code_idx"
  ON "auto_update_fcfs_staged" USING btree ("friend_code");

INSERT INTO "sync_source_receipts" ("source_type", "source_id", "friend_code", "committed_at")
SELECT "source_type", "source_id", MIN("friend_code"), MIN("observed_at")
  FROM "score_changes"
 WHERE "source_type" <> ''
   AND "source_id" <> ''
 GROUP BY "source_type", "source_id"
HAVING count(DISTINCT "friend_code") = 1
ON CONFLICT ("source_type", "source_id") DO NOTHING;

INSERT INTO "sync_source_receipts" ("source_type", "source_id", "friend_code", "committed_at")
SELECT "last_source_type", "last_source_id", MIN("friend_code"), COALESCE(MIN("last_merged_at"), now())
  FROM "sync_states"
 WHERE "last_source_type" IS NOT NULL
   AND "last_source_type" <> ''
   AND "last_source_id" IS NOT NULL
   AND "last_source_id" <> ''
 GROUP BY "last_source_type", "last_source_id"
HAVING count(DISTINCT "friend_code") = 1
ON CONFLICT ("source_type", "source_id") DO NOTHING;

CREATE INDEX IF NOT EXISTS "sdgb_jobs_failed_cleanup_pending_idx"
  ON "sdgb_jobs" USING btree ("updated_at")
  WHERE status = 'failed' AND cleanup_status = 'pending';

CREATE INDEX IF NOT EXISTS "jobs_pending_completion_idx"
  ON "jobs" USING btree ("updated_at","id")
  WHERE status = 'processing' AND completion_pending = true;
