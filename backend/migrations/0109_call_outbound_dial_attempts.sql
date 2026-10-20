-- T3 outbound calling: the durable dial attempt.
--
-- One outbound phone Call places at most one PSTN dial. The attempt is created when the Call's
-- runtime is provisioned -- freezing the outbound trunk binding, its LiveKit trunk id, the
-- caller ID and the destination -- and it is advanced by the runtime worker only after the
-- agent is in the room. Intent (`dialing`) is committed BEFORE the provider is asked to dial, so
-- a crash or timeout mid-request is recognised on recovery and resolved by observing the room
-- for the attempt's deterministic participant identity. It is never answered by dialing again:
-- an unresolvable outcome ends as `outcome_unknown`, because a second dial is a second call to
-- a real person.

-- Runtime sessions: restated in full from 0075 with one change. A session without an inbound
-- SIP binding may now belong to an outbound phone Call as well as a web Call.
CREATE OR REPLACE FUNCTION enforce_runtime_session_identity_and_state() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  parent_org text;
  parent_type call_type;
  parent_status call_status;
  parent_version text;
  resolution_version text;
BEGIN
  SELECT org_id, type, status, resolved_assistant_version_id
  INTO parent_org, parent_type, parent_status, parent_version
  FROM calls WHERE id = NEW.call_id;

  IF parent_org IS NULL OR parent_org <> NEW.org_id THEN
    RAISE EXCEPTION 'runtime session must belong to an organization-owned Call' USING ERRCODE = '23514';
  END IF;
  -- An outbound phone Call is provisioned exactly as a web Call is -- its own room, a
  -- provisioning lease -- and its PSTN leg is dialed INTO that room (0109), so it carries no
  -- inbound SIP binding either.
  IF NEW.sip_binding_id IS NULL AND parent_type NOT IN ('webCall', 'outboundPhoneCall') THEN
    RAISE EXCEPTION 'runtime session without a SIP binding must belong to a web or outbound phone Call' USING ERRCODE = '23514';
  END IF;
  IF NEW.sip_binding_id IS NOT NULL AND parent_type <> 'inboundPhoneCall' THEN
    RAISE EXCEPTION 'runtime session with a SIP binding must belong to an inbound phone Call' USING ERRCODE = '23514';
  END IF;
  IF parent_status = 'ended' AND NOT (TG_OP = 'UPDATE' AND NEW.state = 'ended') THEN
    RAISE EXCEPTION 'runtime session cannot be admitted for an ended Call' USING ERRCODE = '23514';
  END IF;
  IF parent_version IS NULL OR parent_version <> NEW.assistant_version_id THEN
    RAISE EXCEPTION 'runtime session must execute the Call resolved Assistant version' USING ERRCODE = '23514';
  END IF;

  SELECT assistant_version_id INTO resolution_version
  FROM call_runtime_resolutions WHERE org_id = NEW.org_id AND call_id = NEW.call_id;
  IF resolution_version IS NULL OR resolution_version <> NEW.assistant_version_id THEN
    RAISE EXCEPTION 'runtime session must execute the durable Call runtime resolution' USING ERRCODE = '23514';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.id <> OLD.id OR NEW.org_id <> OLD.org_id OR NEW.call_id <> OLD.call_id
      OR NEW.assistant_version_id <> OLD.assistant_version_id
      OR NEW.provider <> OLD.provider OR NEW.provider_room_name <> OLD.provider_room_name
      OR NEW.dispatch_idempotency_key <> OLD.dispatch_idempotency_key
      OR NEW.created_at <> OLD.created_at THEN
      RAISE EXCEPTION 'runtime session identity is immutable' USING ERRCODE = '23514';
    END IF;
    -- The binding a call was carried by is part of that identity. A call cannot be moved to
    -- another organization's trunk, and one that has already been answered cannot be moved to
    -- its own organization's new project either.
    IF NEW.sip_binding_id IS DISTINCT FROM OLD.sip_binding_id THEN
      RAISE EXCEPTION 'runtime session SIP binding is immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD.provider_agent_dispatch_id IS NOT NULL AND NEW.provider_agent_dispatch_id IS DISTINCT FROM OLD.provider_agent_dispatch_id THEN
      RAISE EXCEPTION 'runtime session agent dispatch identity is immutable once set' USING ERRCODE = '23514';
    END IF;
    IF OLD.ready_at IS NOT NULL AND NEW.ready_at IS DISTINCT FROM OLD.ready_at THEN
      RAISE EXCEPTION 'runtime session ready time is immutable once set' USING ERRCODE = '23514';
    END IF;
    IF OLD.active_at IS NOT NULL AND NEW.active_at IS DISTINCT FROM OLD.active_at THEN
      RAISE EXCEPTION 'runtime session active time is immutable once set' USING ERRCODE = '23514';
    END IF;
    IF OLD.state = 'failed' AND NEW.state = 'failed' AND (
      NEW.failed_at IS DISTINCT FROM OLD.failed_at
      OR NEW.failure_code IS DISTINCT FROM OLD.failure_code
      OR NEW.failure_message IS DISTINCT FROM OLD.failure_message
    ) THEN
      RAISE EXCEPTION 'runtime session committed failure is immutable' USING ERRCODE = '23514';
    END IF;

    IF NEW.provision_attempt < OLD.provision_attempt OR NEW.provision_attempt > OLD.provision_attempt + 1 THEN
      RAISE EXCEPTION 'runtime session provision attempt may advance only once per retry' USING ERRCODE = '23514';
    END IF;
    IF NEW.provision_attempt = OLD.provision_attempt + 1 AND NOT (OLD.state IN ('failed', 'provisioning') AND NEW.state = 'provisioning') THEN
      RAISE EXCEPTION 'runtime session provision attempt advances only on failed retry' USING ERRCODE = '23514';
    END IF;
    IF NEW.provision_attempt = OLD.provision_attempt AND OLD.state IN ('failed', 'provisioning') AND NEW.state = 'provisioning'
      AND (NEW.provision_lease_token_hash IS DISTINCT FROM OLD.provision_lease_token_hash OR NEW.provision_lease_expires_at IS DISTINCT FROM OLD.provision_lease_expires_at) THEN
      RAISE EXCEPTION 'runtime session failed retry must advance its attempt' USING ERRCODE = '23514';
    END IF;
    IF OLD.state = 'provisioning' AND NEW.state = 'provisioning' AND NEW.provision_attempt = OLD.provision_attempt + 1
      AND OLD.provision_lease_expires_at > clock_timestamp() THEN
      RAISE EXCEPTION 'runtime session live provision lease cannot be stolen' USING ERRCODE = '23514';
    END IF;

    IF NOT (
      (OLD.state = 'provisioning' AND NEW.state IN ('provisioning', 'ready', 'failed', 'ended'))
      OR (OLD.state = 'ready' AND NEW.state IN ('ready', 'active', 'failed', 'ended'))
      OR (OLD.state = 'active' AND NEW.state IN ('active', 'failed', 'ended'))
      OR (OLD.state = 'failed' AND NEW.state IN ('failed', 'provisioning', 'ended'))
      OR (OLD.state = 'ended' AND NEW.state = 'ended')
    ) THEN
      RAISE EXCEPTION 'invalid runtime session state transition' USING ERRCODE = '23514';
    END IF;
    IF OLD.state = 'ended' AND NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'ended runtime session is immutable' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END $$;

