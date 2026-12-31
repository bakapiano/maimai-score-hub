CREATE TABLE IF NOT EXISTS bot_friendships (
  bot_friend_code    TEXT NOT NULL,
  user_friend_code   TEXT NOT NULL,
  kind               TEXT NOT NULL DEFAULT 'cabinet_temp',
  state              TEXT NOT NULL DEFAULT 'absent',
  cooldown_until     TIMESTAMPTZ,
  last_used_at       TIMESTAMPTZ,
  last_confirmed_at  TIMESTAMPTZ,
  evicting_since     TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (bot_friend_code, user_friend_code),
  CONSTRAINT bot_friendships_kind_check
    CHECK (kind IN ('cabinet_temp', 'manual')),
  CONSTRAINT bot_friendships_state_check
    CHECK (state IN ('absent', 'adding', 'active', 'evicting'))
);

CREATE INDEX IF NOT EXISTS bot_friendships_bot_state_cooldown_idx
  ON bot_friendships (bot_friend_code, state, cooldown_until);

CREATE INDEX IF NOT EXISTS bot_friendships_user_state_idx
  ON bot_friendships (user_friend_code, state);

CREATE TABLE IF NOT EXISTS bot_friendship_leases (
  job_id             TEXT PRIMARY KEY,
  bot_friend_code    TEXT NOT NULL,
  user_friend_code   TEXT NOT NULL,
  leased_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at         TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS bot_friendship_leases_pair_expires_idx
  ON bot_friendship_leases (bot_friend_code, user_friend_code, expires_at);

CREATE INDEX IF NOT EXISTS bot_friendship_leases_expires_idx
  ON bot_friendship_leases (expires_at);
