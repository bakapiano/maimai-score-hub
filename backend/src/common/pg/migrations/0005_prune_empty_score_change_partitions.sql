-- Prune provably-empty score_changes monthly partitions outside [current_month, current_month + 2 months]
-- (e.g. empty pre-cutover historical partitions p2025_11..p2026_06 and excess future partitions).
-- Reducing attached empty partitions directly lowers PostgreSQL planner overhead on unpruned queries.
-- Safety guarantees:
--   - Fast-skips any non-empty partition without acquiring exclusive locks.
--   - For empty candidates, acquires parent -> child locks in canonical order, re-verifies 0 rows, then drops.
--   - Never touches score_changes_default or any partition holding data.
DO $$
DECLARE
  r RECORD;
  part_month timestamptz;
  min_keep timestamptz := date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  max_keep timestamptz := (date_trunc('month', now() AT TIME ZONE 'UTC') + interval '2 months') AT TIME ZONE 'UTC';
  has_rows boolean;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('score_changes:partitions'));
  FOR r IN
    SELECT c.relname
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE i.inhparent = 'public.score_changes'::regclass
       AND n.nspname = 'public'
       AND c.relname ~ '^score_changes_p[0-9]{4}_[0-9]{2}$'
     ORDER BY c.relname
  LOOP
    part_month := make_timestamptz(
      substr(r.relname, 16, 4)::int,
      substr(r.relname, 21, 2)::int,
      1, 0, 0, 0, 'UTC'
    );
    IF part_month < min_keep OR part_month > max_keep THEN
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I LIMIT 1)', r.relname) INTO has_rows;
      IF NOT has_rows THEN
        LOCK TABLE ONLY public.score_changes IN ACCESS EXCLUSIVE MODE;
        EXECUTE format('LOCK TABLE public.%I IN ACCESS EXCLUSIVE MODE', r.relname);
        EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I LIMIT 1)', r.relname) INTO has_rows;
        IF NOT has_rows THEN
          EXECUTE format('DROP TABLE public.%I', r.relname);
        END IF;
      END IF;
    END IF;
  END LOOP;
END
$$;
