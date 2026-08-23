-- Phase 2: generic durable job engine, reused by future asynchronous work (file processing,
-- campaigns, evals, simulations, structured outputs, analytics exports). Deliberately narrower
-- than the Call dispatcher: no capacity/schedule-window concepts belong at this generic layer.
-- Lifecycle: pending -> leased -> (retry_wait -> leased)* -> succeeded | dead_letter | cancelled.

CREATE TYPE durable_job_state AS ENUM ('pending', 'leased', 'retry_wait', 'succeeded', 'dead_letter', 'cancelled');

CREATE TABLE durable_jobs (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (length(kind) BETWEEN 1 AND 128),
  payload jsonb NOT NULL,
  state durable_job_state NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 100),
  next_eligible_at timestamptz NOT NULL DEFAULT now(),
  worker_id text,
  lease_token_hash text,
  lease_expires_at timestamptz,
  last_error_code text,
  last_error_message text,
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CONSTRAINT durable_jobs_lease_shape_chk CHECK (
    (state = 'leased' AND worker_id IS NOT NULL AND lease_token_hash IS NOT NULL AND lease_expires_at IS NOT NULL)
    OR
    (state <> 'leased' AND worker_id IS NULL AND lease_token_hash IS NULL AND lease_expires_at IS NULL)
  ),
  CONSTRAINT durable_jobs_terminal_shape_chk CHECK (
    (state IN ('succeeded', 'dead_letter', 'cancelled')) = (completed_at IS NOT NULL)
  )
);

CREATE INDEX durable_jobs_claim_idx ON durable_jobs(kind, state, next_eligible_at, id) WHERE state IN ('pending', 'retry_wait');
CREATE INDEX durable_jobs_lease_recovery_idx ON durable_jobs(lease_expires_at) WHERE state = 'leased';
CREATE INDEX durable_jobs_org_kind_idx ON durable_jobs(org_id, kind, created_at DESC);

CREATE OR REPLACE FUNCTION enforce_durable_job_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.id IS DISTINCT FROM NEW.id
      OR OLD.org_id IS DISTINCT FROM NEW.org_id
      OR OLD.kind IS DISTINCT FROM NEW.kind
      OR OLD.created_at IS DISTINCT FROM NEW.created_at
    THEN
      RAISE EXCEPTION 'durable job identity is immutable' USING ERRCODE = '23514';
    END IF;
    IF NEW.attempts < OLD.attempts THEN
      RAISE EXCEPTION 'durable job attempts cannot decrease' USING ERRCODE = '23514';
    END IF;
    IF OLD.state IN ('succeeded', 'dead_letter', 'cancelled') AND NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'terminal durable jobs are immutable' USING ERRCODE = '23514';
    END IF;
    IF NEW.state IS DISTINCT FROM OLD.state AND NOT (
      (OLD.state = 'pending' AND NEW.state IN ('leased', 'cancelled', 'dead_letter'))
      OR (OLD.state = 'leased' AND NEW.state IN ('retry_wait', 'succeeded', 'dead_letter', 'cancelled'))
      OR (OLD.state = 'retry_wait' AND NEW.state IN ('leased', 'cancelled', 'dead_letter'))
    ) THEN
      RAISE EXCEPTION 'invalid durable job state transition % -> %', OLD.state, NEW.state USING ERRCODE = '23514';
    END IF;
    -- Ownership identity is immutable while a claim remains current: only the claiming
    -- transaction ever writes worker_id/lease_token_hash, and only once. A row leaving 'leased'
    -- legitimately clears them (see the lease-shape check), so this only guards forged
    -- substitution while the row still claims to be actively leased.
    IF OLD.state = 'leased' AND NEW.state = 'leased' AND (
      OLD.worker_id IS DISTINCT FROM NEW.worker_id
      OR OLD.lease_token_hash IS DISTINCT FROM NEW.lease_token_hash
    ) THEN
      RAISE EXCEPTION 'durable job lease ownership identity is immutable while leased' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER durable_jobs_transition_trigger
BEFORE UPDATE ON durable_jobs
FOR EACH ROW EXECUTE FUNCTION enforce_durable_job_transition();

-- PostgreSQL time is authoritative for lease-expiry decisions, matching the Call dispatcher's
-- proven pattern: an expired lease can never be renewed, checked against the row-lock-time clock.
-- Only guards a genuine renewal (the row still claims 'leased' afterward) -- a state transition
-- that clears the lease on its way out of 'leased' (release/recovery/completion) is not a
-- renewal and must remain legal even after expiry.
CREATE OR REPLACE FUNCTION enforce_durable_job_lease_renewal() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  authority_now timestamptz := clock_timestamp();
BEGIN
  IF NEW.state = 'leased'
    AND NEW.lease_expires_at IS DISTINCT FROM OLD.lease_expires_at
    AND OLD.lease_expires_at IS NOT NULL
    AND OLD.lease_expires_at <= authority_now
  THEN
    RAISE EXCEPTION 'an expired durable job lease cannot be renewed'
      USING ERRCODE = '23514', CONSTRAINT = 'durable_jobs_expired_lease_renewal_chk';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER durable_jobs_lease_renewal_trigger
BEFORE UPDATE OF lease_expires_at ON durable_jobs
FOR EACH ROW EXECUTE FUNCTION enforce_durable_job_lease_renewal();
