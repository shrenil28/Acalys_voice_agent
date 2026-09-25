-- ---------------------------------------------------------------------------
-- Telephony platform phase 1 -- inbound calls reserve real organization capacity
-- ---------------------------------------------------------------------------
--
-- The inbound admission gate used to read organization_concurrency_limits but never acquired
-- a durable lease. Two calls racing at a limit of one could both observe headroom and both be
-- answered. This table is the inbound half of the same shared allocation the dispatcher uses.
-- It remains separate from call_concurrency_leases because dispatcher leases have a mandatory
-- job/attempt/worker ownership chain that an already-arrived inbound call correctly does not.

CREATE TABLE inbound_call_capacity_leases (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  admission_id text NOT NULL REFERENCES inbound_call_admissions(id) ON DELETE RESTRICT,
  call_id text NOT NULL REFERENCES calls(id) ON DELETE RESTRICT,
  acquired_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz,
  release_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT inbound_call_capacity_leases_release_shape_chk CHECK (
    (released_at IS NULL AND release_reason IS NULL)
    OR (released_at IS NOT NULL AND release_reason IS NOT NULL)
  ),
  CONSTRAINT inbound_call_capacity_leases_release_reason_chk CHECK (
    release_reason IS NULL OR (length(release_reason) BETWEEN 1 AND 256)
  ),
  CONSTRAINT inbound_call_capacity_leases_admission_uidx UNIQUE (admission_id),
  CONSTRAINT inbound_call_capacity_leases_call_uidx UNIQUE (call_id)
);

CREATE INDEX inbound_call_capacity_leases_org_active_idx
  ON inbound_call_capacity_leases (org_id, released_at);

COMMENT ON TABLE inbound_call_capacity_leases IS
  'Durable capacity reservations for inbound Calls, sharing organization_concurrency_limits with dispatcher-owned outbound/web leases.';
COMMENT ON COLUMN inbound_call_capacity_leases.admission_id IS
  'The idempotent carrier admission that acquired this capacity. One admission and one Call can own at most one lease.';

CREATE OR REPLACE FUNCTION enforce_inbound_call_capacity_lease() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  configured_limit integer;
  committed_active integer;
  admission_org text;
  admission_call text;
  admission_state text;
  call_org text;
  call_type_value call_type;
  call_status_value call_status;
  runtime_count integer;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.released_at IS NOT NULL OR NEW.release_reason IS NOT NULL THEN
      RAISE EXCEPTION 'new inbound capacity lease must begin active' USING ERRCODE = '23514';
    END IF;

    -- This row lock is the serialization point shared with outbound dispatch. The limit check
    -- and counter increment happen while it is held, so two arrivals cannot both consume the
    -- final slot and an outbound claim cannot race an inbound admission past the same limit.
    SELECT concurrency_limit, active_lease_count
      INTO configured_limit, committed_active
    FROM organization_concurrency_limits
    WHERE org_id = NEW.org_id
    FOR UPDATE;
    IF configured_limit IS NULL THEN
      RAISE EXCEPTION 'organization concurrency allocation is missing' USING ERRCODE = '23514';
    END IF;
    IF committed_active >= configured_limit THEN
      RAISE EXCEPTION 'organization concurrency limit reached' USING ERRCODE = '23514';
    END IF;

    SELECT org_id, call_id, state
      INTO admission_org, admission_call, admission_state
    FROM inbound_call_admissions
    WHERE id = NEW.admission_id;
    SELECT org_id, type, status
      INTO call_org, call_type_value, call_status_value
    FROM calls
    WHERE id = NEW.call_id;

    IF admission_org IS NULL
      OR admission_org <> NEW.org_id
      OR admission_call <> NEW.call_id
      OR admission_state <> 'admitted'
    THEN
      RAISE EXCEPTION 'inbound capacity lease must match one committed admitted carrier call' USING ERRCODE = '23514';
    END IF;
    IF call_org IS NULL
      OR call_org <> NEW.org_id
      OR call_type_value <> 'inboundPhoneCall'
      OR call_status_value NOT IN ('queued', 'ringing', 'in-progress', 'forwarding')
    THEN
      RAISE EXCEPTION 'inbound capacity lease requires the exact executable inbound Call' USING ERRCODE = '23514';
    END IF;

    SELECT count(*)::integer INTO runtime_count
    FROM call_runtime_resolutions
    WHERE call_id = NEW.call_id AND org_id = NEW.org_id;
    IF runtime_count <> 1 THEN
      RAISE EXCEPTION 'inbound capacity lease requires one immutable runtime resolution for the Call' USING ERRCODE = '23514';
    END IF;

    UPDATE organization_concurrency_limits
    SET active_lease_count = active_lease_count + 1,
        updated_at = now()
    WHERE org_id = NEW.org_id;
  ELSE
    IF NEW.id IS DISTINCT FROM OLD.id
      OR NEW.org_id IS DISTINCT FROM OLD.org_id
      OR NEW.admission_id IS DISTINCT FROM OLD.admission_id
      OR NEW.call_id IS DISTINCT FROM OLD.call_id
      OR NEW.acquired_at IS DISTINCT FROM OLD.acquired_at
      OR NEW.created_at IS DISTINCT FROM OLD.created_at
    THEN
      RAISE EXCEPTION 'inbound capacity lease ownership identity is immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD.released_at IS NOT NULL AND NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'released inbound capacity leases are immutable' USING ERRCODE = '23514';
    END IF;
    IF NEW.released_at IS NULL AND NEW.release_reason IS NOT NULL THEN
      RAISE EXCEPTION 'an active inbound capacity lease cannot carry a release reason' USING ERRCODE = '23514';
    END IF;

    IF OLD.released_at IS NULL AND NEW.released_at IS NOT NULL THEN
      UPDATE organization_concurrency_limits
      SET active_lease_count = active_lease_count - 1,
          updated_at = now()
      WHERE org_id = NEW.org_id
        AND active_lease_count > 0;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'organization active capacity counter would underflow' USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER inbound_call_capacity_leases_identity_trigger
