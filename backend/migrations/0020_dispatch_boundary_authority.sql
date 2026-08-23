-- Phase 1B.2.2: a provider-acknowledged dispatch has crossed the execution
-- boundary. Failure handling must not release its runtime capacity or schedule
-- another attempt while the acknowledged provider execution may still exist.

CREATE OR REPLACE FUNCTION enforce_dispatch_attempt_boundary_authority()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.state = 'dispatched'
    AND NEW.state IN ('retry_wait', 'dead_letter')
  THEN
    RAISE EXCEPTION 'dispatched attempt cannot return to failure retry authority'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END
$$;

CREATE TRIGGER call_dispatch_attempts_boundary_authority_trigger
BEFORE UPDATE OF state ON call_dispatch_attempts
FOR EACH ROW
EXECUTE FUNCTION enforce_dispatch_attempt_boundary_authority();

CREATE OR REPLACE FUNCTION enforce_dispatch_job_boundary_authority()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.state = 'dispatched'
    AND NEW.state IN ('retry_wait', 'dead_letter')
  THEN
    RAISE EXCEPTION 'dispatched job cannot return to failure retry authority'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END
$$;

CREATE TRIGGER call_dispatch_jobs_boundary_authority_trigger
BEFORE UPDATE OF state ON call_dispatch_jobs
FOR EACH ROW
EXECUTE FUNCTION enforce_dispatch_job_boundary_authority();
