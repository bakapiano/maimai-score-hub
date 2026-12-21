-- 0007_qr_login_preview_identity.sql — Store native GetUserPreviewApi
-- identity fields (expected_awakening_count, rating_source) and pre-addRival
-- bot snapshot friend codes on qr_login_attempts for exact QR identity matching.

ALTER TABLE "public"."qr_login_attempts"
  ADD COLUMN IF NOT EXISTS "expected_awakening_count" integer,
  ADD COLUMN IF NOT EXISTS "rating_source" text,
  ADD COLUMN IF NOT EXISTS "before_friend_codes" text[];