BEFORE INSERT OR UPDATE ON inbound_call_capacity_leases
FOR EACH ROW EXECUTE FUNCTION enforce_inbound_call_capacity_lease();

CREATE OR REPLACE FUNCTION prevent_inbound_call_capacity_lease_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'inbound capacity leases are durable history and cannot be deleted' USING ERRCODE = '23514';
END $$;

CREATE TRIGGER inbound_call_capacity_leases_no_delete_trigger
BEFORE DELETE ON inbound_call_capacity_leases
FOR EACH ROW EXECUTE FUNCTION prevent_inbound_call_capacity_lease_delete();

-- The organization counter is shared by dispatcher and inbound leases. Keep the deferred
-- database proof aligned with both durable row sets, so direct counter manipulation and any
-- future trigger regression still fail at commit.
CREATE OR REPLACE FUNCTION enforce_organization_capacity_counter_consistency() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE actual_active integer;
DECLARE stored_active integer;
DECLARE configured_limit integer;
BEGIN
  SELECT active_lease_count, concurrency_limit
    INTO stored_active, configured_limit
  FROM organization_concurrency_limits
  WHERE org_id = NEW.org_id;
  IF stored_active IS NULL THEN RETURN NULL; END IF;

  SELECT
    (SELECT count(*) FROM call_concurrency_leases
      WHERE org_id = NEW.org_id AND released_at IS NULL)
    +
    (SELECT count(*) FROM inbound_call_capacity_leases
      WHERE org_id = NEW.org_id AND released_at IS NULL)
  INTO actual_active;

  IF stored_active <> actual_active THEN
    RAISE EXCEPTION 'organization active capacity counter must equal durable active lease rows' USING ERRCODE = '23514';
  END IF;
  IF actual_active > configured_limit THEN
    RAISE EXCEPTION 'organization committed capacity cannot exceed its concurrency limit' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;

-- Ending the Call is authoritative regardless of whether the carrier callback, media runtime,
-- an operator, or a recovery sweep caused it. Release inbound capacity in the same transaction.
CREATE OR REPLACE FUNCTION cleanup_dispatch_on_call_end() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE job_row call_dispatch_jobs%ROWTYPE;
DECLARE attempt_state call_dispatch_attempt_state;
BEGIN
  IF TG_OP <> 'UPDATE' OR OLD.status = 'ended' OR NEW.status <> 'ended' THEN RETURN NEW; END IF;

  UPDATE inbound_call_capacity_leases
  SET released_at = now(), release_reason = 'call_ended', updated_at = now()
  WHERE call_id = NEW.id AND released_at IS NULL;

  SELECT * INTO job_row FROM call_dispatch_jobs WHERE call_id = NEW.id FOR UPDATE;
  IF job_row.id IS NULL OR job_row.state IN ('completed', 'dead_letter', 'cancelled') THEN RETURN NEW; END IF;

  IF job_row.active_attempt_id IS NOT NULL THEN
    SELECT state INTO attempt_state FROM call_dispatch_attempts WHERE id = job_row.active_attempt_id FOR UPDATE;
  END IF;

  IF job_row.state IN ('leased', 'dispatched') THEN
    IF attempt_state IN ('leased', 'dispatched') THEN
      UPDATE call_dispatch_attempts
      SET state = 'completed', completed_at = COALESCE(completed_at, now()), updated_at = now()
      WHERE id = job_row.active_attempt_id;
    END IF;
    UPDATE call_concurrency_leases
    SET released_at = now(), release_reason = 'call_ended', updated_at = now()
    WHERE job_id = job_row.id AND released_at IS NULL;
    UPDATE call_dispatch_jobs
    SET state = 'completed', completed_at = COALESCE(completed_at, now()), updated_at = now()
    WHERE id = job_row.id;
  ELSE
    UPDATE call_dispatch_jobs
    SET state = 'cancelled', cancelled_at = COALESCE(cancelled_at, now()), updated_at = now()
    WHERE id = job_row.id;
  END IF;
  RETURN NEW;
END $$;
