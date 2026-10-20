-- T7 slice 2a: a refused inbound call is forwarded to the number's fallback destination.
--
-- `phone_numbers.fallback_destination` existed and nothing read it: a caller whose number was
-- unrouted, whose Assistant was gone or unpublished, or whose organization was at capacity was
-- simply refused. The fallback is now decided for such a refusal, once, and recorded on the
-- admission it belongs to, so a carrier's retry replays the same forward and never reserves twice.
--
-- A forward is an outbound leg on the customer's carrier, so it is counted against the
-- organization's outbound policy (rate, daily minutes) exactly like a transfer. It reserves its
-- time limit until the carrier reports how long the call really lasted.

ALTER TABLE inbound_call_admissions
  -- `forwarded`: the carrier was told to dial the fallback. `not_forwarded`: a fallback was
  -- considered and refused, for `fallback_code`. NULL: no fallback was considered.
  ADD COLUMN fallback_state text,
  ADD COLUMN fallback_code text,
  -- The E.164 the carrier was told to dial, frozen so a retry renders the same forward even if
  -- the number's configuration changed since.
  ADD COLUMN fallback_destination text,
  ADD COLUMN fallback_max_seconds integer,
  ADD COLUMN fallback_decided_at timestamptz,
  -- The forwarded call's real duration once the carrier reports its end; until then the
  -- reservation counts the full time limit.
  ADD COLUMN fallback_settled_seconds integer,
  ADD CONSTRAINT inbound_call_admissions_fallback_shape_chk CHECK (
    (fallback_state IS NULL
      AND fallback_code IS NULL AND fallback_destination IS NULL AND fallback_max_seconds IS NULL
      AND fallback_decided_at IS NULL AND fallback_settled_seconds IS NULL)
    OR (fallback_state = 'forwarded' AND state = 'refused'
      AND fallback_code IS NULL
      AND fallback_destination ~ '^\+[1-9][0-9]{6,14}$'
      AND fallback_max_seconds BETWEEN 60 AND 7200
      AND fallback_decided_at IS NOT NULL
      AND (fallback_settled_seconds IS NULL OR fallback_settled_seconds BETWEEN 0 AND 86400))
    OR (fallback_state = 'not_forwarded' AND state = 'refused'
      AND fallback_code ~ '^[a-z0-9_]{1,64}$'
      AND fallback_destination IS NULL AND fallback_max_seconds IS NULL
      AND fallback_decided_at IS NOT NULL AND fallback_settled_seconds IS NULL)
  );

-- Decided once; settled once. A rewritten decision would make a replay forward somewhere the
-- first delivery did not, and a rewritten settlement would let spend be recounted downwards.
CREATE FUNCTION guard_inbound_admission_fallback() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.fallback_state IS NOT NULL AND (
       NEW.fallback_state IS DISTINCT FROM OLD.fallback_state
       OR NEW.fallback_code IS DISTINCT FROM OLD.fallback_code
       OR NEW.fallback_destination IS DISTINCT FROM OLD.fallback_destination
       OR NEW.fallback_max_seconds IS DISTINCT FROM OLD.fallback_max_seconds
       OR NEW.fallback_decided_at IS DISTINCT FROM OLD.fallback_decided_at) THEN
    RAISE EXCEPTION 'An inbound fallback decision is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.fallback_settled_seconds IS NOT NULL
     AND NEW.fallback_settled_seconds IS DISTINCT FROM OLD.fallback_settled_seconds THEN
    RAISE EXCEPTION 'An inbound fallback settlement is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER inbound_call_admissions_fallback_guard
BEFORE UPDATE ON inbound_call_admissions
FOR EACH ROW EXECUTE FUNCTION guard_inbound_admission_fallback();

-- The outbound usage query reads forwards per organization by decision time.
CREATE INDEX inbound_call_admissions_fallback_usage_idx
  ON inbound_call_admissions (org_id, fallback_decided_at)
  WHERE fallback_state = 'forwarded';

COMMENT ON COLUMN inbound_call_admissions.fallback_state IS
  'forwarded: the carrier was told to dial the number''s fallback; not_forwarded: refused for fallback_code; NULL: not considered.';
