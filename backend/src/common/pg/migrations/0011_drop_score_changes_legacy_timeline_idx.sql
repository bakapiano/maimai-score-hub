-- 0011_drop_score_changes_legacy_timeline_idx.sql — Drop the unused 0-scan
-- Mongo-cutover partial index score_changes_friend_legacy_timeline_idx (~694 MB
-- across monthly partitions). The legacy_object_id column itself is retained
-- for backwards compatibility.

DROP INDEX IF EXISTS "public"."score_changes_friend_legacy_timeline_idx";
