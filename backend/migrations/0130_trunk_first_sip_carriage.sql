-- T6: trunk-first SIP carriage -- a call admitted after it reached LiveKit, not before.
--
-- Every carrier so far is told, per call, where to send the caller: Acalys freezes a random
-- room token, and the carrier dials `sip:<token>@<livekit>`. Exotel cannot be told that. Its
-- inbound path is a static flow (Connect applet `sip:<trunk_sid>`) and a fixed destination URI
-- on the trunk, which refuses a user part; its webhooks carry no signature. That is also how
-- every Voice AI platform Exotel documents is connected, and how a customer's own PBX will be.
--
-- So for these carriers LiveKit receives the INVITE on an address-trusted trunk, a callee rule
-- with a fixed prefix and a random suffix makes the room, and Acalys admits the call from the
-- SIP participant it reads back from LiveKit -- while it is still ringing, before anything
-- answers it. The room is LiveKit's name, not Acalys' token, and the session must record which
-- of the two shapes it is.
--
-- `sip_carriage` says so, on every SIP session and on no web or outbound one:
--   room_token   the room is the UUID Acalys froze before the carrier was answered (unchanged)
--   trunk_first  the room is the one LiveKit's trunk-first rule made: `acalys-tf-` + the dialled
--                number as the carrier sent it + LiveKit's random suffix
--
-- The UUID rule existed to keep caller identity out of room names, which reach LiveKit's logs.
-- A trunk-first room carries the DIALLED number -- the organization's own published number --
-- never the caller's (that would be LiveKit's `individual` rule, which Acalys never uses). It is
-- held to a bounded shape of its own rather than left free text.
ALTER TABLE runtime_sessions ADD COLUMN sip_carriage text;

UPDATE runtime_sessions SET sip_carriage = 'room_token' WHERE sip_binding_id IS NOT NULL;

ALTER TABLE runtime_sessions
  ADD CONSTRAINT runtime_sessions_sip_carriage_chk CHECK (
    (sip_binding_id IS NULL AND sip_carriage IS NULL)
    OR (sip_binding_id IS NOT NULL AND sip_carriage IN ('room_token', 'trunk_first'))
  );

ALTER TABLE runtime_sessions DROP CONSTRAINT runtime_sessions_room_identity_chk;

ALTER TABLE runtime_sessions
  ADD CONSTRAINT runtime_sessions_room_identity_chk CHECK (
    CASE
      WHEN sip_binding_id IS NULL
        THEN provider_room_name = id
      WHEN sip_carriage = 'trunk_first'
        THEN provider_room_name ~ '^acalys-tf-[A-Za-z0-9+._-]{1,120}$'
      ELSE provider_room_name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    END
  );

-- How a call was carried is part of its identity, like its room and binding: a session cannot
-- be re-labelled into the other shape to escape that shape's room rule.
CREATE OR REPLACE FUNCTION guard_runtime_session_sip_carriage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.sip_carriage IS DISTINCT FROM OLD.sip_carriage THEN
    RAISE EXCEPTION 'runtime session SIP carriage is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER runtime_sessions_sip_carriage_guard_trigger
BEFORE UPDATE ON runtime_sessions
FOR EACH ROW EXECUTE FUNCTION guard_runtime_session_sip_carriage();

COMMENT ON COLUMN runtime_sessions.sip_carriage IS
  'How a SIP call reached its room: room_token (Acalys froze the room before the carrier answered) or trunk_first (admitted from the SIP participant LiveKit placed, while ringing). NULL for web and outbound sessions.';

