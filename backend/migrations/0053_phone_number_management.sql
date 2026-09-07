-- Registration is deliberately distinct from provider activation. Existing rows retain
-- their historical meaning; new registrations cannot be admitted as working call routes.
ALTER TABLE phone_numbers
  ADD COLUMN revision integer NOT NULL DEFAULT 1,
  ADD COLUMN sms_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN registration_status text NOT NULL DEFAULT 'legacy',
  ADD COLUMN provider_secret_ciphertext text,
  ADD COLUMN provider_secret_iv text,
  ADD COLUMN provider_secret_tag text,
  ADD COLUMN provider_secret_key_version integer,
  ADD CONSTRAINT phone_numbers_revision_check CHECK (revision > 0),
  ADD CONSTRAINT phone_numbers_registration_status_check CHECK (registration_status IN ('legacy', 'requires_setup')),
  ADD CONSTRAINT phone_numbers_secret_complete_check CHECK (
    (provider_secret_ciphertext IS NULL AND provider_secret_iv IS NULL AND provider_secret_tag IS NULL AND provider_secret_key_version IS NULL)
    OR
    (provider_secret_ciphertext IS NOT NULL AND provider_secret_iv IS NOT NULL AND provider_secret_tag IS NOT NULL AND provider_secret_key_version IS NOT NULL AND provider_secret_key_version > 0)
  ),
  ADD CONSTRAINT phone_numbers_registration_check CHECK (registration_status = 'legacy' OR (
    provider IN ('twilio', 'vonage', 'telnyx') AND number IS NOT NULL AND number ~ '^\+[1-9][0-9]{6,14}$'
    AND sip_uri IS NULL AND char_length(name) <= 120 AND (NOT sms_enabled OR provider = 'twilio')
    AND (deleted_at IS NOT NULL OR provider_secret_ciphertext IS NOT NULL)
  ));

CREATE UNIQUE INDEX phone_numbers_registered_number_uidx ON phone_numbers (org_id, number)
  WHERE deleted_at IS NULL AND registration_status = 'requires_setup';
CREATE INDEX phone_numbers_active_org_id_idx ON phone_numbers (org_id, id DESC) WHERE deleted_at IS NULL;

CREATE FUNCTION guard_phone_number_registration() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Phone number identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.revision < OLD.revision OR NEW.revision > OLD.revision + 1 THEN
    RAISE EXCEPTION 'Phone revision cannot regress or skip' USING ERRCODE = '23514';
  END IF;
  IF OLD.registration_status = 'requires_setup' THEN
    IF NEW.provider IS DISTINCT FROM OLD.provider OR NEW.number IS DISTINCT FROM OLD.number
       OR NEW.sip_uri IS DISTINCT FROM OLD.sip_uri OR NEW.registration_status IS DISTINCT FROM OLD.registration_status THEN
      RAISE EXCEPTION 'Registered phone endpoint is immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
      RAISE EXCEPTION 'Deleted phone registration cannot be restored' USING ERRCODE = '23514';
    END IF;
    IF (NEW.name, NEW.sms_enabled, NEW.deleted_at) IS DISTINCT FROM (OLD.name, OLD.sms_enabled, OLD.deleted_at)
       AND NEW.revision <> OLD.revision + 1 THEN
      RAISE EXCEPTION 'Phone number update must advance revision' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER phone_number_registration_guard BEFORE UPDATE ON phone_numbers
  FOR EACH ROW EXECUTE FUNCTION guard_phone_number_registration();
