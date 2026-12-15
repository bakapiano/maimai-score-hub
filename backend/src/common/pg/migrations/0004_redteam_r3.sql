-- 0004_redteam_r3.sql — Round 3 adversarial review schema additions & fixes.
--
-- Forward-only migration covering:
--   1. sync_source_receipts.has_unresolved_charts & changed_chart_count (B-R3-02 / C-R3-04)
--      + combined UNION ALL ownership conflict validation, backfill & verification (A-R3-09)
--   2. users.friend_profile_updated_at for monotonic friend-list profile updates (B-R3-08)
--   3. catalog_meta durable revision table seeded with ('music', 0) (B-R3-09)
--   4. auto_update_fcfs_staged orphan cleanup + FK to users(friend_code) ON DELETE CASCADE (B-R3-05)
--   5. auto_update_probe_states.last_observed_rival_hash + backfill from last_rival_hash (C-R3-09)

ALTER TABLE "public"."sync_source_receipts"
  ADD COLUMN IF NOT EXISTS "has_unresolved_charts" boolean;

ALTER TABLE "public"."sync_source_receipts"
  ADD COLUMN IF NOT EXISTS "changed_chart_count" integer;

DO $$
DECLARE
  conflict_rec record;
  mismatch_rec record;
BEGIN
  -- 1a. Detect any contradictory (source_type, source_id) -> friend_code ownership
  --     across score_changes, sync_states, and existing sync_source_receipts.
  SELECT combined.source_type,
         combined.source_id,
         count(DISTINCT combined.friend_code) AS owner_count
    INTO conflict_rec
    FROM (
      SELECT "source_type", "source_id", "friend_code"
        FROM "public"."score_changes"
       WHERE "source_type" <> ''
         AND "source_id" <> ''
      UNION ALL
      SELECT "last_source_type" AS "source_type",
             "last_source_id" AS "source_id",
             "friend_code"
        FROM "public"."sync_states"
       WHERE "last_source_type" IS NOT NULL
         AND "last_source_type" <> ''
         AND "last_source_id" IS NOT NULL
         AND "last_source_id" <> ''
      UNION ALL
      SELECT "source_type", "source_id", "friend_code"
        FROM "public"."sync_source_receipts"
       WHERE "source_type" <> ''
         AND "source_id" <> ''
    ) AS combined
   GROUP BY combined.source_type, combined.source_id
  HAVING count(DISTINCT combined.friend_code) > 1
   LIMIT 1;

  IF FOUND THEN
    RAISE EXCEPTION
      'sync_source_receipts ownership conflict for (source_type=%, source_id=%): % distinct friend_codes across score_changes / sync_states / sync_source_receipts',
      conflict_rec.source_type,
      conflict_rec.source_id,
      conflict_rec.owner_count;
  END IF;

  -- 1b. Backfill missing receipts from the validated combined source set.
  INSERT INTO "public"."sync_source_receipts" (
    "source_type",
    "source_id",
    "friend_code",
    "committed_at"
  )
  SELECT combined.source_type,
         combined.source_id,
         MIN(combined.friend_code),
         COALESCE(MIN(combined.committed_at), now())
    FROM (
      SELECT "source_type",
             "source_id",
             "friend_code",
             "observed_at" AS "committed_at"
        FROM "public"."score_changes"
       WHERE "source_type" <> ''
         AND "source_id" <> ''
      UNION ALL
      SELECT "last_source_type" AS "source_type",
             "last_source_id" AS "source_id",
             "friend_code",
             COALESCE("last_merged_at", "updated_at", now()) AS "committed_at"
        FROM "public"."sync_states"
       WHERE "last_source_type" IS NOT NULL
         AND "last_source_type" <> ''
         AND "last_source_id" IS NOT NULL
         AND "last_source_id" <> ''
    ) AS combined
   GROUP BY combined.source_type, combined.source_id
  ON CONFLICT ("source_type", "source_id") DO NOTHING;

  -- 1c. Verify exact key-to-owner correspondence post-backfill.
  SELECT src.source_type,
         src.source_id,
         src.friend_code AS expected_friend_code,
         r."friend_code" AS actual_friend_code
    INTO mismatch_rec
    FROM (
      SELECT DISTINCT "source_type", "source_id", "friend_code"
        FROM "public"."score_changes"
       WHERE "source_type" <> ''
         AND "source_id" <> ''
      UNION
      SELECT DISTINCT "last_source_type" AS "source_type",
                      "last_source_id" AS "source_id",
                      "friend_code"
        FROM "public"."sync_states"
       WHERE "last_source_type" IS NOT NULL
         AND "last_source_type" <> ''
         AND "last_source_id" IS NOT NULL
         AND "last_source_id" <> ''
    ) AS src
    LEFT JOIN "public"."sync_source_receipts" r
      ON r."source_type" = src.source_type
     AND r."source_id" = src.source_id
   WHERE r."friend_code" IS DISTINCT FROM src.friend_code
   LIMIT 1;

  IF FOUND THEN
    RAISE EXCEPTION
      'sync_source_receipts verification mismatch for (source_type=%, source_id=%): expected friend_code=%, actual=%',
      mismatch_rec.source_type,
      mismatch_rec.source_id,
      mismatch_rec.expected_friend_code,
      mismatch_rec.actual_friend_code;
  END IF;
END $$;

ALTER TABLE "public"."users"
  ADD COLUMN IF NOT EXISTS "friend_profile_updated_at" timestamp (3) with time zone;

CREATE TABLE IF NOT EXISTS "public"."catalog_meta" (
  "key" text PRIMARY KEY DEFAULT 'music',
  "revision" bigint NOT NULL DEFAULT 0,
  "updated_at" timestamp (3) with time zone NOT NULL DEFAULT now()
);

INSERT INTO "public"."catalog_meta" ("key", "revision")
VALUES ('music', 0)
ON CONFLICT ("key") DO NOTHING;

DELETE FROM "public"."auto_update_fcfs_staged" s
 WHERE NOT EXISTS (
   SELECT 1
     FROM "public"."users" u
    WHERE u."friend_code" = s."friend_code"
 );

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public'
       AND t.relname = 'auto_update_fcfs_staged'
       AND c.conname = 'auto_update_fcfs_staged_friend_code_fkey'
  ) THEN
    ALTER TABLE "public"."auto_update_fcfs_staged"
      ADD CONSTRAINT "auto_update_fcfs_staged_friend_code_fkey"
      FOREIGN KEY ("friend_code")
      REFERENCES "public"."users" ("friend_code")
      ON DELETE CASCADE;
  END IF;
END $$;

ALTER TABLE "public"."auto_update_probe_states"
  ADD COLUMN IF NOT EXISTS "last_observed_rival_hash" text;

UPDATE "public"."auto_update_probe_states"
   SET "last_observed_rival_hash" = "last_rival_hash"
 WHERE "last_observed_rival_hash" IS NULL
   AND "last_rival_hash" IS NOT NULL;
