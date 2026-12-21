-- 0008_user_scores_play_count.sql — Persist per-chart play_count observed from
-- SDGB GetUserMusicApi (cabinet_qr_update) on user_scores.

ALTER TABLE "public"."user_scores"
  ADD COLUMN IF NOT EXISTS "play_count" integer;
