-- Phase 1B.2.2: PostgreSQL is the authority for lease-expiry decisions.
--
-- A BEFORE UPDATE row trigger runs only after PostgreSQL has acquired the row
-- lock. Capture clock_timestamp() inside each trigger invocation so a statement
-- that waited on a lock cannot renew a lease using its stale statement start
-- time. The distinct constraint identifiers are a stable service mapping
-- contract for expired-renewal failures.

CREATE OR REPLACE FUNCTION enforce_dispatch_attempt_lease_renewal()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  authority_now timestamptz := clock_timestamp();
BEGIN
  IF NEW.lease_expires_at IS DISTINCT FROM OLD.lease_expires_at
    AND OLD.lease_expires_at <= authority_now
  THEN
    RAISE EXCEPTION 'an expired dispatch attempt lease cannot be renewed'
      USING
        ERRCODE = '23514',
        CONSTRAINT = 'call_dispatch_attempts_expired_lease_renewal_chk',
        DETAIL = 'dispatch_clock_authority=postgresql; lease_kind=attempt; operation=renew';
  END IF;

  RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION enforce_dispatch_capacity_lease_renewal()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  authority_now timestamptz := clock_timestamp();
BEGIN
  IF NEW.last_heartbeat_at < OLD.last_heartbeat_at THEN
    RAISE EXCEPTION 'concurrency lease heartbeat timestamp cannot move backwards'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.expires_at IS DISTINCT FROM OLD.expires_at
    AND OLD.expires_at <= authority_now
  THEN
    RAISE EXCEPTION 'an expired concurrency lease cannot be renewed'
      USING
        ERRCODE = '23514',
        CONSTRAINT = 'call_concurrency_leases_expired_lease_renewal_chk',
        DETAIL = 'dispatch_clock_authority=postgresql; lease_kind=capacity; operation=renew';
  END IF;

  RETURN NEW;
END
$$;

-- The existing deferred enforce_dispatch_lease_expiry_consistency() constraint
-- triggers continue to require the attempt and capacity expiry values to match.
