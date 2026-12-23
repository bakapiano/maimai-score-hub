-- 0010_score_changes_calendar_idx.sql — Narrow partial index on
-- score_changes (friend_code, observed_at DESC NULLS LAST) excluding
-- rating-only rows. Enables Index-Only Scan for /api/v1/me/score-history/calendar,
-- /api/v1/me/score-history, and hasEarlier lookups without random heap
-- fetches across monthly partitions.
--
-- Production note: on large live tables, pre-build concurrently per partition
-- and ATTACH PARTITION to `ON ONLY "public"."score_changes"` before deploying
-- so this idempotent IF NOT EXISTS statement is a no-op during startup migration.

CREATE INDEX IF NOT EXISTS "score_changes_friend_calendar_idx"
  ON "public"."score_changes" USING btree ("friend_code", "observed_at" DESC NULLS LAST)
  WHERE "changed_fields" <> ARRAY['rating']::text[];
