-- Deleting a phone-number registration is a provider operation, not merely a local soft
-- delete. Keep the encrypted carrier credential until the carrier route and any exclusively
-- owned LiveKit SIP resources have been observed absent.

ALTER TABLE phone_numbers
  ADD COLUMN telephony_sip_binding_id text
    REFERENCES livekit_sip_bindings(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  ADD COLUMN carrier_owned_voice_url text,
  ADD COLUMN carrier_owned_status_callback text,
  ADD COLUMN deletion_requested_at timestamptz,
  ADD COLUMN deprovisioned_at timestamptz;

ALTER TABLE livekit_sip_bindings DROP CONSTRAINT livekit_sip_bindings_status_chk;
ALTER TABLE livekit_sip_bindings
  ADD CONSTRAINT livekit_sip_bindings_status_chk CHECK (
    status IN ('pending', 'provisioning', 'ready', 'degraded', 'delete_pending', 'deleted', 'failed')
  );

COMMENT ON COLUMN phone_numbers.telephony_sip_binding_id IS
  'The LiveKit SIP binding last provisioned for this number. Retained after deletion so durable teardown acts on the frozen provider identity rather than the organization current project.';
COMMENT ON COLUMN phone_numbers.carrier_owned_voice_url IS
  'Exact carrier voice URL last observed after Acalys provisioning. Preserves teardown ownership evidence across public base URL changes.';
COMMENT ON COLUMN phone_numbers.carrier_owned_status_callback IS
  'Exact carrier status callback last observed after Acalys provisioning. Paired with carrier_owned_voice_url.';
COMMENT ON COLUMN phone_numbers.deletion_requested_at IS
  'Durable intent to stop admitting calls and remove provider configuration. Carrier credentials remain encrypted until deprovisioned_at is written.';
COMMENT ON COLUMN phone_numbers.deprovisioned_at IS
  'Provider teardown completion evidence. For newly deleted registrations this is written in the same transaction that erases carrier credentials.';

CREATE INDEX phone_numbers_telephony_sip_binding_idx
  ON phone_numbers (telephony_sip_binding_id)
  WHERE telephony_sip_binding_id IS NOT NULL;
CREATE INDEX phone_numbers_deprovision_pending_idx
  ON phone_numbers (deletion_requested_at, id)
  WHERE deletion_requested_at IS NOT NULL AND deprovisioned_at IS NULL;

-- Older releases erased the secret at soft-delete time, so there is no authority left with
-- which to inspect or repair the carrier. Mark those historical rows explicitly; this is a
-- migration fact, not a claim that the old implementation performed remote teardown.
UPDATE phone_numbers
   SET deletion_requested_at = deleted_at,
       deprovisioned_at = deleted_at
 WHERE deleted_at IS NOT NULL
   AND registration_status = 'requires_setup'
   AND provider_secret_ciphertext IS NULL;

ALTER TABLE phone_numbers
  ADD CONSTRAINT phone_numbers_carrier_owned_routes_complete_chk CHECK (
    (carrier_owned_voice_url IS NULL AND carrier_owned_status_callback IS NULL)
    OR
    (carrier_owned_voice_url IS NOT NULL AND carrier_owned_status_callback IS NOT NULL)
  ),
  ADD CONSTRAINT phone_numbers_deprovision_timestamps_chk CHECK (
    (deletion_requested_at IS NULL OR deleted_at IS NOT NULL)
    AND (
      deprovisioned_at IS NULL
      OR (
        deletion_requested_at IS NOT NULL
        AND deleted_at IS NOT NULL
        AND deprovisioned_at >= deletion_requested_at
      )
    )
  );

-- Once a registered number has a deletion intent, its secret may disappear only alongside
-- teardown completion evidence. This closes the original unsafe application path at the
-- database boundary as well: a future writer cannot regress to erase-first deletion.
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
      AND (provider_secret_ciphertext IS NOT NULL OR deprovisioned_at IS NOT NULL)
    )
  );

CREATE OR REPLACE FUNCTION guard_phone_number_registration() RETURNS trigger LANGUAGE plpgsql AS $$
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
    IF OLD.deletion_requested_at IS NOT NULL
       AND NEW.deletion_requested_at IS DISTINCT FROM OLD.deletion_requested_at THEN
      RAISE EXCEPTION 'Phone number deletion intent is immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD.deprovisioned_at IS NOT NULL
       AND NEW.deprovisioned_at IS DISTINCT FROM OLD.deprovisioned_at THEN
      RAISE EXCEPTION 'Phone number deprovision evidence is immutable' USING ERRCODE = '23514';
    END IF;
    IF (NEW.name, NEW.sms_enabled, NEW.deleted_at,
        NEW.inbound_assistant_id, NEW.inbound_squad_id, NEW.fallback_destination,
        NEW.server, NEW.server_credential_id)
       IS DISTINCT FROM
       (OLD.name, OLD.sms_enabled, OLD.deleted_at,
        OLD.inbound_assistant_id, OLD.inbound_squad_id, OLD.fallback_destination,
        OLD.server, OLD.server_credential_id)
       AND NEW.revision <> OLD.revision + 1 THEN
      RAISE EXCEPTION 'Phone number update must advance revision' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
