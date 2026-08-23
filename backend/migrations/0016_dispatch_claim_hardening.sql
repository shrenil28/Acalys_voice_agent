-- Phase 1B.2.1 — dispatcher claim admission hardening.
--
-- Keep migration 0013 immutable for deployed databases. This forward migration strengthens the
-- existing dispatcher invariants without changing provider-neutral dispatch semantics.

-- A scheduled Call's schedule_earliest_at is authoritative. A direct SQL mutation of the
-- dispatch job's next_eligible_at must never make scheduled work executable early. Retry-wait
-- jobs are already queued Calls, so their retry clock remains governed by next_eligible_at.
CREATE OR REPLACE FUNCTION enforce_call_dispatch_job_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_org text;
DECLARE parent_type call_type;
DECLARE parent_status call_status;
DECLARE parent_schedule_earliest timestamptz;
BEGIN
  SELECT org_id, type, status, schedule_earliest_at
    INTO parent_org, parent_type, parent_status, parent_schedule_earliest
  FROM calls WHERE id = NEW.call_id;
  IF parent_org IS NULL OR parent_org <> NEW.org_id THEN
    RAISE EXCEPTION 'dispatch job must belong to the exact call organization' USING ERRCODE = '23514';
  END IF;
  IF parent_type = 'inboundPhoneCall' THEN
    RAISE EXCEPTION 'inbound call dispatch is not implemented in this phase' USING ERRCODE = '23514';
  END IF;
  IF parent_status = 'scheduled' AND (
    parent_schedule_earliest IS NULL OR NEW.next_eligible_at < parent_schedule_earliest
  ) THEN
    RAISE EXCEPTION 'scheduled dispatch job cannot become eligible before call schedule_earliest_at' USING ERRCODE = '23514';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
      OR NEW.org_id IS DISTINCT FROM OLD.org_id
      OR NEW.call_id IS DISTINCT FROM OLD.call_id
      OR NEW.provider_idempotency_key IS DISTINCT FROM OLD.provider_idempotency_key
      OR NEW.max_attempts IS DISTINCT FROM OLD.max_attempts
      OR NEW.created_at IS DISTINCT FROM OLD.created_at
    THEN
      RAISE EXCEPTION 'dispatch job identity is immutable' USING ERRCODE = '23514';
    END IF;
    IF NEW.attempt_count < OLD.attempt_count THEN
      RAISE EXCEPTION 'dispatch attempt count cannot decrease' USING ERRCODE = '23514';
    END IF;
    IF OLD.state IN ('completed', 'dead_letter', 'cancelled') AND NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'terminal dispatch jobs are immutable' USING ERRCODE = '23514';
    END IF;
    IF NEW.state IS DISTINCT FROM OLD.state AND NOT (
      (OLD.state = 'pending' AND NEW.state IN ('leased', 'dead_letter', 'cancelled'))
      OR (OLD.state = 'leased' AND NEW.state IN ('dispatched', 'retry_wait', 'completed', 'dead_letter', 'cancelled'))
      OR (OLD.state = 'dispatched' AND NEW.state IN ('retry_wait', 'completed', 'dead_letter', 'cancelled'))
      OR (OLD.state = 'retry_wait' AND NEW.state IN ('leased', 'dead_letter', 'cancelled'))
    ) THEN
      RAISE EXCEPTION 'invalid dispatch job state transition % -> %', OLD.state, NEW.state USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- Lease insertion in migration 0013 already locks this allocation row before counting active
-- leases. Guard limit changes under the same row lock so either admission or the limit change wins
-- serially; a committed state can never contain more active leases than the configured limit.
CREATE OR REPLACE FUNCTION enforce_organization_concurrency_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE active_count integer;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.org_id IS DISTINCT FROM OLD.org_id THEN
    RAISE EXCEPTION 'organization concurrency allocation identity is immutable' USING ERRCODE = '23514';
  END IF;

  SELECT count(*)::integer INTO active_count
  FROM call_concurrency_leases
  WHERE org_id = NEW.org_id AND released_at IS NULL;

  IF NEW.concurrency_limit < active_count THEN
    RAISE EXCEPTION 'organization concurrency limit cannot be below active lease count' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER organization_concurrency_limits_capacity_insert_trigger
BEFORE INSERT ON organization_concurrency_limits
FOR EACH ROW EXECUTE FUNCTION enforce_organization_concurrency_allocation();

CREATE TRIGGER organization_concurrency_limits_capacity_update_trigger
BEFORE UPDATE OF org_id, concurrency_limit ON organization_concurrency_limits
FOR EACH ROW EXECUTE FUNCTION enforce_organization_concurrency_allocation();
