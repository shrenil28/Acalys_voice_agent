-- T7 slice 4a: SMS on Twilio numbers -- a durable message log, platform opt-out, and a cap.
--
-- Owner scope (2026-10-02): SMS only (no MMS), Twilio first, a send API and an SMS Tool, opt-out
-- enforced by Acalys before any send, a per-organization daily cap, sender registration (US
-- 10DLC, India DLT) the customer's responsibility.

-- --------------------------------------------------------------------------------------------
-- Policy: SMS is off until an operator turns it on, like outbound calling.
-- --------------------------------------------------------------------------------------------
ALTER TABLE organization_outbound_calling_policies
  ADD COLUMN sms_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN sms_daily_cap integer NOT NULL DEFAULT 100,
  ADD CONSTRAINT organization_outbound_calling_policies_sms_cap_chk CHECK (sms_daily_cap BETWEEN 1 AND 1000000);

-- --------------------------------------------------------------------------------------------
-- SMS routing evidence on the number
-- --------------------------------------------------------------------------------------------
--
-- The exact SmsUrl Acalys read back on the carrier after turning SMS on. Separate from the voice
-- revision on purpose: inbound voice readiness is judged by that revision, and texts must never
-- make calls not-ready. Also the ownership proof at release: only an SmsUrl Acalys wrote is
-- cleared; a previous vendor's is never touched.
ALTER TABLE phone_numbers
  ADD COLUMN carrier_owned_sms_url text,
  ADD CONSTRAINT phone_numbers_carrier_owned_sms_url_chk CHECK (
    carrier_owned_sms_url IS NULL OR (char_length(carrier_owned_sms_url) <= 2048
      AND carrier_owned_sms_url ~ '^https://[^[:space:]]+/carrier/twilio/sms/[A-Za-z0-9_]{1,100}$')
  );

