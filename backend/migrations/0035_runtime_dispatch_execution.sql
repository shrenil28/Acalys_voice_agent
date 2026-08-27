-- Phase 3C.2: make durable Call dispatch the single authority for a web runtime and add
-- recoverable media-worker ownership. Provider credentials and plaintext lease tokens remain
-- process-only secrets.

ALTER TABLE runtime_sessions
  ADD COLUMN dispatch_idempotency_key text,
  ADD COLUMN provider_agent_dispatch_id text,
  ADD COLUMN execution_attempt integer NOT NULL DEFAULT 0,
  ADD COLUMN execution_worker_id text,
  ADD COLUMN execution_job_id text,
  ADD COLUMN execution_lease_token_hash text,
  ADD COLUMN execution_lease_expires_at timestamptz,
  ADD COLUMN execution_heartbeat_at timestamptz;

-- The key has always been a deterministic Call identity. Backfill without guessing provider
-- state; rows admitted before explicit agent dispatch are failed closed and may be reprovisioned.
UPDATE runtime_sessions
SET dispatch_idempotency_key = 'acalys-call-' || call_id;

UPDATE runtime_sessions
SET state = 'failed',
    provision_lease_token_hash = NULL,
    provision_lease_expires_at = NULL,
    failed_at = clock_timestamp(),
    failure_code = 'runtime_dispatch_upgrade_required',
    failure_message = 'Runtime admission predates durable agent dispatch and must be retried.',
    updated_at = clock_timestamp()
WHERE state IN ('provisioning', 'ready', 'active');

ALTER TABLE runtime_sessions
  ALTER COLUMN dispatch_idempotency_key SET NOT NULL,
  ADD CONSTRAINT runtime_sessions_dispatch_idempotency_uidx UNIQUE (dispatch_idempotency_key),
  ADD CONSTRAINT runtime_sessions_dispatch_idempotency_shape_chk CHECK (
    dispatch_idempotency_key = 'acalys-call-' || call_id
  ),
  ADD CONSTRAINT runtime_sessions_agent_dispatch_length_chk CHECK (
    provider_agent_dispatch_id IS NULL
    OR (char_length(provider_agent_dispatch_id) BETWEEN 1 AND 512 AND provider_agent_dispatch_id !~ '[[:cntrl:]]')
  ),
  ADD CONSTRAINT runtime_sessions_execution_attempt_chk CHECK (
    execution_attempt BETWEEN 0 AND 1000
  ),
  ADD CONSTRAINT runtime_sessions_execution_owner_shape_chk CHECK (
    (execution_worker_id IS NULL OR execution_worker_id ~ '^[A-Za-z0-9._:@/-]{1,128}$')
    AND (execution_job_id IS NULL OR (char_length(execution_job_id) BETWEEN 1 AND 512 AND execution_job_id !~ '[[:cntrl:]]'))
  ),
  ADD CONSTRAINT runtime_sessions_execution_lease_hash_shape_chk CHECK (
    execution_lease_token_hash IS NULL OR execution_lease_token_hash ~ '^[A-Za-z0-9_-]{43}$'
  ),
  ADD CONSTRAINT runtime_sessions_execution_timestamp_order_chk CHECK (
    (execution_heartbeat_at IS NULL OR execution_heartbeat_at >= created_at)
    AND (execution_lease_expires_at IS NULL OR (
      execution_heartbeat_at IS NOT NULL AND execution_lease_expires_at > execution_heartbeat_at
    ))
  ),
  ADD CONSTRAINT runtime_sessions_dispatch_execution_shape_chk CHECK (
    (
      state = 'provisioning'
      AND provider_agent_dispatch_id IS NULL
      AND execution_attempt = 0
      AND execution_worker_id IS NULL
      AND execution_job_id IS NULL
      AND execution_lease_token_hash IS NULL
      AND execution_lease_expires_at IS NULL
      AND execution_heartbeat_at IS NULL
    )
    OR (
      state = 'ready'
      AND provider_agent_dispatch_id IS NOT NULL
      AND execution_attempt = 0
      AND execution_worker_id IS NULL
      AND execution_job_id IS NULL
      AND execution_lease_token_hash IS NULL
      AND execution_lease_expires_at IS NULL
      AND execution_heartbeat_at IS NULL
    )
    OR (
      state = 'active'
      AND provider_agent_dispatch_id IS NOT NULL
      AND execution_attempt >= 1
      AND execution_worker_id IS NOT NULL
      AND execution_job_id IS NOT NULL
      AND execution_lease_token_hash IS NOT NULL
      AND execution_lease_expires_at IS NOT NULL
      AND execution_heartbeat_at IS NOT NULL
    )
    OR (
      state IN ('failed', 'ended')
      AND execution_lease_token_hash IS NULL
      AND execution_lease_expires_at IS NULL
    )
  );

