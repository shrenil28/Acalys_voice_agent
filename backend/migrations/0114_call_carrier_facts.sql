-- T4 carrier facts: what the carrier says about one phone Call, beside what Acalys measured.
--
-- One row per phone Call that has a carrier call identity (the inbound CallSid, or the outbound
-- leg's carrier id). Two sources write it:
--
--   callbacks  authenticated status callbacks (the ledger's redacted facts): final status,
--              duration, SIP response code, answered-by
--   fetch      the telephony worker reading the carrier's call record once the Call has ended:
--              the same facts, authoritatively, plus the carrier's price
--
-- The carrier's price arrives some time after a call ends, so the fetch is a schedule, not a
-- single attempt: `pending` rows carry the next time to ask, and become `priced` once the price
-- is known or `unavailable` (with a closed-vocabulary reason) once it will not be. A priced
-- row's cost is final.
--
-- No phone number, name or credential is stored here, and nothing a carrier says overwrites
-- Acalys' own `calls.duration_ms` or `calls.cost_micros`: the two are compared, not merged.

CREATE TABLE call_carrier_facts (
  call_id text PRIMARY KEY REFERENCES calls(id) ON DELETE CASCADE,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_]{0,31}$'),
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  provider_call_id text CHECK (provider_call_id IS NULL OR length(provider_call_id) BETWEEN 1 AND 128),
  final_status text CHECK (final_status IS NULL OR final_status IN (
    'queued', 'initiated', 'ringing', 'in-progress', 'completed', 'busy', 'no-answer', 'canceled', 'failed', 'other'
  )),
  duration_seconds integer CHECK (duration_seconds IS NULL OR duration_seconds >= 0),
  sip_response_code integer CHECK (sip_response_code IS NULL OR sip_response_code BETWEEN 100 AND 699),
  answered_by text CHECK (answered_by IS NULL OR answered_by IN (
    'human', 'machine_start', 'machine_end_beep', 'machine_end_silence', 'machine_end_other', 'fax', 'unknown'
  )),
  facts_source text CHECK (facts_source IS NULL OR facts_source IN ('callback', 'fetch')),
  cost_state text NOT NULL DEFAULT 'pending' CHECK (cost_state IN ('pending', 'priced', 'unavailable')),
  -- What the carrier charged, as a positive amount in millionths of `cost_currency`.
  cost_micros bigint CHECK (cost_micros IS NULL OR cost_micros >= 0),
  cost_currency text CHECK (cost_currency IS NULL OR cost_currency ~ '^[A-Z]{3}$'),
  cost_unavailable_reason text CHECK (cost_unavailable_reason IS NULL OR cost_unavailable_reason IN (
    'no_carrier_call_id', 'not_found', 'credentials_unavailable', 'carrier_unreachable', 'price_never_published', 'provider_unsupported'
  )),
  priced_at timestamptz,
  fetch_attempts integer NOT NULL DEFAULT 0 CHECK (fetch_attempts >= 0),
  next_fetch_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT call_carrier_facts_cost_shape_chk CHECK (
    (cost_state = 'pending' AND cost_micros IS NULL AND cost_currency IS NULL AND priced_at IS NULL
      AND cost_unavailable_reason IS NULL)
    OR (cost_state = 'priced' AND cost_micros IS NOT NULL AND cost_currency IS NOT NULL AND priced_at IS NOT NULL
      AND cost_unavailable_reason IS NULL AND next_fetch_at IS NULL)
    OR (cost_state = 'unavailable' AND cost_micros IS NULL AND cost_currency IS NULL AND priced_at IS NULL
      AND cost_unavailable_reason IS NOT NULL AND next_fetch_at IS NULL)
  )
);

CREATE INDEX call_carrier_facts_fetch_due_idx ON call_carrier_facts (next_fetch_at) WHERE cost_state = 'pending';
CREATE INDEX call_carrier_facts_org_idx ON call_carrier_facts (org_id, created_at);

-- A settled cost is final, and a row belongs to one Call, organization, carrier and direction.
CREATE FUNCTION enforce_call_carrier_facts_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.call_id IS DISTINCT FROM OLD.call_id
    OR NEW.org_id IS DISTINCT FROM OLD.org_id
    OR NEW.provider IS DISTINCT FROM OLD.provider
    OR NEW.direction IS DISTINCT FROM OLD.direction
    OR (OLD.provider_call_id IS NOT NULL AND NEW.provider_call_id IS DISTINCT FROM OLD.provider_call_id)
  THEN
    RAISE EXCEPTION 'call carrier facts identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.cost_state <> 'pending' AND (
    NEW.cost_state IS DISTINCT FROM OLD.cost_state
    OR NEW.cost_micros IS DISTINCT FROM OLD.cost_micros
    OR NEW.cost_currency IS DISTINCT FROM OLD.cost_currency
    OR NEW.cost_unavailable_reason IS DISTINCT FROM OLD.cost_unavailable_reason
    OR NEW.priced_at IS DISTINCT FROM OLD.priced_at
  ) THEN
    RAISE EXCEPTION 'a settled carrier cost is final' USING ERRCODE = '23514';
  END IF;
  IF NEW.fetch_attempts < OLD.fetch_attempts THEN
    RAISE EXCEPTION 'carrier fact fetch attempts only accumulate' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER call_carrier_facts_history_trigger
  BEFORE UPDATE ON call_carrier_facts
  FOR EACH ROW EXECUTE FUNCTION enforce_call_carrier_facts_history();
