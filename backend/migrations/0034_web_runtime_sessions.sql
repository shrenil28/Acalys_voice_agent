-- Phase 3C.1: durable admission and room identity for one Assistant-backed web Call.
-- Provider credentials and participant tokens are deliberately not persisted.

CREATE TYPE runtime_session_state AS ENUM ('provisioning', 'ready', 'active', 'failed', 'ended');

CREATE TABLE runtime_sessions (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  call_id text NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  assistant_version_id text NOT NULL REFERENCES assistant_versions(id) ON DELETE RESTRICT,
  provider text NOT NULL,
  provider_room_name text NOT NULL,
  state runtime_session_state NOT NULL,
  provision_attempt integer NOT NULL DEFAULT 1,
  provision_lease_token_hash text,
  provision_lease_expires_at timestamptz,
  ready_at timestamptz,
  active_at timestamptz,
  failed_at timestamptz,
  failure_code text,
  failure_message text,
  ended_at timestamptz,
  ended_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT runtime_sessions_call_uidx UNIQUE (call_id),
  CONSTRAINT runtime_sessions_provider_room_uidx UNIQUE (provider, provider_room_name),
  CONSTRAINT runtime_sessions_id_shape_chk CHECK (id ~ '^rts_[0-9a-hjkmnp-tv-z]{26}$'),
  CONSTRAINT runtime_sessions_provider_chk CHECK (provider = 'livekit'),
  CONSTRAINT runtime_sessions_room_shape_chk CHECK (provider_room_name ~ '^rts_[0-9a-hjkmnp-tv-z]{26}$'),
  CONSTRAINT runtime_sessions_room_identity_chk CHECK (provider_room_name = id),
  CONSTRAINT runtime_sessions_attempt_chk CHECK (provision_attempt >= 1 AND provision_attempt <= 100),
  CONSTRAINT runtime_sessions_lease_hash_shape_chk CHECK (provision_lease_token_hash IS NULL OR provision_lease_token_hash ~ '^[A-Za-z0-9_-]{43}$'),
  CONSTRAINT runtime_sessions_failure_length_chk CHECK (
    (failure_code IS NULL OR (char_length(failure_code) BETWEEN 1 AND 128))
    AND (failure_message IS NULL OR char_length(failure_message) <= 1000)
  ),
  CONSTRAINT runtime_sessions_ended_reason_length_chk CHECK (ended_reason IS NULL OR char_length(ended_reason) <= 256),
  CONSTRAINT runtime_sessions_timestamp_order_chk CHECK (
    updated_at >= created_at
    AND (provision_lease_expires_at IS NULL OR provision_lease_expires_at > updated_at)
    AND (ready_at IS NULL OR ready_at >= created_at)
    AND (active_at IS NULL OR (ready_at IS NOT NULL AND active_at >= ready_at))
    AND (failed_at IS NULL OR failed_at >= created_at)
    AND (ended_at IS NULL OR ended_at >= created_at)
  ),
  CONSTRAINT runtime_sessions_state_shape_chk CHECK (
    (state = 'provisioning' AND provision_lease_token_hash IS NOT NULL AND provision_lease_expires_at IS NOT NULL AND ready_at IS NULL AND active_at IS NULL AND failed_at IS NULL AND failure_code IS NULL AND failure_message IS NULL AND ended_at IS NULL AND ended_reason IS NULL)
    OR (state = 'ready' AND provision_lease_token_hash IS NULL AND provision_lease_expires_at IS NULL AND ready_at IS NOT NULL AND active_at IS NULL AND failed_at IS NULL AND failure_code IS NULL AND failure_message IS NULL AND ended_at IS NULL AND ended_reason IS NULL)
    OR (state = 'active' AND provision_lease_token_hash IS NULL AND provision_lease_expires_at IS NULL AND ready_at IS NOT NULL AND active_at IS NOT NULL AND failed_at IS NULL AND failure_code IS NULL AND failure_message IS NULL AND ended_at IS NULL AND ended_reason IS NULL)
    OR (state = 'failed' AND provision_lease_token_hash IS NULL AND provision_lease_expires_at IS NULL AND failed_at IS NOT NULL AND failure_code IS NOT NULL AND failure_message IS NOT NULL AND ended_at IS NULL AND ended_reason IS NULL)
    OR (state = 'ended' AND provision_lease_token_hash IS NULL AND provision_lease_expires_at IS NULL AND failed_at IS NULL AND failure_code IS NULL AND failure_message IS NULL AND ended_at IS NOT NULL AND ended_reason IS NOT NULL)
  )
);

