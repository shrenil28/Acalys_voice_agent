-- Phase 1B.2.2: a lost lease cannot be renewed or resurrected, and the attempt/capacity
-- representations of worker ownership must agree at every transaction commit.

ALTER TABLE call_concurrency_leases
  ADD CONSTRAINT call_concurrency_leases_heartbeat_order_chk
  CHECK (
    acquired_at <= last_heartbeat_at
    AND last_heartbeat_at <= expires_at
  );

CREATE OR REPLACE FUNCTION enforce_dispatch_attempt_lease_renewal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.lease_expires_at IS DISTINCT FROM OLD.lease_expires_at
    AND OLD.lease_expires_at <= statement_timestamp()
  THEN
    RAISE EXCEPTION 'an expired dispatch attempt lease cannot be renewed' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER call_dispatch_attempts_no_lost_lease_renewal_trigger
BEFORE UPDATE OF lease_expires_at ON call_dispatch_attempts
FOR EACH ROW EXECUTE FUNCTION enforce_dispatch_attempt_lease_renewal();

CREATE OR REPLACE FUNCTION enforce_dispatch_capacity_lease_renewal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.last_heartbeat_at < OLD.last_heartbeat_at THEN
    RAISE EXCEPTION 'concurrency lease heartbeat timestamp cannot move backwards' USING ERRCODE = '23514';
  END IF;
  IF NEW.expires_at IS DISTINCT FROM OLD.expires_at
    AND OLD.expires_at <= statement_timestamp()
  THEN
    RAISE EXCEPTION 'an expired concurrency lease cannot be renewed' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER call_concurrency_leases_no_lost_lease_renewal_trigger
BEFORE UPDATE OF expires_at, last_heartbeat_at ON call_concurrency_leases
FOR EACH ROW EXECUTE FUNCTION enforce_dispatch_capacity_lease_renewal();

CREATE OR REPLACE FUNCTION enforce_dispatch_lease_expiry_consistency() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_attempt_id text;
DECLARE attempt_expiry timestamptz;
DECLARE attempt_worker text;
DECLARE attempt_hash text;
DECLARE lease_expiry timestamptz;
DECLARE lease_worker text;
DECLARE lease_hash text;
BEGIN
  IF TG_TABLE_NAME = 'call_dispatch_attempts' THEN
    target_attempt_id := NEW.id;
  ELSE
    target_attempt_id := NEW.attempt_id;
  END IF;

  SELECT lease_expires_at, worker_id, lease_token_hash
    INTO attempt_expiry, attempt_worker, attempt_hash
  FROM call_dispatch_attempts
  WHERE id = target_attempt_id;

  SELECT expires_at, worker_id, lease_token_hash
    INTO lease_expiry, lease_worker, lease_hash
  FROM call_concurrency_leases
  WHERE attempt_id = target_attempt_id;

  IF attempt_expiry IS NULL OR lease_expiry IS NULL THEN RETURN NULL; END IF;
  IF attempt_expiry IS DISTINCT FROM lease_expiry
    OR attempt_worker IS DISTINCT FROM lease_worker
    OR attempt_hash IS DISTINCT FROM lease_hash
  THEN
    RAISE EXCEPTION 'dispatch attempt and capacity lease ownership must agree' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER call_dispatch_attempts_lease_expiry_consistency_trigger
AFTER INSERT OR UPDATE OF lease_expires_at, worker_id, lease_token_hash ON call_dispatch_attempts
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION enforce_dispatch_lease_expiry_consistency();

CREATE CONSTRAINT TRIGGER call_concurrency_leases_expiry_consistency_trigger
AFTER INSERT OR UPDATE OF expires_at, worker_id, lease_token_hash ON call_concurrency_leases
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION enforce_dispatch_lease_expiry_consistency();
