-- T1 telephony foundation: freeze the carrier and media identity of every new phone Call.
--
-- Existing Calls predate this contract and remain explicitly unversioned. New immediate and
-- inbound Calls write snapshot version 1 at creation. A scheduled outbound Call writes it once,
-- in the same UPDATE that moves the Call from `scheduled` to executable `queued`, so a carrier
-- secret rotated while the Call was waiting is never named as though it were still usable.

ALTER TABLE calls
  ADD COLUMN telephony_snapshot_version integer,
  ADD COLUMN telephony_provider text,
  ADD COLUMN telephony_credential_source text,
  ADD COLUMN telephony_provider_account_id text,
  ADD COLUMN telephony_provider_secret_version integer,
  ADD COLUMN caller_number text,
  ADD COLUMN telephony_sip_binding_id text,
  ADD CONSTRAINT calls_telephony_provider_account_fk
    FOREIGN KEY (org_id, telephony_provider_account_id, telephony_provider)
    REFERENCES telephony_provider_accounts (org_id, id, provider_key)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  ADD CONSTRAINT calls_telephony_sip_binding_fk
    FOREIGN KEY (telephony_sip_binding_id)
    REFERENCES livekit_sip_bindings (id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  ADD CONSTRAINT calls_telephony_snapshot_shape_chk CHECK (
    (
      telephony_snapshot_version IS NULL
      AND telephony_provider IS NULL
      AND telephony_credential_source IS NULL
      AND telephony_provider_account_id IS NULL
      AND telephony_provider_secret_version IS NULL
      AND caller_number IS NULL
      AND telephony_sip_binding_id IS NULL
    )
    OR
    (
      telephony_snapshot_version = 1
      AND type IN ('outboundPhoneCall', 'inboundPhoneCall')
      AND char_length(btrim(telephony_provider)) BETWEEN 1 AND 80
      AND telephony_credential_source IN ('provider_account', 'legacy_phone_number')
      AND (
        (
          telephony_credential_source = 'provider_account'
          AND telephony_provider_account_id IS NOT NULL
          AND telephony_provider_secret_version >= 1
        )
        OR
        (
          telephony_credential_source = 'legacy_phone_number'
          AND telephony_provider_account_id IS NULL
          AND telephony_provider_secret_version IS NULL
        )
      )
      AND (caller_number IS NULL OR (
        char_length(caller_number) BETWEEN 1 AND 80
        AND caller_number !~ E'[\\r\\n]'
      ))
      AND (type <> 'inboundPhoneCall' OR telephony_sip_binding_id IS NOT NULL)
      AND (type <> 'inboundPhoneCall' OR caller_number IS NOT DISTINCT FROM NULLIF(customer->>'number', ''))
    )
  );

CREATE INDEX calls_telephony_provider_account_idx
  ON calls (telephony_provider_account_id)
  WHERE telephony_provider_account_id IS NOT NULL;
CREATE INDEX calls_telephony_sip_binding_idx
  ON calls (telephony_sip_binding_id)
  WHERE telephony_sip_binding_id IS NOT NULL;

CREATE OR REPLACE FUNCTION enforce_call_telephony_snapshot() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  number_provider text;
  number_value text;
  number_account_id text;
  number_has_legacy_secret boolean;
  number_registration_status text;
  account_secret_version integer;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.telephony_snapshot_version IS NOT NULL AND (
      NEW.telephony_snapshot_version IS DISTINCT FROM OLD.telephony_snapshot_version
      OR NEW.telephony_provider IS DISTINCT FROM OLD.telephony_provider
      OR NEW.telephony_credential_source IS DISTINCT FROM OLD.telephony_credential_source
      OR NEW.telephony_provider_account_id IS DISTINCT FROM OLD.telephony_provider_account_id
      OR NEW.telephony_provider_secret_version IS DISTINCT FROM OLD.telephony_provider_secret_version
      OR NEW.caller_number IS DISTINCT FROM OLD.caller_number
      OR NEW.telephony_sip_binding_id IS DISTINCT FROM OLD.telephony_sip_binding_id
    ) THEN
      RAISE EXCEPTION 'call telephony snapshot is immutable once frozen' USING ERRCODE = '23514';
    END IF;

    -- The version/account check below is admission-time evidence. Re-checking it on every
    -- later status update would make rotating an account strand all Calls that correctly froze
    -- the previous version.
    IF OLD.telephony_snapshot_version IS NOT NULL THEN
      RETURN NEW;
    END IF;

    IF OLD.telephony_snapshot_version IS NULL AND NEW.telephony_snapshot_version IS NOT NULL
       AND NOT (
         OLD.type = 'outboundPhoneCall'
         AND OLD.status = 'scheduled'
         AND NEW.status = 'queued'
       ) THEN
      RAISE EXCEPTION 'call telephony snapshot may only be selected at phone Call admission'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.telephony_snapshot_version IS NULL THEN
    -- Only pre-0107 rows and outbound Calls still waiting in `scheduled` may be unversioned.
    IF TG_OP = 'INSERT' AND NEW.type IN ('outboundPhoneCall', 'inboundPhoneCall')
       AND NEW.status <> 'scheduled' THEN
      RAISE EXCEPTION 'new executable phone Call requires a telephony snapshot'
        USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.type = 'outboundPhoneCall'
       AND OLD.status = 'scheduled'
       AND NEW.status IN ('queued', 'ringing', 'in-progress', 'forwarding') THEN
      RAISE EXCEPTION 'scheduled phone Call requires a telephony snapshot before execution'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  SELECT provider, number, telephony_provider_account_id,
         provider_secret_ciphertext IS NOT NULL, registration_status
    INTO number_provider, number_value, number_account_id, number_has_legacy_secret,
         number_registration_status
  FROM phone_numbers
  WHERE id = NEW.phone_number_id AND org_id = NEW.org_id AND deleted_at IS NULL
  FOR SHARE;

  IF number_provider IS NULL OR number_provider IS DISTINCT FROM NEW.telephony_provider THEN
    RAISE EXCEPTION 'call telephony provider must match its active phone number'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.type = 'outboundPhoneCall'
     AND NEW.caller_number IS DISTINCT FROM number_value THEN
    RAISE EXCEPTION 'outbound Call caller number must match its frozen phone number'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.telephony_credential_source = 'provider_account' THEN
    IF number_account_id IS DISTINCT FROM NEW.telephony_provider_account_id THEN
      RAISE EXCEPTION 'call carrier account must match its phone number'
        USING ERRCODE = '23514';
    END IF;
    SELECT secret_version INTO account_secret_version
    FROM telephony_provider_accounts
    WHERE id = NEW.telephony_provider_account_id
      AND org_id = NEW.org_id
      AND provider_key = NEW.telephony_provider
      AND deleted_at IS NULL
    FOR SHARE;
    IF account_secret_version IS NULL
       OR account_secret_version IS DISTINCT FROM NEW.telephony_provider_secret_version THEN
      RAISE EXCEPTION 'call carrier secret version must equal the active account version at admission'
        USING ERRCODE = '23514';
    END IF;
  ELSIF number_account_id IS NOT NULL
     OR (NOT number_has_legacy_secret AND number_registration_status <> 'legacy') THEN
    RAISE EXCEPTION 'legacy Call credential source must match a legacy phone-number envelope'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER calls_telephony_snapshot_trigger
BEFORE INSERT OR UPDATE ON calls
FOR EACH ROW EXECUTE FUNCTION enforce_call_telephony_snapshot();

COMMENT ON COLUMN calls.telephony_snapshot_version IS
  'Version of the immutable phone-Call carrier/media snapshot. NULL only for pre-0107 history and scheduled outbound Calls not yet admitted.';
COMMENT ON COLUMN calls.telephony_provider_secret_version IS
  'Carrier-secret version proven current at admission; provenance only, never secret material.';
COMMENT ON COLUMN calls.caller_number IS
  'Caller identity frozen at admission: carrier-signed From for inbound, registered source number for outbound. NULL means withheld or non-numeric.';
COMMENT ON COLUMN calls.telephony_sip_binding_id IS
  'LiveKit SIP project/binding selected for this Call. Required for inbound Calls and immutable once frozen.';
