-- 0006_auto_update_diff_fcfs.sql — Per-diff fast FC/FS lane, diff-scoped
-- settled_full_update, and settled_full_update retry tracking.

ALTER TABLE "public"."auto_update_probe_states"
  ADD COLUMN IF NOT EXISTS "pending_fast_fcfs_diffs" smallint[] NOT NULL DEFAULT '{}'::smallint[],
  ADD COLUMN IF NOT EXISTS "pending_fast_ap_diffs" smallint[] NOT NULL DEFAULT '{}'::smallint[],
  ADD COLUMN IF NOT EXISTS "next_fast_fcfs_at" timestamp (3) with time zone,
  ADD COLUMN IF NOT EXISTS "fast_fcfs_error_count" integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "pending_settled_diffs" smallint[] NOT NULL DEFAULT '{}'::smallint[],
  ADD COLUMN IF NOT EXISTS "settled_error_count" integer NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS "auto_update_probe_states_due_fast_fcfs_idx"
  ON "public"."auto_update_probe_states" USING btree ("next_fast_fcfs_at" ASC NULLS FIRST)
  WHERE enabled AND cardinality(pending_fast_fcfs_diffs) > 0;
