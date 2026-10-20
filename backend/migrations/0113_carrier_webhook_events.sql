-- T4 carrier event ledger: every AUTHENTICATED carrier webhook, once.
--
-- A row is written only after the carrier signature and account ownership verified, so a
-- forged request still leaves nothing behind. It records WHICH event arrived and what Acalys
-- did with it -- never the raw body, the caller's or callee's number, or any credential:
--
--   identity   provider + (a signed provider event id, or a digest of the signed content)
--              unique, so a carrier retry is the same row, counted, never a second event
--   ordering   the provider's own per-call sequence and timestamp, when it sends them, so a
--              delayed or reordered callback is recognised as stale rather than re-applied
--   facts      the versioned, provider-neutral normalization -- redacted by construction
--   processing received -> processed, forward only, with a closed-vocabulary outcome
--   retention  retain_until, set at insert; a purge removes rows past it
--
-- The unsigned delivery token a provider may send (Twilio's I-Twilio-Idempotency-Token) is
-- kept for forensics only. It is never the identity: anyone replaying a signed body can choose it.

CREATE TABLE carrier_webhook_events (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_]{0,31}$'),
  event_kind text NOT NULL CHECK (event_kind IN ('inbound_call', 'voice_status')),
  -- The registration named by the webhook PATH, i.e. the one whose credential verified it.
  phone_number_id text NOT NULL CHECK (length(phone_number_id) BETWEEN 1 AND 128),
  provider_account_identifier text NOT NULL CHECK (length(provider_account_identifier) BETWEEN 1 AND 128),
  provider_call_id text NOT NULL CHECK (length(provider_call_id) BETWEEN 1 AND 128),
  identity_source text NOT NULL CHECK (identity_source IN ('provider_event_id', 'canonical_digest')),
  identity_key text NOT NULL CHECK (
    (identity_source = 'canonical_digest' AND identity_key ~ '^[0-9a-f]{64}$')
    OR (identity_source = 'provider_event_id' AND length(identity_key) BETWEEN 1 AND 256)
  ),
  provider_delivery_id text CHECK (provider_delivery_id IS NULL OR length(provider_delivery_id) BETWEEN 1 AND 256),
  provider_sequence integer CHECK (provider_sequence IS NULL OR provider_sequence >= 0),
  provider_occurred_at timestamptz,
  facts jsonb NOT NULL CHECK (jsonb_typeof(facts) = 'object' AND pg_column_size(facts) <= 4096),
  delivery_count integer NOT NULL DEFAULT 1 CHECK (delivery_count >= 1),
  first_received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  processing_state text NOT NULL DEFAULT 'received' CHECK (processing_state IN ('received', 'processed')),
  processed_at timestamptz,
  outcome text CHECK (outcome IS NULL OR outcome IN (
    -- voice_status
    'settled_answered', 'settled_not_answered', 'settled_terminal', 'ignored', 'stale',
    -- inbound_call
    'answer_requested', 'refused', 'deferred'
  )),
  retain_until timestamptz NOT NULL,
  CONSTRAINT carrier_webhook_events_identity_uidx UNIQUE (provider, identity_source, identity_key),
  CONSTRAINT carrier_webhook_events_processing_chk CHECK (
    (processing_state = 'received' AND processed_at IS NULL AND outcome IS NULL)
    OR (processing_state = 'processed' AND processed_at IS NOT NULL AND outcome IS NOT NULL)
  ),
  CONSTRAINT carrier_webhook_events_outcome_kind_chk CHECK (
    outcome IS NULL
    OR (event_kind = 'voice_status' AND outcome IN ('settled_answered', 'settled_not_answered', 'settled_terminal', 'ignored', 'stale'))
    OR (event_kind = 'inbound_call' AND outcome IN ('answer_requested', 'refused', 'deferred'))
  ),
  CONSTRAINT carrier_webhook_events_received_order_chk CHECK (last_received_at >= first_received_at),
  CONSTRAINT carrier_webhook_events_retention_chk CHECK (retain_until > first_received_at)
);

-- Ordering reads: the latest processed sequence for one carrier call.
CREATE INDEX carrier_webhook_events_call_sequence_idx
  ON carrier_webhook_events (provider, provider_call_id, provider_sequence)
  WHERE processing_state = 'processed';
CREATE INDEX carrier_webhook_events_org_received_idx ON carrier_webhook_events (org_id, first_received_at);
CREATE INDEX carrier_webhook_events_retention_idx ON carrier_webhook_events (retain_until);

-- What was received is history. Only a redelivery (count and time) and the one move to
-- `processed` may change a row; a processed row is final.
CREATE FUNCTION enforce_carrier_webhook_event_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.org_id IS DISTINCT FROM OLD.org_id
    OR NEW.provider IS DISTINCT FROM OLD.provider
    OR NEW.event_kind IS DISTINCT FROM OLD.event_kind
    OR NEW.phone_number_id IS DISTINCT FROM OLD.phone_number_id
    OR NEW.provider_account_identifier IS DISTINCT FROM OLD.provider_account_identifier
    OR NEW.provider_call_id IS DISTINCT FROM OLD.provider_call_id
    OR NEW.identity_source IS DISTINCT FROM OLD.identity_source
    OR NEW.identity_key IS DISTINCT FROM OLD.identity_key
    OR NEW.provider_delivery_id IS DISTINCT FROM OLD.provider_delivery_id
    OR NEW.provider_sequence IS DISTINCT FROM OLD.provider_sequence
    OR NEW.provider_occurred_at IS DISTINCT FROM OLD.provider_occurred_at
    OR NEW.facts IS DISTINCT FROM OLD.facts
    OR NEW.first_received_at IS DISTINCT FROM OLD.first_received_at
    OR NEW.retain_until IS DISTINCT FROM OLD.retain_until
  THEN
    RAISE EXCEPTION 'carrier webhook event identity and facts are immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.delivery_count < OLD.delivery_count OR NEW.last_received_at < OLD.last_received_at THEN
    RAISE EXCEPTION 'carrier webhook event deliveries only accumulate' USING ERRCODE = '23514';
  END IF;
  IF OLD.processing_state = 'processed' AND (
    NEW.processing_state IS DISTINCT FROM OLD.processing_state
    OR NEW.processed_at IS DISTINCT FROM OLD.processed_at
    OR NEW.outcome IS DISTINCT FROM OLD.outcome
  ) THEN
    RAISE EXCEPTION 'a processed carrier webhook event is final' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER carrier_webhook_events_history_trigger
  BEFORE UPDATE ON carrier_webhook_events
  FOR EACH ROW EXECUTE FUNCTION enforce_carrier_webhook_event_history();