CREATE INDEX runtime_sessions_execution_lease_idx
  ON runtime_sessions(execution_lease_expires_at)
  WHERE state = 'active';

CREATE OR REPLACE FUNCTION enforce_runtime_session_dispatch_execution() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.dispatch_idempotency_key IS DISTINCT FROM OLD.dispatch_idempotency_key THEN
      RAISE EXCEPTION 'runtime session dispatch idempotency identity is immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD.provider_agent_dispatch_id IS NOT NULL
      AND NEW.provider_agent_dispatch_id IS DISTINCT FROM OLD.provider_agent_dispatch_id THEN
      RAISE EXCEPTION 'runtime session provider agent dispatch identity is immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD.provider_agent_dispatch_id IS NULL AND NEW.provider_agent_dispatch_id IS NOT NULL
      AND NOT (OLD.state = 'provisioning' AND NEW.state = 'ready') THEN
      RAISE EXCEPTION 'runtime session provider agent dispatch identity is established only by provisioning completion' USING ERRCODE = '23514';
    END IF;
    IF NEW.execution_attempt < OLD.execution_attempt OR NEW.execution_attempt > OLD.execution_attempt + 1 THEN
      RAISE EXCEPTION 'runtime session execution attempt may advance only once' USING ERRCODE = '23514';
    END IF;
    IF NEW.execution_attempt = OLD.execution_attempt + 1 AND NOT (
      (OLD.state = 'ready' AND NEW.state = 'active' AND OLD.execution_attempt = 0)
      OR (
        OLD.state = 'active' AND NEW.state = 'active'
        AND OLD.execution_lease_expires_at <= clock_timestamp()
      )
    ) THEN
      RAISE EXCEPTION 'runtime session execution attempt advances only on initial claim or expired recovery' USING ERRCODE = '23514';
    END IF;
    IF OLD.state = 'active' AND NEW.state = 'active' AND NEW.execution_attempt = OLD.execution_attempt THEN
      IF NEW.execution_worker_id IS DISTINCT FROM OLD.execution_worker_id
        OR NEW.execution_job_id IS DISTINCT FROM OLD.execution_job_id
        OR NEW.execution_lease_token_hash IS DISTINCT FROM OLD.execution_lease_token_hash THEN
        RAISE EXCEPTION 'runtime session live execution ownership is immutable' USING ERRCODE = '23514';
      END IF;
      IF NEW.execution_heartbeat_at < OLD.execution_heartbeat_at
        OR NEW.execution_lease_expires_at < OLD.execution_lease_expires_at THEN
        RAISE EXCEPTION 'runtime session execution heartbeat cannot move backwards' USING ERRCODE = '23514';
      END IF;
    END IF;
    IF OLD.state = 'failed' AND NEW.state = 'failed' AND (
      NEW.provider_agent_dispatch_id IS DISTINCT FROM OLD.provider_agent_dispatch_id
      OR NEW.execution_worker_id IS DISTINCT FROM OLD.execution_worker_id
      OR NEW.execution_job_id IS DISTINCT FROM OLD.execution_job_id
      OR NEW.execution_heartbeat_at IS DISTINCT FROM OLD.execution_heartbeat_at
    ) THEN
      RAISE EXCEPTION 'runtime session failed execution history is immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD.state = 'failed' AND OLD.execution_attempt > 0 AND NEW.state = 'provisioning' THEN
      RAISE EXCEPTION 'an execution failure cannot be retried as room provisioning' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER runtime_sessions_dispatch_execution_trigger
BEFORE INSERT OR UPDATE ON runtime_sessions
FOR EACH ROW EXECUTE FUNCTION enforce_runtime_session_dispatch_execution();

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
    WHERE call_id = NEW.id AND state <> 'ended';
  END IF;
  RETURN NEW;
END $$;