-- --------------------------------------------------------------------------------------------
-- The message log
-- --------------------------------------------------------------------------------------------
--
-- One row per message, outbound or inbound. An outbound row is written as `requested` and
-- committed BEFORE the carrier is asked, so a send is never made that nothing recorded. Twilio
-- has no idempotency key for sending, so a request whose answer was lost is `outcome_unknown`
-- and is never re-sent; the status callback, whose URL names this row, settles it.
--
-- `body` is customer content with transcript-class retention: cleared after the retention
-- window by the telephony worker, with `body_purged_at` recording it. It never enters events,
-- audit metadata or logs.
CREATE TABLE sms_messages (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  phone_number_id text NOT NULL,
  direction text NOT NULL CHECK (direction IN ('outbound', 'inbound')),
  provider text NOT NULL CHECK (provider IN ('twilio')),
  provider_message_id text CHECK (provider_message_id IS NULL OR provider_message_id ~ '^[A-Za-z0-9]{10,64}$'),
  acalys_number text NOT NULL CHECK (acalys_number ~ '^\+[1-9][0-9]{6,14}$'),
  counterpart_number text NOT NULL CHECK (counterpart_number ~ '^\+[1-9][0-9]{6,14}$'),
  body text CHECK (body IS NULL OR char_length(body) <= 1600),
  body_purged_at timestamptz,
  state text NOT NULL CHECK (state IN (
    'requested', 'outcome_unknown', 'queued', 'sent', 'delivered', 'undelivered', 'failed', 'received'
  )),
  failure_code text CHECK (failure_code IS NULL OR failure_code ~ '^[a-z0-9_]{1,64}$'),
  carrier_error_code integer CHECK (carrier_error_code IS NULL OR carrier_error_code BETWEEN 1 AND 999999),
  source text NOT NULL CHECK (source IN ('api', 'tool', 'inbound')),
  call_id text,
  idempotency_key_hash text CHECK (idempotency_key_hash IS NULL OR idempotency_key_hash ~ '^[0-9a-f]{64}$'),
  request_hash text CHECK (request_hash IS NULL OR request_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  sent_at timestamptz,
  delivered_at timestamptz,
  CONSTRAINT sms_messages_number_fk FOREIGN KEY (org_id, phone_number_id)
    REFERENCES phone_numbers (org_id, id) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT sms_messages_direction_shape_chk CHECK (
    (direction = 'inbound' AND state = 'received' AND source = 'inbound' AND provider_message_id IS NOT NULL
      AND idempotency_key_hash IS NULL AND call_id IS NULL)
    OR (direction = 'outbound' AND state <> 'received' AND source IN ('api', 'tool')
      AND idempotency_key_hash IS NOT NULL AND request_hash IS NOT NULL)
  ),
  CONSTRAINT sms_messages_tool_call_chk CHECK ((source = 'tool') = (call_id IS NOT NULL)),
  CONSTRAINT sms_messages_body_retention_chk CHECK ((body IS NULL) = (body_purged_at IS NOT NULL)),
  CONSTRAINT sms_messages_failure_chk CHECK (
    (state IN ('failed', 'undelivered')) = (failure_code IS NOT NULL) OR state = 'outcome_unknown'
  )
);

CREATE UNIQUE INDEX sms_messages_provider_identity_idx ON sms_messages (provider, provider_message_id)
  WHERE provider_message_id IS NOT NULL;
CREATE UNIQUE INDEX sms_messages_idempotency_idx ON sms_messages (org_id, idempotency_key_hash)
  WHERE idempotency_key_hash IS NOT NULL;
CREATE INDEX sms_messages_org_created_idx ON sms_messages (org_id, created_at DESC, id DESC);
CREATE INDEX sms_messages_outbound_day_idx ON sms_messages (org_id, created_at) WHERE direction = 'outbound';
CREATE INDEX sms_messages_retention_idx ON sms_messages (created_at) WHERE body IS NOT NULL;

-- Monotonic delivery: a late `sent` cannot rewind `delivered`, and a terminal state is final.
-- `outcome_unknown` (the answer to the send was lost) may become anything the carrier reports.
CREATE FUNCTION enforce_sms_message_history() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  rank jsonb := '{"requested": 0, "outcome_unknown": 0, "queued": 1, "sent": 2,
                  "delivered": 3, "undelivered": 3, "failed": 3, "received": 3}'::jsonb;
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.phone_number_id IS DISTINCT FROM OLD.phone_number_id OR NEW.direction IS DISTINCT FROM OLD.direction
     OR NEW.provider IS DISTINCT FROM OLD.provider OR NEW.acalys_number IS DISTINCT FROM OLD.acalys_number
     OR NEW.counterpart_number IS DISTINCT FROM OLD.counterpart_number OR NEW.source IS DISTINCT FROM OLD.source
     OR NEW.call_id IS DISTINCT FROM OLD.call_id OR NEW.idempotency_key_hash IS DISTINCT FROM OLD.idempotency_key_hash
     OR NEW.request_hash IS DISTINCT FROM OLD.request_hash OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR (OLD.provider_message_id IS NOT NULL AND NEW.provider_message_id IS DISTINCT FROM OLD.provider_message_id)
     OR (OLD.body IS NULL AND NEW.body IS NOT NULL)
     OR (OLD.body IS NOT NULL AND NEW.body IS NOT NULL AND NEW.body IS DISTINCT FROM OLD.body) THEN
    RAISE EXCEPTION 'sms message identity and content are immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    IF (rank ->> OLD.state)::int = 3 THEN
      RAISE EXCEPTION 'sms message state % is final', OLD.state USING ERRCODE = '23514';
    END IF;
    IF (rank ->> NEW.state)::int < (rank ->> OLD.state)::int
       OR (NEW.state IN ('requested', 'received')) OR (NEW.state = 'outcome_unknown' AND OLD.state <> 'requested') THEN
      RAISE EXCEPTION 'sms message cannot move from % to %', OLD.state, NEW.state USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER sms_messages_history_trigger BEFORE UPDATE ON sms_messages
  FOR EACH ROW EXECUTE FUNCTION enforce_sms_message_history();

-- --------------------------------------------------------------------------------------------
-- Opt-out, enforced by Acalys before any send
-- --------------------------------------------------------------------------------------------
--
-- Per organization and recipient: a STOP to any of an organization's numbers stops all of its
-- numbers texting that person (stricter than per-sender, and what a person who said STOP
-- expects). START/UNSTOP opts back in. The carrier's own opt-out still applies on top.
CREATE TABLE sms_recipient_consents (
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  recipient text NOT NULL CHECK (recipient ~ '^\+[1-9][0-9]{6,14}$'),
  status text NOT NULL CHECK (status IN ('opted_out', 'opted_in')),
  keyword text NOT NULL CHECK (keyword ~ '^[A-Z]{2,16}$'),
  source text NOT NULL CHECK (source IN ('inbound_keyword', 'carrier_refusal')),
  source_message_id text,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (org_id, recipient)
);

COMMENT ON TABLE sms_messages IS
  'SMS sent and received on organization numbers (T7 4a). body is customer content, cleared at the retention window.';
COMMENT ON TABLE sms_recipient_consents IS
  'Per-organization SMS opt-out state per recipient, from STOP/START keywords or a carrier unsubscribed refusal. Checked before every send.';
