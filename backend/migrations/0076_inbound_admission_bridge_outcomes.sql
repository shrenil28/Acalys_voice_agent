-- ---------------------------------------------------------------------------
-- Phase 3B.4B -- the outcomes a bridge can actually have
-- ---------------------------------------------------------------------------
--
-- Migration 0072 wrote the transition graph before anything could drive its last three states,
-- and two edges it did not need then are edges a real bridge does.
--
--   answered -> provisioning_failed
--     The carrier proved it connected the call, and nothing ever arrived to carry it: no SIP
--     participant, no runtime worker. Without this edge such a row is stuck at `answered`
--     forever, which reads identically to a call still being brought up -- so the one failure
--     an operator most needs to see would be the one the table cannot express.
--
--   answered/provisioning -> caller_abandoned
--     The caller hung up between being connected and the Assistant being ready. That is not a
--     provisioning failure: nothing failed, the person left. Recording it as
--     `provisioning_failed` would attribute the customer's own caller's impatience to a defect
--     in Acalys, and it is exactly the population an operator would want excluded when asking
--     how often the bridge breaks.
--
-- `active` stays terminal on purpose. This table records the ADMISSION and what became of it,
-- not the call's whole life: once the Assistant is running, `calls` and `call_state_transitions`
-- are the authority for everything after. A normal hangup is not an admission outcome.
CREATE OR REPLACE FUNCTION enforce_inbound_admission_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  legal jsonb := '{
    "admitting":        ["refused", "admitted", "caller_abandoned"],
    "admitted":         ["answer_requested", "caller_abandoned"],
    "answer_requested": ["answered", "answer_failed"],
    "answered":         ["provisioning", "provisioning_failed", "caller_abandoned"],
    "provisioning":     ["active", "provisioning_failed", "caller_abandoned"]
  }'::jsonb;
BEGIN
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    -- A state with no outgoing edges is terminal: refused, caller_abandoned, answer_failed,
    -- provisioning_failed and active. Naming them by their ABSENCE from the map above means a
    -- new terminal state cannot be added and silently left mutable.
    IF NOT (legal ? OLD.state) THEN
      RAISE EXCEPTION 'inbound admission state % is terminal and cannot change', OLD.state
        USING ERRCODE = '23514';
    END IF;
    IF NOT (legal -> OLD.state ? NEW.state) THEN
      RAISE EXCEPTION 'inbound admission cannot move from % to %', OLD.state, NEW.state
        USING ERRCODE = '23514';
    END IF;
  END IF;

  -- The carrier's identity for a call never changes. Rewriting it would move an admission onto
  -- a different ringing phone and break the idempotency the unique index provides.
  IF NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.provider_call_id IS DISTINCT FROM OLD.provider_call_id THEN
    RAISE EXCEPTION 'inbound admission carrier identity is immutable' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- Finding the rows a bridge sweep has to settle
-- ---------------------------------------------------------------------------
--
-- The sweep asks one question -- which admissions have been answered for too long without
-- reaching `active` -- and it asks it on every tick of the telephony worker. A partial index
-- over exactly those two states keeps that a lookup rather than a scan of every call ever
-- admitted.
CREATE INDEX inbound_call_admissions_unbridged_idx
  ON inbound_call_admissions (answered_at)
  WHERE state IN ('answered', 'provisioning');
