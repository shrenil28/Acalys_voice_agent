-- T5 hangup: releasing an ended Call's media, durably.
--
-- Ending a Call must hang up its media. Until now nothing did: when the Assistant ended a phone
-- Call (endCall, voicemail, a maximum duration), the worker left the LiveKit room but the
-- caller's SIP leg stayed in it, hearing silence while the carrier kept billing, until the
-- caller hung up themselves. The same was true of a live Call ended from the dashboard.
--
-- A release deletes the Call's room (and its agent dispatch) in the project the room was created
-- in; deleting the room disconnects every participant, which sends the SIP BYE. It is recorded
-- here because it must survive the worker that ends the Call: the worker releases immediately,
-- and a sweep retries whatever that missed. `runtime_sessions` cannot carry this state -- an
-- ended session is immutable by design.
CREATE TABLE runtime_media_releases (
  runtime_session_id text PRIMARY KEY REFERENCES runtime_sessions(id) ON DELETE CASCADE,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  call_id text NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'released', 'abandoned')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz,
  released_at timestamptz,
  failure_code text CHECK (failure_code IS NULL OR failure_code IN ('provider_error', 'session_not_terminal')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT runtime_media_releases_shape_chk CHECK (
    (state = 'pending' AND released_at IS NULL)
    OR (state = 'released' AND released_at IS NOT NULL AND next_attempt_at IS NULL)
    OR (state = 'abandoned' AND released_at IS NULL AND next_attempt_at IS NULL AND failure_code IS NOT NULL)
  )
);

CREATE INDEX runtime_media_releases_due_idx ON runtime_media_releases (next_attempt_at) WHERE state = 'pending';

-- A settled release is final.
CREATE FUNCTION enforce_runtime_media_release_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.runtime_session_id IS DISTINCT FROM OLD.runtime_session_id
    OR NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.call_id IS DISTINCT FROM OLD.call_id THEN
    RAISE EXCEPTION 'runtime media release identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.state <> 'pending' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'a settled runtime media release is final' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER runtime_media_releases_history_trigger
  BEFORE UPDATE ON runtime_media_releases
  FOR EACH ROW EXECUTE FUNCTION enforce_runtime_media_release_history();
