-- T6: LiveKit inbound trunks that trust a carrier by source address, not by password.
--
-- Twilio, Telnyx and Plivo dial the frozen LiveKit room presenting the binding's digest
-- credential. Some carriers cannot: Vobiz's `<Dial><User>` has no SIP authentication, and a
-- customer's own PBX (Asterisk, BYO SIP) authenticates by address. For those, a project gets an
-- additional inbound trunk that accepts calls only from the addresses the carrier publishes (or
-- the customer declares), with its own dispatch rule into the same per-call rooms.
--
-- The per-call room name -- a random token committed before the carrier is answered -- is the
-- capability either way. A digest trunk also demands the password; an address trunk demands
-- that the INVITE come from the carrier's network.
--
-- One live trunk per (SIP binding, trust key). The key names whose addresses it trusts:
-- `carrier:<provider>` for a carrier's published ranges. It is separate from the binding's own
-- trunk on purpose: an address trunk being unready must never make Twilio calls unanswerable.
CREATE TABLE livekit_sip_ip_trunks (
  id text PRIMARY KEY,
  sip_binding_id text NOT NULL REFERENCES livekit_sip_bindings(id) ON DELETE RESTRICT,
  trust_key text NOT NULL CHECK (trust_key ~ '^carrier:[a-z][a-z0-9-]{0,31}$'),
  desired_revision text NOT NULL,
  observed_revision text,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'provisioning', 'ready', 'degraded', 'failed', 'retired')),
  failure_code text CHECK (failure_code IS NULL OR failure_code ~ '^[a-z][a-z0-9_:]{0,127}$'),
  remote_trunk_id text,
  remote_dispatch_rule_id text,
  last_reconciled_at timestamptz,
  retired_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT livekit_sip_ip_trunks_ready_evidence_chk CHECK (
    status <> 'ready' OR (
      observed_revision IS NOT NULL AND observed_revision = desired_revision
      AND remote_trunk_id IS NOT NULL AND remote_dispatch_rule_id IS NOT NULL AND failure_code IS NULL
    )
  ),
  CONSTRAINT livekit_sip_ip_trunks_retired_chk CHECK ((status = 'retired') = (retired_at IS NOT NULL))
);

CREATE UNIQUE INDEX livekit_sip_ip_trunks_live_uidx
  ON livekit_sip_ip_trunks (sip_binding_id, trust_key) WHERE retired_at IS NULL;
CREATE INDEX livekit_sip_ip_trunks_reconcile_idx
  ON livekit_sip_ip_trunks (last_reconciled_at NULLS FIRST) WHERE retired_at IS NULL;

CREATE OR REPLACE FUNCTION guard_livekit_sip_ip_trunk() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.sip_binding_id IS DISTINCT FROM OLD.sip_binding_id
     OR NEW.trust_key IS DISTINCT FROM OLD.trust_key OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'address trunk identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.retired_at IS NOT NULL THEN
    RAISE EXCEPTION 'a retired address trunk is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER livekit_sip_ip_trunks_guard_trigger
BEFORE UPDATE ON livekit_sip_ip_trunks
FOR EACH ROW EXECUTE FUNCTION guard_livekit_sip_ip_trunk();

COMMENT ON TABLE livekit_sip_ip_trunks IS
  'Additional LiveKit inbound trunks that accept calls by source address (carriers that cannot present SIP digest credentials), each with its own dispatch rule into the per-call rooms.';
