-- Auto-Update V2 parallel engine schema (migration 0016)
-- Hot state machine table (`fillfactor = 70` for high-churn HOT updates) + 7d event log.

CREATE TABLE IF NOT EXISTS auto_update_v2_states (
  friend_code                 text PRIMARY KEY,
  cabinet_user_id             bigint NOT NULL,
  enabled                     boolean NOT NULL DEFAULT true,

  -- 3-state machine
  state                       text NOT NULL DEFAULT 'idle',
  probe_mode                  text NOT NULL DEFAULT 'map',
  map_frozen_streak           smallint NOT NULL DEFAULT 0,

  -- Unified probe clock
  next_probe_at               timestamptz NOT NULL,
  last_probe_at               timestamptz,
  last_probe_kind             text,
  probe_error_count           integer NOT NULL DEFAULT 0,
  probe_backoff_until         timestamptz,

  -- Session & Credit-PLL
  session_id                  text,
  session_started_at          timestamptz,
  last_credit_at              timestamptz,
  credit_count                integer NOT NULL DEFAULT 0,
  estimated_credit_ms         integer NOT NULL DEFAULT 720000,
  pll_phase                   text,
  burst_started_at            timestamptz,
  session_had_map_only_credit boolean NOT NULL DEFAULT false,
  session_had_score_change    boolean NOT NULL DEFAULT false,

  -- Unified DXNet enrich queue & independent backoff
  dirty_diffs                 smallint[] NOT NULL DEFAULT '{}'::smallint[],
  enrich_priority             smallint NOT NULL DEFAULT 0,
  enrich_due_at               timestamptz,
  active_dxnet_job_id         text,
  active_dxnet_started_at     timestamptz,
  dxnet_error_count           integer NOT NULL DEFAULT 0,
  dxnet_backoff_until         timestamptz,

  -- Snapshot baselines
  last_rival_hash             text,
  last_map_fingerprint        text,
  last_map_distance_sum       double precision,
  last_map_recheck_at         timestamptz,
  last_full_enrich_at         timestamptz,
  last_activity_at            timestamptz,

  created_at                  timestamptz NOT NULL DEFAULT NOW(),
  updated_at                  timestamptz NOT NULL DEFAULT NOW(),

  CONSTRAINT au2_state_chk CHECK (state IN ('idle', 'in_session', 'cooling')),
  CONSTRAINT au2_probe_mode_chk CHECK (probe_mode IN ('map', 'rival')),
  CONSTRAINT au2_pll_phase_chk CHECK (
    pll_phase IS NULL OR pll_phase IN ('dead_zone', 'syncing', 'burst', 'queue_backoff')
  )
) WITH (fillfactor = 70);

CREATE INDEX IF NOT EXISTS idx_au2_due_probe
  ON auto_update_v2_states (next_probe_at)
  WHERE enabled = true;

CREATE INDEX IF NOT EXISTS idx_au2_due_enrich
  ON auto_update_v2_states (enrich_priority DESC, enrich_due_at ASC)
  WHERE enabled = true
    AND cardinality(dirty_diffs) > 0
    AND active_dxnet_job_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_au2_in_session
  ON auto_update_v2_states (friend_code)
  WHERE enabled = true AND state = 'in_session';

CREATE TABLE IF NOT EXISTS auto_update_v2_events (
  id           bigserial PRIMARY KEY,
  friend_code  text NOT NULL,
  session_id   text,
  event_type   text NOT NULL,
  probe_kind   text,
  latency_ms   integer,
  payload      jsonb,
  created_at   timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_au2_events_fc_created
  ON auto_update_v2_events (friend_code, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_au2_events_created
  ON auto_update_v2_events (created_at);
