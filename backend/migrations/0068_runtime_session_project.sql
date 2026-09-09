-- ---------------------------------------------------------------------------
-- Round 5b -- which LiveKit project a runtime session's room lives in
-- ---------------------------------------------------------------------------
--
-- The room address was previously only half durable. `provider` and `provider_room_name` were
-- stored, but the SERVER the room exists on came from process configuration at read time --
-- fine while every organization shared one project, and wrong the moment one brings its own.
--
-- Freezing it matters for the same reason the Call's provider accounts are frozen: a session
-- outlives the request that created it. A worker reconnecting, a browser re-fetching its
-- connection details, or a dispatcher retrying must all reach the SAME room. Reading current
-- configuration instead would send a reconnect to a different project, where the room does not
-- exist -- and the symptom would be a participant that simply never arrives.

ALTER TABLE runtime_sessions
  ADD COLUMN provider_server_url text;

COMMENT ON COLUMN runtime_sessions.provider_server_url IS
  'The LiveKit project this session''s room was created in, frozen at provisioning. NULL means a session created before organizations could bring their own project: it lives in the deployment''s configured project.';

-- ---------------------------------------------------------------------------
-- Immutable once written
-- ---------------------------------------------------------------------------
--
-- A room cannot move between projects. Permitting an update would let a later write point a
-- live session at a server its room was never created on, and every reconnect after that would
-- silently fail to find it.
--
-- NULL -> a value is allowed exactly once, so a session created before this column existed can
-- be pinned by the first write that knows its project. Value -> different value never is.
CREATE OR REPLACE FUNCTION reject_runtime_session_project_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.provider_server_url IS NOT NULL
     AND NEW.provider_server_url IS DISTINCT FROM OLD.provider_server_url THEN
    RAISE EXCEPTION 'runtime session provider_server_url is immutable once set'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER runtime_sessions_project_immutable_trigger
  BEFORE UPDATE ON runtime_sessions
  FOR EACH ROW EXECUTE FUNCTION reject_runtime_session_project_change();