CREATE INDEX runtime_sessions_org_call_idx ON runtime_sessions(org_id, call_id);
CREATE INDEX runtime_sessions_state_updated_idx ON runtime_sessions(state, updated_at);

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

  IF parent_org IS NULL OR parent_org <> NEW.org_id OR parent_type <> 'webCall' THEN
    RAISE EXCEPTION 'runtime session must belong to an organization-owned web Call' USING ERRCODE = '23514';
  END IF;
  IF parent_status = 'ended' AND NOT (TG_OP = 'UPDATE' AND NEW.state = 'ended') THEN
    RAISE EXCEPTION 'runtime session cannot be admitted for an ended Call' USING ERRCODE = '23514';
  END IF;
  IF parent_version IS NULL OR parent_version <> NEW.assistant_version_id THEN
    RAISE EXCEPTION 'runtime session must execute the Call resolved Assistant version' USING ERRCODE = '23514';
  END IF;

  SELECT assistant_version_id INTO resolution_version
  FROM call_runtime_resolutions
  WHERE call_id = NEW.call_id AND org_id = NEW.org_id;
  IF resolution_version IS NULL OR resolution_version <> NEW.assistant_version_id THEN
    RAISE EXCEPTION 'runtime session requires the exact durable Call runtime resolution' USING ERRCODE = '23514';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
      OR NEW.org_id IS DISTINCT FROM OLD.org_id
      OR NEW.call_id IS DISTINCT FROM OLD.call_id
      OR NEW.assistant_version_id IS DISTINCT FROM OLD.assistant_version_id
      OR NEW.provider IS DISTINCT FROM OLD.provider
      OR NEW.provider_room_name IS DISTINCT FROM OLD.provider_room_name
      OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'runtime session execution identity is immutable' USING ERRCODE = '23514';
    END IF;
    IF NEW.updated_at < OLD.updated_at THEN
      RAISE EXCEPTION 'runtime session update time cannot move backwards' USING ERRCODE = '23514';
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

CREATE TRIGGER runtime_sessions_identity_state_trigger
BEFORE INSERT OR UPDATE ON runtime_sessions
FOR EACH ROW EXECUTE FUNCTION enforce_runtime_session_identity_and_state();

CREATE OR REPLACE FUNCTION prevent_runtime_session_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'runtime sessions are durable execution history and cannot be deleted' USING ERRCODE = '23514';
END $$;

CREATE TRIGGER runtime_sessions_no_delete_trigger
BEFORE DELETE ON runtime_sessions
FOR EACH ROW EXECUTE FUNCTION prevent_runtime_session_delete();

CREATE OR REPLACE FUNCTION end_runtime_session_with_call() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'ended' AND OLD.status <> 'ended' THEN
    UPDATE runtime_sessions
    SET state = 'ended',
        provision_lease_token_hash = NULL,
        provision_lease_expires_at = NULL,
        failed_at = NULL,
        failure_code = NULL,
        failure_message = NULL,
        ended_at = NEW.ended_at,
        ended_reason = left('call_ended:' || NEW.ended_reason, 256),
        updated_at = NEW.ended_at
    WHERE call_id = NEW.id AND state <> 'ended';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER calls_end_runtime_session_trigger
AFTER UPDATE OF status ON calls
FOR EACH ROW EXECUTE FUNCTION end_runtime_session_with_call();
