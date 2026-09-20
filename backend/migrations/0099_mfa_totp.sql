-- ---------------------------------------------------------------------------
-- Production readiness R3, slice 5: multi-factor authentication (TOTP)
-- ---------------------------------------------------------------------------
--
-- Owner decision: optional per person, and an organization may require it.
--
-- The shared secret is the factor. It is stored encrypted (AES-256-GCM, the same keyring as provider
-- credentials) and bound by additional authenticated data to the user it belongs to, so a secret lifted from
-- one row cannot be replayed as another person's. The database alone therefore does not let anyone mint
-- codes -- which is the whole reason a second factor is worth having.
CREATE TABLE user_mfa_factors (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type text NOT NULL DEFAULT 'totp',
  secret_ciphertext text NOT NULL,
  secret_iv text NOT NULL,
  secret_tag text NOT NULL,
  secret_key_version integer NOT NULL,
  -- Enrolment is not finished until a code proves the app holds the same secret.
  verified_at timestamptz,
  -- The last accepted time step. A code from that step or earlier is refused, so a code seen over a
  -- shoulder is useless seconds later.
  last_used_step bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT user_mfa_factors_type_chk CHECK (type = 'totp')
);

-- One factor per person: enrolling again replaces it rather than leaving two secrets able to sign in.
CREATE UNIQUE INDEX user_mfa_factors_user_uidx ON user_mfa_factors(user_id);

-- Recovery codes for a lost phone. Only digests are stored, like every other credential here, and each is
-- spendable once.
CREATE TABLE user_mfa_backup_codes (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash text NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX user_mfa_backup_codes_hash_uidx ON user_mfa_backup_codes(code_hash);
CREATE INDEX user_mfa_backup_codes_unused_idx ON user_mfa_backup_codes(user_id) WHERE used_at IS NULL;

-- The half-finished login. A password alone must not produce a session when a second factor exists, so it
-- produces this instead: short lived, single use, and counted, so guessing a six-digit code is bounded.
CREATE TABLE mfa_challenges (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mfa_challenges_expiry_chk CHECK (expires_at > created_at)
);

CREATE UNIQUE INDEX mfa_challenges_hash_uidx ON mfa_challenges(token_hash);
CREATE INDEX mfa_challenges_user_idx ON mfa_challenges(user_id, created_at DESC);

-- An organization may require a second factor of everyone who acts in it. Default false: turning it on is a
-- decision an owner makes, never something that happens to an existing organization by upgrade.
ALTER TABLE organizations ADD COLUMN require_mfa boolean NOT NULL DEFAULT false;