-- ---------------------------------------------------------------------------
-- A caller ringing in a trunk-first room, waiting for Acalys to decide
-- ---------------------------------------------------------------------------
--
-- The runtime worker is the only component that learns such a room exists: LiveKit dispatches
-- it there when the caller's INVITE arrives. Admission belongs to the control plane (the same
-- ingress every carrier webhook uses), so the worker records the arrival here and the control
-- plane's admitter claims it, verifies the room against LiveKit's own server, and decides.
--
-- The row is a request, not evidence. Nothing in it is trusted: the admitter re-reads the SIP
-- participant from LiveKit and checks it was placed by this address trunk's own rule.
--
--   pending   -> admitting   claimed by an admitter, under a lease
--   admitting -> pending     deferred (a transient failure), to be claimed again
--   admitting -> admitted    admitted; the worker finds its session by the room
--   admitting -> refused     refused, and the caller's still-ringing leg ended
--   pending   -> refused     nobody decided before the caller could still be waiting
CREATE TABLE sip_trunk_first_arrivals (
  id text PRIMARY KEY,
  ip_trunk_id text NOT NULL REFERENCES livekit_sip_ip_trunks(id) ON DELETE RESTRICT,
  room_name text NOT NULL CHECK (room_name ~ '^acalys-tf-[A-Za-z0-9+._-]{1,120}$'),
  job_id text NOT NULL CHECK (length(job_id) BETWEEN 1 AND 256),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'admitting', 'admitted', 'refused')),
  outcome_code text CHECK (outcome_code IS NULL OR outcome_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  admission_id text REFERENCES inbound_call_admissions(id) ON DELETE RESTRICT,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 100),
  lease_expires_at timestamptz,
  received_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sip_trunk_first_arrivals_shape_chk CHECK (
    (state = 'pending' AND lease_expires_at IS NULL AND settled_at IS NULL AND admission_id IS NULL AND outcome_code IS NULL)
    OR (state = 'admitting' AND lease_expires_at IS NOT NULL AND settled_at IS NULL AND admission_id IS NULL AND outcome_code IS NULL)
    OR (state = 'admitted' AND lease_expires_at IS NULL AND settled_at IS NOT NULL AND admission_id IS NOT NULL AND outcome_code IS NULL)
    OR (state = 'refused' AND lease_expires_at IS NULL AND settled_at IS NOT NULL AND outcome_code IS NOT NULL)
  )
);

-- One arrival per room: a second job dispatched into the same room finds the first's decision.
CREATE UNIQUE INDEX sip_trunk_first_arrivals_room_uidx ON sip_trunk_first_arrivals (room_name);
CREATE INDEX sip_trunk_first_arrivals_open_idx
  ON sip_trunk_first_arrivals (received_at) WHERE state IN ('pending', 'admitting');

CREATE OR REPLACE FUNCTION enforce_sip_trunk_first_arrival() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  legal jsonb := '{
    "pending":   ["admitting", "refused"],
    "admitting": ["admitting", "pending", "admitted", "refused"]
  }'::jsonb;
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.ip_trunk_id IS DISTINCT FROM OLD.ip_trunk_id
     OR NEW.room_name IS DISTINCT FROM OLD.room_name OR NEW.job_id IS DISTINCT FROM OLD.job_id
     OR NEW.received_at IS DISTINCT FROM OLD.received_at THEN
    RAISE EXCEPTION 'trunk-first arrival identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF NOT (legal ? OLD.state) THEN
    RAISE EXCEPTION 'trunk-first arrival state % is terminal', OLD.state USING ERRCODE = '23514';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state AND NOT (legal -> OLD.state ? NEW.state) THEN
    RAISE EXCEPTION 'trunk-first arrival cannot move from % to %', OLD.state, NEW.state USING ERRCODE = '23514';
  END IF;
  IF NEW.attempts < OLD.attempts THEN
    RAISE EXCEPTION 'trunk-first arrival attempts never decrease' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER sip_trunk_first_arrivals_guard_trigger
BEFORE UPDATE ON sip_trunk_first_arrivals
FOR EACH ROW EXECUTE FUNCTION enforce_sip_trunk_first_arrival();

COMMENT ON TABLE sip_trunk_first_arrivals IS
  'Callers ringing in a trunk-first LiveKit room, recorded by the runtime worker and decided by the control plane after it re-reads the SIP participant from LiveKit.';
