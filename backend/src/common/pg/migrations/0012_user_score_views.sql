CREATE TABLE IF NOT EXISTS user_score_views (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  query_text  TEXT,
  filter_json JSONB NOT NULL,
  pinned      BOOLEAN NOT NULL DEFAULT FALSE,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS user_score_views_user_order_idx
  ON user_score_views (user_id, pinned DESC, sort_order ASC, updated_at DESC);
