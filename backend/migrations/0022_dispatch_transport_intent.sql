-- Phase 1B.2.2B: durable, immutable, lease-authority-gated marker for "an external
-- transport dispatch side effect may have been attempted" -- independent of whether a
-- receipt (provider_dispatch_id via acknowledgeDispatched) was ever confirmed. This lets a
-- later claim on the same job distinguish "never attempted external dispatch" from
-- "external dispatch may have occurred" even after a crash, without relying on any
-- in-memory orchestrator state.

ALTER TABLE call_dispatch_attempts
  ADD COLUMN transport_dispatch_attempted_at timestamptz;

CREATE OR REPLACE FUNCTION enforce_dispatch_transport_intent_authority() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.transport_dispatch_attempted_at IS DISTINCT FROM OLD.transport_dispatch_attempted_at THEN
    IF OLD.transport_dispatch_attempted_at IS NOT NULL THEN
      RAISE EXCEPTION 'transport dispatch intent is immutable once recorded'
        USING ERRCODE = '23514', CONSTRAINT = 'call_dispatch_attempts_transport_intent_immutable_chk';
    END IF;
    IF NEW.transport_dispatch_attempted_at IS NOT NULL AND OLD.state <> 'leased' THEN
      RAISE EXCEPTION 'transport dispatch intent may only be recorded while the attempt is leased'
        USING ERRCODE = '23514', CONSTRAINT = 'call_dispatch_attempts_transport_intent_leased_chk';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER call_dispatch_attempts_transport_intent_authority_trigger
BEFORE UPDATE OF transport_dispatch_attempted_at ON call_dispatch_attempts
FOR EACH ROW EXECUTE FUNCTION enforce_dispatch_transport_intent_authority();
