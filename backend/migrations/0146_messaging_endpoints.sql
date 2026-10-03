-- SMS foundation phase 1: messaging endpoints, and a schema that no longer forbids other providers.
--
-- Additive only. Nothing is dropped or renamed; `phone_numbers.sms_enabled` stays the switch a
-- customer flips, and a trigger projects it into `messaging_endpoints` so every write site --
-- registration, update, deletion, release -- keeps the two in step without being touched.

-- --------------------------------------------------------------------------------------------
-- messaging_endpoints: a sending identity, which a voice phone number may or may not be
-- --------------------------------------------------------------------------------------------
--
-- E.164 numbers, short codes and alphanumeric sender ids (India DLT headers) are all identities a
-- text can come from; only the first is a phone number. `phone_number_id` is therefore optional:
-- set for an endpoint that IS one of the organization's numbers, absent for a sender that is not.
-- `country` is optional because a phone-linked endpoint's country follows from its number; a
-- non-E.164 sender must say it.
CREATE TABLE messaging_endpoints (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('e164', 'alphanumeric', 'short_code')),
  address text NOT NULL,
  country text CHECK (country IS NULL OR country ~ '^[A-Z]{2}$'),
  provider text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9-]{1,31}$'),
  telephony_provider_account_id text,
  provider_resource_id text CHECK (provider_resource_id IS NULL OR char_length(provider_resource_id) BETWEEN 1 AND 256),
  phone_number_id text,
  sender_class text NOT NULL CHECK (sender_class IN (
    'long_code', '10dlc', 'toll_free', 'short_code', 'alphanumeric', 'dlt_header', 'unknown'
  )),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT messaging_endpoints_address_shape_chk CHECK (
    (kind = 'e164' AND address ~ '^\+[1-9][0-9]{6,14}$')
    OR (kind = 'short_code' AND address ~ '^[0-9]{3,8}$')
    OR (kind = 'alphanumeric' AND address ~ '^[A-Za-z0-9 ]{1,11}$' AND address ~ '[A-Za-z]')
  ),
  -- Only a number can be a voice phone number; an alphanumeric or short-code sender never is.
  CONSTRAINT messaging_endpoints_phone_link_chk CHECK (phone_number_id IS NULL OR kind = 'e164'),
  -- A sender that is not a number cannot have its country derived; it must declare one.
  CONSTRAINT messaging_endpoints_country_chk CHECK (kind = 'e164' OR country IS NOT NULL),
  CONSTRAINT messaging_endpoints_phone_number_fk FOREIGN KEY (org_id, phone_number_id)
    REFERENCES phone_numbers (org_id, id) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT messaging_endpoints_provider_account_fk FOREIGN KEY (org_id, telephony_provider_account_id, provider)
    -- NO ACTION, not RESTRICT: checked at the end of the statement, so deleting an organization
    -- (which cascades to both accounts and endpoints) is not blocked by the order of the cascades.
    REFERENCES telephony_provider_accounts (org_id, id, provider_key) ON UPDATE RESTRICT ON DELETE NO ACTION
);

CREATE UNIQUE INDEX messaging_endpoints_phone_number_idx ON messaging_endpoints (phone_number_id)
  WHERE phone_number_id IS NOT NULL;
-- One live identity per address per provider in an organization.
CREATE UNIQUE INDEX messaging_endpoints_active_address_idx ON messaging_endpoints (org_id, provider, kind, address)
  WHERE active;
CREATE UNIQUE INDEX messaging_endpoints_org_id_idx ON messaging_endpoints (org_id, id);

COMMENT ON TABLE messaging_endpoints IS
  'A sending identity for SMS (E.164 number, short code or alphanumeric sender). Phone-linked rows are projected from phone_numbers.sms_enabled by trigger.';