CREATE TABLE call_outbound_dial_attempts (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  call_id text NOT NULL,
  runtime_session_id text NOT NULL REFERENCES runtime_sessions(id) ON DELETE CASCADE,
  outbound_trunk_binding_id text NOT NULL
    REFERENCES telephony_outbound_trunk_bindings(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  livekit_trunk_id text NOT NULL,
  destination_number text NOT NULL,
  caller_number text NOT NULL,
  participant_identity text NOT NULL,
  ringing_timeout_seconds integer NOT NULL,
  max_call_duration_seconds integer NOT NULL,
  state text NOT NULL DEFAULT 'awaiting_runtime',
  sip_status_code integer,
  failure_code text,
  livekit_sip_call_id text,
  carrier_call_id text,
  dial_requested_at timestamptz,
  answered_at timestamptz,
  settled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT call_outbound_dial_attempts_call_fk
    FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE,
  CONSTRAINT call_outbound_dial_attempts_state_chk CHECK (state IN (
    'awaiting_runtime', 'dialing', 'answered',
    'no_answer', 'busy', 'declined', 'invalid_destination', 'failed', 'canceled', 'outcome_unknown'
  )),
  CONSTRAINT call_outbound_dial_attempts_numbers_chk CHECK (
    destination_number ~ '^\+[1-9][0-9]{6,14}$' AND caller_number ~ '^\+[1-9][0-9]{6,14}$'
  ),
  CONSTRAINT call_outbound_dial_attempts_identity_chk
    CHECK (participant_identity ~ '^acalys-dial-[A-Za-z0-9_-]{1,120}$'),
  CONSTRAINT call_outbound_dial_attempts_limits_chk CHECK (
    ringing_timeout_seconds BETWEEN 5 AND 120 AND max_call_duration_seconds BETWEEN 1 AND 86400
  ),
  CONSTRAINT call_outbound_dial_attempts_failure_code_chk
    CHECK (failure_code IS NULL OR failure_code ~ '^[a-z][a-z0-9_:]{0,127}$'),
  CONSTRAINT call_outbound_dial_attempts_sip_status_chk
    CHECK (sip_status_code IS NULL OR sip_status_code BETWEEN 100 AND 699),
  -- Each state carries exactly the evidence that makes it true.
  CONSTRAINT call_outbound_dial_attempts_evidence_chk CHECK (
    (state = 'awaiting_runtime' AND dial_requested_at IS NULL AND answered_at IS NULL AND settled_at IS NULL)
    OR (state = 'dialing' AND dial_requested_at IS NOT NULL AND answered_at IS NULL AND settled_at IS NULL)
    OR (state = 'answered' AND dial_requested_at IS NOT NULL AND answered_at IS NOT NULL AND settled_at IS NOT NULL)
    OR (state IN ('no_answer', 'busy', 'declined', 'invalid_destination', 'failed', 'outcome_unknown')
        AND dial_requested_at IS NOT NULL AND answered_at IS NULL AND settled_at IS NOT NULL)
    OR (state = 'canceled' AND answered_at IS NULL AND settled_at IS NOT NULL)
  )
);

-- At most one dial per Call, and one participant identity per dial, ever.
CREATE UNIQUE INDEX call_outbound_dial_attempts_call_uidx ON call_outbound_dial_attempts (call_id);
CREATE UNIQUE INDEX call_outbound_dial_attempts_identity_uidx ON call_outbound_dial_attempts (participant_identity);
CREATE INDEX call_outbound_dial_attempts_binding_idx
  ON call_outbound_dial_attempts (outbound_trunk_binding_id)
  WHERE state IN ('awaiting_runtime', 'dialing', 'answered');

CREATE OR REPLACE FUNCTION guard_call_outbound_dial_attempt() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  legal jsonb := '{
    "awaiting_runtime": ["dialing", "canceled", "failed"],
    "dialing": ["answered", "no_answer", "busy", "declined", "invalid_destination", "failed", "canceled", "outcome_unknown"]
  }';
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.call_id IS DISTINCT FROM OLD.call_id
     OR NEW.runtime_session_id IS DISTINCT FROM OLD.runtime_session_id
     OR NEW.outbound_trunk_binding_id IS DISTINCT FROM OLD.outbound_trunk_binding_id
     OR NEW.livekit_trunk_id IS DISTINCT FROM OLD.livekit_trunk_id
     OR NEW.destination_number IS DISTINCT FROM OLD.destination_number
     OR NEW.caller_number IS DISTINCT FROM OLD.caller_number
     OR NEW.participant_identity IS DISTINCT FROM OLD.participant_identity
     OR NEW.ringing_timeout_seconds IS DISTINCT FROM OLD.ringing_timeout_seconds
     OR NEW.max_call_duration_seconds IS DISTINCT FROM OLD.max_call_duration_seconds
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'outbound dial attempt identity is frozen' USING ERRCODE = '23514';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state
     AND NOT COALESCE((legal -> OLD.state) ? NEW.state, false) THEN
    RAISE EXCEPTION 'illegal outbound dial transition % -> %', OLD.state, NEW.state USING ERRCODE = '23514';
  END IF;
  -- A settled attempt keeps its evidence; only provider correlation ids may still arrive.
  IF OLD.state NOT IN ('awaiting_runtime', 'dialing') AND (
       NEW.sip_status_code IS DISTINCT FROM OLD.sip_status_code
       OR NEW.failure_code IS DISTINCT FROM OLD.failure_code
       OR NEW.dial_requested_at IS DISTINCT FROM OLD.dial_requested_at
       OR NEW.answered_at IS DISTINCT FROM OLD.answered_at
       OR NEW.settled_at IS DISTINCT FROM OLD.settled_at
     ) THEN
    RAISE EXCEPTION 'settled outbound dial attempt is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER call_outbound_dial_attempts_guard_trigger
