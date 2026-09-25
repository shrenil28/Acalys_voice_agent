-- T1 telephony foundation: typed provider registry.
--
-- Every stored carrier credential document records the provider schema version it was written
-- under, so a future credential shape (for example Twilio API key + secret) is added beside the
-- old one and stored documents keep being read by the schema that wrote them. All existing
-- documents were written by the only schema that has existed: version 1.

ALTER TABLE telephony_provider_accounts
  ADD COLUMN credential_schema_version integer NOT NULL DEFAULT 1,
  ADD CONSTRAINT telephony_provider_accounts_credential_schema_version_chk
    CHECK (credential_schema_version >= 1);

-- The version describes the plaintext, so it may change only when the plaintext is replaced:
-- a carrier-secret rotation. Master-key re-encryption and deletion carry it unchanged.
CREATE OR REPLACE FUNCTION guard_telephony_provider_account_schema_version() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.credential_schema_version < OLD.credential_schema_version THEN
    RAISE EXCEPTION 'telephony credential schema version cannot regress'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.credential_schema_version IS DISTINCT FROM OLD.credential_schema_version
     AND NEW.secret_version IS NOT DISTINCT FROM OLD.secret_version THEN
    RAISE EXCEPTION 'telephony credential schema version changes only with a credential rotation'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER telephony_provider_accounts_schema_version_trigger
BEFORE UPDATE ON telephony_provider_accounts
FOR EACH ROW EXECUTE FUNCTION guard_telephony_provider_account_schema_version();

COMMENT ON COLUMN telephony_provider_accounts.credential_schema_version IS
  'Provider credential schema version the encrypted document was written under. Read with that version''s reader; monotonic and changes only on rotation.';