-- --------------------------------------------------------------------------------------------
-- The projection from phone_numbers
-- --------------------------------------------------------------------------------------------
--
-- SMS on (and the number live) means an active endpoint; off, deleted or released means
-- inactive. The endpoint row is kept, never deleted, so messages that name it keep their sender.
-- NANP toll-free area codes are a sender class of their own; every other number is a long code
-- until something establishes more (10DLC registration is a later phase).
CREATE FUNCTION project_phone_number_messaging_endpoint() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.number IS NULL OR NEW.number !~ '^\+[1-9][0-9]{6,14}$' THEN
    RETURN NULL;
  END IF;
  IF NEW.sms_enabled AND NEW.deleted_at IS NULL THEN
    INSERT INTO messaging_endpoints (id, org_id, kind, address, provider, telephony_provider_account_id,
                                     phone_number_id, sender_class, active)
    VALUES ('msep_' || replace(gen_random_uuid()::text, '-', ''), NEW.org_id, 'e164', NEW.number, NEW.provider,
            NEW.telephony_provider_account_id, NEW.id,
            CASE WHEN NEW.number ~ '^\+18(00|33|44|55|66|77|88)[0-9]{7}$' THEN 'toll_free' ELSE 'long_code' END,
            true)
    ON CONFLICT (phone_number_id) WHERE phone_number_id IS NOT NULL DO UPDATE SET
      active = true,
      address = EXCLUDED.address,
      provider = EXCLUDED.provider,
      telephony_provider_account_id = EXCLUDED.telephony_provider_account_id,
      sender_class = EXCLUDED.sender_class,
      updated_at = clock_timestamp();
  ELSE
    UPDATE messaging_endpoints SET active = false, updated_at = clock_timestamp()
     WHERE phone_number_id = NEW.id AND active;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER phone_numbers_messaging_endpoint_projection
AFTER INSERT OR UPDATE OF sms_enabled, deleted_at, number, provider, telephony_provider_account_id ON phone_numbers
FOR EACH ROW EXECUTE FUNCTION project_phone_number_messaging_endpoint();

-- Backfill: every number with SMS on, and every number a stored message names (so old messages
-- keep a sender even when SMS was later turned off). Idempotent: a number already projected is
-- skipped, so re-running this block creates nothing twice.
INSERT INTO messaging_endpoints (id, org_id, kind, address, provider, telephony_provider_account_id,
                                 phone_number_id, sender_class, active)
SELECT 'msep_' || replace(gen_random_uuid()::text, '-', ''), p.org_id, 'e164', p.number, p.provider,
       p.telephony_provider_account_id, p.id,
       CASE WHEN p.number ~ '^\+18(00|33|44|55|66|77|88)[0-9]{7}$' THEN 'toll_free' ELSE 'long_code' END,
       p.sms_enabled AND p.deleted_at IS NULL
  FROM phone_numbers p
 WHERE p.number ~ '^\+[1-9][0-9]{6,14}$'
   AND (p.sms_enabled OR EXISTS (SELECT 1 FROM sms_messages m WHERE m.org_id = p.org_id AND m.phone_number_id = p.id))
   AND NOT EXISTS (SELECT 1 FROM messaging_endpoints e WHERE e.phone_number_id = p.id);

-- --------------------------------------------------------------------------------------------
-- sms_messages: generic provider identity, an endpoint, and room for non-E.164 senders
-- --------------------------------------------------------------------------------------------
ALTER TABLE sms_messages
  ADD COLUMN endpoint_id text,
  -- The provider's own error code, opaque text. `carrier_error_code` (an integer) keeps being
  -- written for numeric codes, so nothing reading it changes.
  ADD COLUMN provider_error_code text CHECK (provider_error_code IS NULL OR char_length(provider_error_code) BETWEEN 1 AND 64),
  ADD CONSTRAINT sms_messages_endpoint_fk FOREIGN KEY (org_id, endpoint_id)
    REFERENCES messaging_endpoints (org_id, id) ON UPDATE RESTRICT ON DELETE CASCADE;

-- A text from an alphanumeric or short-code sender has no phone number.
ALTER TABLE sms_messages ALTER COLUMN phone_number_id DROP NOT NULL;

-- Provider keys are a registry's business, not an enumeration in the schema.
ALTER TABLE sms_messages DROP CONSTRAINT sms_messages_provider_check;
ALTER TABLE sms_messages ADD CONSTRAINT sms_messages_provider_check CHECK (provider ~ '^[a-z][a-z0-9-]{1,31}$');

