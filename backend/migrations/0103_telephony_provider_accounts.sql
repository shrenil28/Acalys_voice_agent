-- T1 telephony foundation: tenant-owned, versioned carrier accounts.
--
-- Phone-number registrations currently carry a private copy of carrier credentials. This
-- table introduces the account aggregate those registrations will reference after the next
-- migration checkpoint. Nothing is copied or rebound here: storage and lifecycle guarantees
-- land first so migration can be independently reversible and measurable.

CREATE TABLE telephony_provider_accounts (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  deleted_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  provider_key text NOT NULL,
  -- Makes the foreign key below unambiguous even though one provider can occupy several
  -- catalogue kinds. This column is structural and is never part of the public API.
  catalog_kind text NOT NULL DEFAULT 'phone',
  name text NOT NULL,
  normalized_name text NOT NULL,
  secret_ciphertext text,
  secret_iv text,
  secret_tag text,
  encryption_key_version integer,
  -- Identifies which carrier credential set was current. Superseded plaintext/ciphertext is
  -- never retained; rotation advances this identity by exactly one.
  secret_version integer NOT NULL DEFAULT 1,
  secret_rotated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT telephony_provider_accounts_catalog_kind_chk CHECK (catalog_kind = 'phone'),
  CONSTRAINT telephony_provider_accounts_name_chk CHECK (
    char_length(btrim(name)) BETWEEN 1 AND 120
    AND char_length(normalized_name) BETWEEN 1 AND 120
  ),
  CONSTRAINT telephony_provider_accounts_provider_key_chk CHECK (
    char_length(btrim(provider_key)) BETWEEN 1 AND 80
  ),
  CONSTRAINT telephony_provider_accounts_secret_version_chk CHECK (secret_version >= 1),
  -- An active account always has one complete envelope. Deletion destroys the envelope in the
  -- same transaction as the tombstone, so a soft-deleted account retains identity, not access.
  CONSTRAINT telephony_provider_accounts_secret_lifecycle_chk CHECK (
    (
      deleted_at IS NULL
      AND secret_ciphertext IS NOT NULL
      AND secret_iv IS NOT NULL
      AND secret_tag IS NOT NULL
      AND encryption_key_version IS NOT NULL
      AND encryption_key_version > 0
    )
    OR
    (
      deleted_at IS NOT NULL
      AND secret_ciphertext IS NULL
      AND secret_iv IS NULL
      AND secret_tag IS NULL
      AND encryption_key_version IS NULL
    )
  ),
  CONSTRAINT telephony_provider_accounts_catalog_fk
    FOREIGN KEY (catalog_kind, provider_key)
    REFERENCES provider_catalog_entries(kind, provider_key)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  -- Future phone-number bindings can prove account tenancy and provider agreement with a
  -- composite foreign key rather than trusting application-side lookups.
  CONSTRAINT telephony_provider_accounts_org_id_id_provider_uidx
    UNIQUE (org_id, id, provider_key)
);

CREATE UNIQUE INDEX telephony_provider_accounts_org_provider_name_uidx
  ON telephony_provider_accounts (org_id, provider_key, normalized_name)
  WHERE deleted_at IS NULL;

CREATE INDEX telephony_provider_accounts_org_created_idx
  ON telephony_provider_accounts (org_id, created_at DESC, id DESC)
  WHERE deleted_at IS NULL;

CREATE OR REPLACE FUNCTION acalys_guard_telephony_provider_account() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.provider_key IS DISTINCT FROM OLD.provider_key
     OR NEW.catalog_kind IS DISTINCT FROM OLD.catalog_kind THEN
    RAISE EXCEPTION 'telephony provider account identity is immutable' USING ERRCODE = '23514';
  END IF;

  IF OLD.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'deleted telephony provider account is immutable' USING ERRCODE = '23514';
  END IF;

  -- The one legal active -> deleted transition erases secret material without pretending a
  -- carrier credential rotation occurred.
  IF NEW.deleted_at IS NOT NULL THEN
    IF NEW.secret_version IS DISTINCT FROM OLD.secret_version
       OR NEW.secret_rotated_at IS DISTINCT FROM OLD.secret_rotated_at THEN
      RAISE EXCEPTION 'deleting telephony provider account cannot rotate its secret' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.secret_version < OLD.secret_version THEN
    RAISE EXCEPTION 'telephony provider account secret_version cannot regress' USING ERRCODE = '23514';
  END IF;
  IF NEW.secret_version > OLD.secret_version + 1 THEN
    RAISE EXCEPTION 'telephony provider account secret_version cannot skip' USING ERRCODE = '23514';
  END IF;

  IF NEW.secret_version = OLD.secret_version + 1 THEN
    IF NEW.secret_ciphertext IS NOT DISTINCT FROM OLD.secret_ciphertext THEN
      RAISE EXCEPTION 'telephony provider account secret_version advanced without replacing the secret' USING ERRCODE = '23514';
    END IF;
    IF NEW.secret_rotated_at IS NOT DISTINCT FROM OLD.secret_rotated_at THEN
      RAISE EXCEPTION 'telephony provider account rotation must stamp secret_rotated_at' USING ERRCODE = '23514';
    END IF;
  ELSE
    -- Ciphertext can change without a carrier-secret rotation only when the encryption keyring
    -- re-encrypts the same plaintext. That operation changes key version and leaves the carrier
    -- rotation timestamp untouched.
    IF (
         NEW.secret_ciphertext IS DISTINCT FROM OLD.secret_ciphertext
         OR NEW.secret_iv IS DISTINCT FROM OLD.secret_iv
         OR NEW.secret_tag IS DISTINCT FROM OLD.secret_tag
         OR NEW.encryption_key_version IS DISTINCT FROM OLD.encryption_key_version
       )
       AND NOT (
         NEW.encryption_key_version IS DISTINCT FROM OLD.encryption_key_version
         AND NEW.secret_ciphertext IS DISTINCT FROM OLD.secret_ciphertext
         AND NEW.secret_iv IS DISTINCT FROM OLD.secret_iv
         AND NEW.secret_tag IS DISTINCT FROM OLD.secret_tag
         AND NEW.secret_rotated_at IS NOT DISTINCT FROM OLD.secret_rotated_at
       ) THEN
      RAISE EXCEPTION 'telephony provider account secret replaced without advancing secret_version' USING ERRCODE = '23514';
    END IF;
    IF NEW.secret_rotated_at IS DISTINCT FROM OLD.secret_rotated_at THEN
      RAISE EXCEPTION 'telephony provider account secret_rotated_at changed without rotation' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER telephony_provider_accounts_guard_trigger
BEFORE UPDATE ON telephony_provider_accounts
FOR EACH ROW EXECUTE FUNCTION acalys_guard_telephony_provider_account();

COMMENT ON TABLE telephony_provider_accounts IS
  'Tenant-owned carrier accounts. Secret material is encrypted as one provider-specific JSON document and versioned without retaining superseded credentials.';
COMMENT ON COLUMN telephony_provider_accounts.secret_version IS
  'Monotonic carrier credential identity. Advanced exactly once per credential replacement; independent from encryption_key_version.';
