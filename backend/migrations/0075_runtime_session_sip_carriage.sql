-- ---------------------------------------------------------------------------
-- Phase 3B.4B -- a runtime session carried by SIP
-- ---------------------------------------------------------------------------
--
-- `runtime_sessions` was built for web Calls, and three of its invariants say so. Each is
-- correct for the case it was written for, and each has to be re-stated rather than removed:
-- a phone call is a second shape of the same thing, not an exception to it.
--
--   1. The room name had to BE the session id. For a SIP call it cannot: the room name travels
--      as the SIP destination username, which LiveKit documents as alphanumerics and dashes,
--      and `rts_01j...` carries an underscore.
--   2. `provisioning` required a provisioning lease. For a SIP call there is no provisioner to
--      hold one -- LiveKit's long-lived dispatch rule creates the room when the caller's INVITE
--      arrives, and the only Acalys writer is the webhook, already serialised by the one-session
--      -per-Call unique index.
--   3. The parent Call had to be a `webCall`. That was the honest statement of what the runtime
--      could execute at the time; it is now also true of an `inboundPhoneCall`.
--
-- The replacements are not weaker. Each becomes a CASE on `sip_binding_id`, so both shapes are
-- constrained and neither can borrow the other's rules.

-- ---------------------------------------------------------------------------
-- Room identity: derived, never arbitrary -- but derived differently
-- ---------------------------------------------------------------------------
--
-- A web session's room is its own id. A SIP session's room is an opaque token, and the shape
-- required here is what makes "no caller identity in a room name" a database fact rather than a
-- convention: a phone number, an email address, an Assistant name and an Acalys id all fail
-- this pattern. Room names reach LiveKit's logs and traces, so that is worth a constraint.
ALTER TABLE runtime_sessions DROP CONSTRAINT runtime_sessions_room_shape_chk;
ALTER TABLE runtime_sessions DROP CONSTRAINT runtime_sessions_room_identity_chk;

ALTER TABLE runtime_sessions
  ADD CONSTRAINT runtime_sessions_room_identity_chk CHECK (
    CASE WHEN sip_binding_id IS NULL
      -- Unchanged for a web session: the id is already shape-checked, and equality carries the
      -- rest.
      THEN provider_room_name = id
      ELSE provider_room_name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    END
  );

-- ---------------------------------------------------------------------------
-- A provisioning lease exists only where something is provisioning
-- ---------------------------------------------------------------------------
--
-- Rewritten in full rather than patched, because a CHECK is one expression and half of it
-- cannot be replaced. Every arm below is the original; only `provisioning` changed, and it
-- changed in both directions: a web session must still carry a lease, and a SIP session must
-- NOT -- a lease nobody holds would make an unowned row look owned to the recovery path.
ALTER TABLE runtime_sessions DROP CONSTRAINT runtime_sessions_state_shape_chk;

ALTER TABLE runtime_sessions
  ADD CONSTRAINT runtime_sessions_state_shape_chk CHECK (
    (state = 'provisioning'
      AND (CASE WHEN sip_binding_id IS NULL
             THEN provision_lease_token_hash IS NOT NULL AND provision_lease_expires_at IS NOT NULL
             ELSE provision_lease_token_hash IS NULL AND provision_lease_expires_at IS NULL
           END)
      AND ready_at IS NULL AND active_at IS NULL AND failed_at IS NULL
      AND failure_code IS NULL AND failure_message IS NULL
      AND ended_at IS NULL AND ended_reason IS NULL)
    OR (state = 'ready' AND provision_lease_token_hash IS NULL AND provision_lease_expires_at IS NULL AND ready_at IS NOT NULL AND active_at IS NULL AND failed_at IS NULL AND failure_code IS NULL AND failure_message IS NULL AND ended_at IS NULL AND ended_reason IS NULL)
    OR (state = 'active' AND provision_lease_token_hash IS NULL AND provision_lease_expires_at IS NULL AND ready_at IS NOT NULL AND active_at IS NOT NULL AND failed_at IS NULL AND failure_code IS NULL AND failure_message IS NULL AND ended_at IS NULL AND ended_reason IS NULL)
    OR (state = 'failed' AND provision_lease_token_hash IS NULL AND provision_lease_expires_at IS NULL AND failed_at IS NOT NULL AND failure_code IS NOT NULL AND failure_message IS NOT NULL AND ended_at IS NULL AND ended_reason IS NULL)
    OR (state = 'ended' AND provision_lease_token_hash IS NULL AND provision_lease_expires_at IS NULL AND failed_at IS NULL AND failure_code IS NULL AND failure_message IS NULL AND ended_at IS NOT NULL AND ended_reason IS NOT NULL)
  );

-- ---------------------------------------------------------------------------
-- Which Call shape a session may execute
-- ---------------------------------------------------------------------------
--
-- `sip_binding_id` is the discriminator, and it is checked in BOTH directions. A session with a
-- binding must belong to an inbound phone Call; a session without one must belong to a web
-- Call. Neither can be created for the other, so a phone Call cannot acquire a web session's
-- provisioning path and a web Call cannot be handed a SIP room.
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
  IF NEW.sip_binding_id IS NULL AND parent_type <> 'webCall' THEN
    RAISE EXCEPTION 'runtime session without a SIP binding must belong to a web Call' USING ERRCODE = '23514';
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

COMMENT ON COLUMN runtime_sessions.sip_binding_id IS
  'The LiveKit SIP binding that carried this call''s media, frozen at answer time and immutable. NULL for a web Call, which never touches SIP.';
