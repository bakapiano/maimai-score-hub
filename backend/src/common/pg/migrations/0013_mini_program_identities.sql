CREATE TABLE IF NOT EXISTS mini_program_identities (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider   TEXT NOT NULL,
  openid     TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT mini_program_identities_provider_check CHECK (provider IN ('wechat', 'qq'))
);

CREATE UNIQUE INDEX IF NOT EXISTS mini_program_identities_provider_openid_key
  ON mini_program_identities (provider, openid);

CREATE UNIQUE INDEX IF NOT EXISTS mini_program_identities_user_provider_key
  ON mini_program_identities (user_id, provider);
