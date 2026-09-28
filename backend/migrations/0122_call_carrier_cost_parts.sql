-- T6 Telnyx: per-call cost reported by the carrier, one leg at a time.
--
-- Twilio publishes a call's price on the call record, which Acalys fetches. Telnyx reports cost
-- as a signed `call.cost` event for each LEG of a call instead -- the caller's leg and the leg
-- Acalys placed into LiveKit each cost something -- so a call's price is the sum of its parts.
--
-- `call_carrier_facts` makes a settled price final, so parts are collected here first, once per
-- leg (a redelivered event cannot count twice), and the facts sweep settles the call's price
-- as their sum only after the call has ended and its legs have had time to report.
CREATE TABLE call_carrier_cost_parts (
  call_id text NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_]{0,31}$'),
  -- The carrier's id for the leg this part is for. Never a phone number.
  provider_leg_id text NOT NULL CHECK (length(provider_leg_id) BETWEEN 1 AND 128),
  -- A positive amount in millionths of `currency`.
  cost_micros bigint NOT NULL CHECK (cost_micros >= 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  billed_seconds integer CHECK (billed_seconds IS NULL OR billed_seconds >= 0),
  reported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (call_id, provider_leg_id)
);

CREATE INDEX call_carrier_cost_parts_org_idx ON call_carrier_cost_parts (org_id, reported_at);

-- A reported part is evidence; it is never edited.
CREATE FUNCTION forbid_call_carrier_cost_part_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'a reported carrier cost part is immutable' USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER call_carrier_cost_parts_immutable_trigger
  BEFORE UPDATE ON call_carrier_cost_parts
  FOR EACH ROW EXECUTE FUNCTION forbid_call_carrier_cost_part_update();

-- The carrier event ledger learns the cost event. Replaced whole: 0117's lists plus `call_cost`.
ALTER TABLE carrier_webhook_events DROP CONSTRAINT carrier_webhook_events_event_kind_check;
ALTER TABLE carrier_webhook_events ADD CONSTRAINT carrier_webhook_events_event_kind_check
  CHECK (event_kind IN ('inbound_call', 'voice_status', 'call_refer', 'call_cost'));
ALTER TABLE carrier_webhook_events DROP CONSTRAINT carrier_webhook_events_outcome_check;
ALTER TABLE carrier_webhook_events ADD CONSTRAINT carrier_webhook_events_outcome_check CHECK (outcome IS NULL OR outcome IN (
  'settled_answered', 'settled_not_answered', 'settled_terminal', 'ignored', 'stale',
  'answer_requested', 'refused', 'deferred',
  'transfer_accepted', 'transfer_declined',
  'cost_recorded'
));
ALTER TABLE carrier_webhook_events DROP CONSTRAINT carrier_webhook_events_outcome_kind_chk;
ALTER TABLE carrier_webhook_events ADD CONSTRAINT carrier_webhook_events_outcome_kind_chk CHECK (
  outcome IS NULL
  OR (event_kind = 'voice_status' AND outcome IN ('settled_answered', 'settled_not_answered', 'settled_terminal', 'ignored', 'stale'))
  OR (event_kind = 'inbound_call' AND outcome IN ('answer_requested', 'refused', 'deferred'))
  OR (event_kind = 'call_refer' AND outcome IN ('transfer_accepted', 'transfer_declined'))
  OR (event_kind = 'call_cost' AND outcome IN ('cost_recorded', 'ignored'))
);

-- A call whose parts disagree on currency cannot be summed honestly; it says so.
ALTER TABLE call_carrier_facts DROP CONSTRAINT call_carrier_facts_cost_unavailable_reason_check;
ALTER TABLE call_carrier_facts ADD CONSTRAINT call_carrier_facts_cost_unavailable_reason_check CHECK (
  cost_unavailable_reason IS NULL OR cost_unavailable_reason IN (
    'no_carrier_call_id', 'not_found', 'credentials_unavailable', 'carrier_unreachable', 'price_never_published',
    'provider_unsupported', 'cost_parts_inconsistent'
  )
);

COMMENT ON TABLE call_carrier_cost_parts IS
  'Cost a carrier reported for one leg of a Call (Telnyx call.cost), collected until the facts sweep settles the Call price as their sum.';