-- Provider message ids are opaque: bounded and unique per provider (sms_messages_provider_identity_idx),
-- never a shape. Twilio SIDs, UUIDs and numeric ids all fit. Uniqueness stays (provider, id): every
-- id Acalys stores today is a Twilio SID, which Twilio documents as globally unique; an adapter
-- whose ids are unique only per account must namespace them before they reach the core.
ALTER TABLE sms_messages DROP CONSTRAINT sms_messages_provider_message_id_check;
ALTER TABLE sms_messages ADD CONSTRAINT sms_messages_provider_message_id_check
  CHECK (provider_message_id IS NULL OR char_length(provider_message_id) BETWEEN 1 AND 256);

-- The sending address is whatever the endpoint is: a number, a short code or an alphanumeric id.
ALTER TABLE sms_messages DROP CONSTRAINT sms_messages_acalys_number_check;
ALTER TABLE sms_messages ADD CONSTRAINT sms_messages_acalys_number_check CHECK (
  acalys_number ~ '^\+[1-9][0-9]{6,14}$' OR acalys_number ~ '^[0-9]{3,8}$' OR acalys_number ~ '^[A-Za-z0-9 ]{1,11}$'
);

UPDATE sms_messages m SET endpoint_id = e.id
  FROM messaging_endpoints e
 WHERE m.endpoint_id IS NULL AND e.org_id = m.org_id AND e.phone_number_id = m.phone_number_id;

CREATE INDEX sms_messages_endpoint_idx ON sms_messages (org_id, endpoint_id, created_at DESC) WHERE endpoint_id IS NOT NULL;

-- Every message names a sender: an endpoint, or (rows written before this migration, and any
-- writer still naming only a number) a phone number the trigger below resolves to its endpoint.
ALTER TABLE sms_messages ADD CONSTRAINT sms_messages_sender_chk
  CHECK (endpoint_id IS NOT NULL OR phone_number_id IS NOT NULL);

-- The endpoint is part of a message's identity once written, like its number. A row inserted with
-- only a phone number (a writer from before this migration, during a rolling deploy) gets that
-- number's endpoint, so it is priced, listed and settled like any other.
CREATE FUNCTION guard_sms_message_endpoint() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.endpoint_id IS NULL AND NEW.phone_number_id IS NOT NULL THEN
      SELECT e.id INTO NEW.endpoint_id FROM messaging_endpoints e
       WHERE e.org_id = NEW.org_id AND e.phone_number_id = NEW.phone_number_id;
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.endpoint_id IS NOT NULL AND NEW.endpoint_id IS DISTINCT FROM OLD.endpoint_id THEN
    RAISE EXCEPTION 'an sms message endpoint is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER sms_messages_endpoint_guard BEFORE INSERT OR UPDATE ON sms_messages
  FOR EACH ROW EXECUTE FUNCTION guard_sms_message_endpoint();

-- --------------------------------------------------------------------------------------------
-- phone_numbers: SMS is decided by capability, not by a provider name in a constraint
-- --------------------------------------------------------------------------------------------
--
-- 0125's rule, with `(NOT sms_enabled OR provider = 'twilio')` removed. The application now
-- refuses SMS on a number whose provider, country and sender class have no implemented SMS
-- capability (SmsProviderRegistry), at registration and at update.
ALTER TABLE phone_numbers DROP CONSTRAINT phone_numbers_registration_check;
ALTER TABLE phone_numbers
  ADD CONSTRAINT phone_numbers_registration_check CHECK (
    registration_status = 'legacy' OR (
      provider IN ('twilio', 'vonage', 'telnyx', 'plivo', 'vobiz', 'exotel', 'cloudonix', 'asterisk')
      AND number IS NOT NULL
      AND number ~ '^\+[1-9][0-9]{6,14}$'
      AND sip_uri IS NULL
      AND char_length(name) <= 120
      AND (
        provider_secret_ciphertext IS NOT NULL
        OR telephony_provider_account_id IS NOT NULL
        OR deprovisioned_at IS NOT NULL
      )
    )
  );

-- The inbound SMS route Acalys last read back: any https URL, not one provider's path.
ALTER TABLE phone_numbers DROP CONSTRAINT phone_numbers_carrier_owned_sms_url_chk;
ALTER TABLE phone_numbers ADD CONSTRAINT phone_numbers_carrier_owned_sms_url_chk CHECK (
  carrier_owned_sms_url IS NULL OR (char_length(carrier_owned_sms_url) <= 2048 AND carrier_owned_sms_url ~ '^https://[^[:space:]]+$')
);