BEFORE UPDATE ON call_outbound_dial_attempts
FOR EACH ROW EXECUTE FUNCTION guard_call_outbound_dial_attempt();

-- A trunk binding carrying a live outbound Call cannot be torn down underneath it.
CREATE OR REPLACE FUNCTION guard_outbound_trunk_binding_live_calls() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM call_outbound_dial_attempts attempt
      JOIN calls call ON call.org_id = attempt.org_id AND call.id = attempt.call_id
     WHERE attempt.outbound_trunk_binding_id = OLD.id
       AND call.status <> 'ended'
  ) THEN
    RAISE EXCEPTION 'outbound trunk binding still carries a live Call' USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER telephony_outbound_trunk_bindings_live_call_trigger
BEFORE UPDATE ON telephony_outbound_trunk_bindings
FOR EACH ROW EXECUTE FUNCTION guard_outbound_trunk_binding_live_calls();

-- A Call that ends before its dial settled -- cancelled while queued or while ringing -- settles
-- the dial as `canceled` in the same transaction. The worker's own report, if it arrives later,
-- is scoped to `dialing` and therefore cannot overwrite this verdict.
CREATE OR REPLACE FUNCTION settle_outbound_dial_on_call_end() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'ended' AND OLD.status IS DISTINCT FROM 'ended' THEN
    UPDATE call_outbound_dial_attempts
       SET state = 'canceled', settled_at = clock_timestamp(), updated_at = clock_timestamp()
     WHERE org_id = NEW.org_id AND call_id = NEW.id AND state IN ('awaiting_runtime', 'dialing');
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER calls_settle_outbound_dial_trigger
AFTER UPDATE OF status ON calls
FOR EACH ROW EXECUTE FUNCTION settle_outbound_dial_on_call_end();

COMMENT ON TABLE call_outbound_dial_attempts IS
  'At most one PSTN dial per outbound Call: frozen trunk, caller ID, destination and deterministic participant identity; intent committed before the provider is asked; never re-dialed on an ambiguous outcome.';
