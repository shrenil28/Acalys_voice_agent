-- T1 telephony foundation: phone numbers authenticate through tenant-owned carrier accounts.
--
-- A registration now has exactly one credential source: either the legacy private envelope
-- it was imported with, or a reference to a telephony provider account. Existing envelopes are
-- NOT rewritten here -- the carrier secret is application-encrypted, so adoption decrypts,
-- matches or creates an account and swaps the source in one application transaction per
-- number (`npm run telephony:accounts:migrate`). Readers accept both sources until an operator
-- has verified no active legacy envelope remains.

ALTER TABLE phone_numbers
  ADD COLUMN telephony_provider_account_id text;

-- Composite so tenancy AND carrier agreement are structural: a number cannot reference another
-- organization's account, nor a Twilio number a different provider's account.
ALTER TABLE phone_numbers
  ADD CONSTRAINT phone_numbers_telephony_provider_account_fk
    FOREIGN KEY (org_id, telephony_provider_account_id, provider)
    REFERENCES telephony_provider_accounts (org_id, id, provider_key)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  -- Two sources would let a rotated account and a stale private copy disagree about which
  -- carrier token authenticates the number.
  ADD CONSTRAINT phone_numbers_single_credential_source_chk CHECK (
    telephony_provider_account_id IS NULL
    OR (provider_secret_ciphertext IS NULL AND registration_status = 'requires_setup')
  );

CREATE INDEX phone_numbers_telephony_provider_account_idx
  ON phone_numbers (telephony_provider_account_id)
  WHERE telephony_provider_account_id IS NOT NULL;

-- Same rule as 0102, with the account reference accepted as the credential that must survive
-- until teardown completes.
ALTER TABLE phone_numbers DROP CONSTRAINT phone_numbers_registration_check;
ALTER TABLE phone_numbers
  ADD CONSTRAINT phone_numbers_registration_check CHECK (
    registration_status = 'legacy' OR (
      provider IN ('twilio', 'vonage', 'telnyx')
      AND number IS NOT NULL
      AND number ~ '^\+[1-9][0-9]{6,14}$'
      AND sip_uri IS NULL
      AND char_length(name) <= 120
      AND (NOT sms_enabled OR provider = 'twilio')
      AND (
        provider_secret_ciphertext IS NOT NULL
        OR telephony_provider_account_id IS NOT NULL
        OR deprovisioned_at IS NOT NULL
      )
    )
  );

-- The link is written once: at registration, or by adoption of an active legacy registration.
-- It is never cleared or moved afterwards. Teardown needs the account that configured the
-- carrier, and moving a number between carrier accounts is a provider operation this schema
-- does not yet model.
CREATE OR REPLACE FUNCTION guard_phone_number_provider_account_link() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.telephony_provider_account_id IS NOT DISTINCT FROM OLD.telephony_provider_account_id THEN
    RETURN NEW;
  END IF;
  IF OLD.telephony_provider_account_id IS NOT NULL THEN
    RAISE EXCEPTION 'phone number carrier account link is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.deleted_at IS NOT NULL OR NEW.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'a deleted phone number cannot adopt a carrier account' USING ERRCODE = '23514';
  END IF;
  IF OLD.provider_secret_ciphertext IS NULL THEN
    RAISE EXCEPTION 'only a registration holding legacy carrier credentials can adopt an account' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER phone_numbers_provider_account_link_trigger
BEFORE UPDATE ON phone_numbers
FOR EACH ROW EXECUTE FUNCTION guard_phone_number_provider_account_link();

-- An account is the only authority able to tear down a number it configured, so it cannot be
-- deleted (and its envelope erased) while any referencing number is live or awaiting teardown.
CREATE OR REPLACE FUNCTION guard_telephony_provider_account_in_use() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM phone_numbers
     WHERE telephony_provider_account_id = OLD.id
       AND deprovisioned_at IS NULL
  ) THEN
    RAISE EXCEPTION 'telephony provider account is still referenced by a phone number' USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER telephony_provider_accounts_in_use_trigger
BEFORE UPDATE ON telephony_provider_accounts
FOR EACH ROW EXECUTE FUNCTION guard_telephony_provider_account_in_use();

COMMENT ON COLUMN phone_numbers.telephony_provider_account_id IS
  'Carrier account whose credentials authenticate this registration. Mutually exclusive with the legacy provider_secret envelope; set once and retained after deletion as teardown provenance.';
