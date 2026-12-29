CREATE TABLE IF NOT EXISTS qq_bot_identities (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_app_id     TEXT NOT NULL,
  id_type        TEXT NOT NULL DEFAULT 'openid',
  external_id    TEXT NOT NULL,
  notify_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT qq_bot_identities_id_type_check CHECK (id_type IN ('openid', 'guild_user'))
);

CREATE UNIQUE INDEX IF NOT EXISTS qq_bot_identities_app_ext_key
  ON qq_bot_identities (bot_app_id, id_type, external_id);

CREATE UNIQUE INDEX IF NOT EXISTS qq_bot_identities_user_app_type_key
  ON qq_bot_identities (user_id, bot_app_id, id_type);
