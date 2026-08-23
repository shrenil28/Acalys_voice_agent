-- Phase 1B.2.2: make the committed dispatch acknowledgement payload immutable.

ALTER TABLE call_dispatch_attempts
  ADD CONSTRAINT call_dispatch_attempts_provider_dispatch_id_chk
  CHECK (
    provider_dispatch_id IS NULL
    OR (
      length(provider_dispatch_id) BETWEEN 1 AND 512
      AND provider_dispatch_id !~ '[[:cntrl:]]'
    )
  );

ALTER TABLE call_dispatch_attempts
  ADD CONSTRAINT call_dispatch_attempts_ack_shape_chk
  CHECK (
    (state <> 'leased' OR (provider_dispatch_id IS NULL AND dispatched_at IS NULL))
    AND (state <> 'dispatched' OR dispatched_at IS NOT NULL)
    AND (provider_dispatch_id IS NULL OR dispatched_at IS NOT NULL)
  );

ALTER TABLE call_dispatch_jobs
  ADD CONSTRAINT call_dispatch_jobs_ack_shape_chk
  CHECK (
    (state <> 'leased' OR dispatched_at IS NULL)
    AND (state <> 'dispatched' OR dispatched_at IS NOT NULL)
  );

CREATE OR REPLACE FUNCTION enforce_dispatch_ack_attempt_authority() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.provider_dispatch_id IS DISTINCT FROM OLD.provider_dispatch_id
    OR NEW.dispatched_at IS DISTINCT FROM OLD.dispatched_at
  THEN
    IF NOT (
      OLD.state = 'leased'
      AND NEW.state = 'dispatched'
      AND OLD.provider_dispatch_id IS NULL
      AND OLD.dispatched_at IS NULL
      AND NEW.dispatched_at IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'dispatch acknowledgement identity is immutable after first commit' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER call_dispatch_attempts_ack_authority_trigger
BEFORE UPDATE ON call_dispatch_attempts
FOR EACH ROW EXECUTE FUNCTION enforce_dispatch_ack_attempt_authority();

CREATE OR REPLACE FUNCTION enforce_dispatch_ack_job_authority() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.dispatched_at IS DISTINCT FROM OLD.dispatched_at THEN
    IF NOT (
      OLD.state = 'leased'
      AND NEW.state = 'dispatched'
      AND OLD.dispatched_at IS NULL
      AND NEW.dispatched_at IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'dispatch acknowledgement timestamp is immutable after first commit' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER call_dispatch_jobs_ack_authority_trigger
BEFORE UPDATE ON call_dispatch_jobs
FOR EACH ROW EXECUTE FUNCTION enforce_dispatch_ack_job_authority();
