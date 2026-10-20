-- A failed media execution is stronger history than the generic fact that its parent Call
-- ended. The Call-end trigger used to rewrite `failed` sessions to `ended`, erasing the durable
-- provider/runtime failure code that had just been committed. Leave both terminal states alone;
-- only a still-live session needs to be converged when some other authority ends the Call.

CREATE OR REPLACE FUNCTION end_runtime_session_with_call() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'ended' AND OLD.status <> 'ended' THEN
    UPDATE runtime_sessions
    SET state = 'ended',
        provision_lease_token_hash = NULL,
        provision_lease_expires_at = NULL,
        execution_lease_token_hash = NULL,
        execution_lease_expires_at = NULL,
        failed_at = NULL,
        failure_code = NULL,
        failure_message = NULL,
        ended_at = NEW.ended_at,
        ended_reason = left('call_ended:' || NEW.ended_reason, 256),
        updated_at = NEW.ended_at
    WHERE call_id = NEW.id AND state NOT IN ('ended', 'failed');
  END IF;
  RETURN NEW;
END $$;
