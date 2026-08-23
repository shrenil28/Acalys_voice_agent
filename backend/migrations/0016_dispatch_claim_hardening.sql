-- Phase 1B.2.1: dispatcher claim/admission hardening.
--
-- This migration deliberately strengthens the existing 0013 dispatcher instead of replacing it.
-- The successful-claim linearization point remains the database transaction COMMIT.  The
-- organization allocation row is the serialization point for capacity/limit races, while Call +
-- dispatch-job row locks serialize claim-vs-terminal races.  No provider-specific runtime is
-- introduced here.

-- ---------------------------------------------------------------------------
-- Organization admission state: O(1) capacity truth + monotonic fairness.
-- ---------------------------------------------------------------------------

CREATE SEQUENCE IF NOT EXISTS call_dispatch_fairness_turn_seq AS bigint MINVALUE 1 START WITH 1;

ALTER TABLE organization_concurrency_limits
  ADD COLUMN IF NOT EXISTS active_lease_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_dispatch_turn bigint NOT NULL DEFAULT 0;

-- Reconstruct authoritative active usage from durable leases before enabling the invariant.
UPDATE organization_concurrency_limits allocation
SET active_lease_count = counted.active_count,
    updated_at = now()
FROM (
  SELECT allocation_inner.org_id, count(lease.id)::integer AS active_count
  FROM organization_concurrency_limits allocation_inner
  LEFT JOIN call_concurrency_leases lease
    ON lease.org_id = allocation_inner.org_id
   AND lease.released_at IS NULL
  GROUP BY allocation_inner.org_id
) counted
WHERE counted.org_id = allocation.org_id;

-- Preserve pre-0016 relative fairness order without relying on wall-clock equality going forward.
WITH ranked AS (
  SELECT org_id,
         row_number() OVER (ORDER BY last_dispatch_turn_at ASC, org_id ASC)::bigint AS turn
  FROM organization_concurrency_limits
  WHERE last_dispatch_turn_at IS NOT NULL
)
UPDATE organization_concurrency_limits allocation
SET last_dispatch_turn = ranked.turn
FROM ranked
WHERE ranked.org_id = allocation.org_id;

DO $$
DECLARE max_turn bigint;
BEGIN
  SELECT COALESCE(max(last_dispatch_turn), 0) INTO max_turn
  FROM organization_concurrency_limits;
  IF max_turn = 0 THEN
    PERFORM setval('call_dispatch_fairness_turn_seq', 1, false);
  ELSE
    PERFORM setval('call_dispatch_fairness_turn_seq', max_turn, true);
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM organization_concurrency_limits
    WHERE active_lease_count < 0 OR active_lease_count > concurrency_limit
  ) THEN
    RAISE EXCEPTION 'cannot harden dispatcher capacity while an organization is already over its configured concurrency limit'
      USING ERRCODE = '23514';
  END IF;
END $$;

ALTER TABLE organization_concurrency_limits
  DROP CONSTRAINT IF EXISTS organization_concurrency_limits_active_capacity_chk;
ALTER TABLE organization_concurrency_limits
  ADD CONSTRAINT organization_concurrency_limits_active_capacity_chk
  CHECK (active_lease_count >= 0 AND active_lease_count <= concurrency_limit);

COMMENT ON COLUMN organization_concurrency_limits.active_lease_count IS
  'Authoritative committed count of unreleased Call capacity leases. Maintained by lease triggers; direct changes must match durable lease rows at commit.';
COMMENT ON COLUMN organization_concurrency_limits.last_dispatch_turn IS
  'Monotonic organization-level dispatcher fairness turn. Sequence-based so fairness progresses even when dispatcher clocks are identical.';

CREATE OR REPLACE FUNCTION enforce_organization_dispatch_fairness_authority() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'organization concurrency authority identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.last_dispatch_turn IS DISTINCT FROM OLD.last_dispatch_turn THEN
    -- Never trust the supplied value. A caller may request that this organization yield its turn,
    -- but only this database-owned sequence decides the resulting global order. This prevents a
    -- forged bigint from pinning other organizations behind poisoned fairness authority.
    NEW.last_dispatch_turn := nextval('call_dispatch_fairness_turn_seq');
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS organization_dispatch_fairness_monotonic_trigger ON organization_concurrency_limits;
DROP TRIGGER IF EXISTS organization_dispatch_fairness_authority_trigger ON organization_concurrency_limits;
CREATE TRIGGER organization_dispatch_fairness_authority_trigger
BEFORE UPDATE OF org_id, created_at, last_dispatch_turn ON organization_concurrency_limits
FOR EACH ROW EXECUTE FUNCTION enforce_organization_dispatch_fairness_authority();

CREATE OR REPLACE FUNCTION protect_organization_concurrency_authority_row() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- The allocation row is mandatory while its organization exists. Cascading organization
  -- deletion remains valid because the parent row is already absent from this transaction.
  IF EXISTS (SELECT 1 FROM organizations WHERE id = OLD.org_id) THEN
    RAISE EXCEPTION 'organization concurrency authority row cannot be deleted while its organization exists'
      USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END $$;

DROP TRIGGER IF EXISTS organization_concurrency_authority_delete_trigger ON organization_concurrency_limits;
CREATE TRIGGER organization_concurrency_authority_delete_trigger
BEFORE DELETE ON organization_concurrency_limits
FOR EACH ROW EXECUTE FUNCTION protect_organization_concurrency_authority_row();

-- Existing 0013 rows may contain historical worker labels accepted by the previous 1-200-char
-- contract.  NOT VALID preserves those rows while enforcing the tighter safe-ASCII contract on
-- every newly inserted/updated row.
ALTER TABLE call_dispatch_attempts
  DROP CONSTRAINT IF EXISTS call_dispatch_attempts_worker_v2_chk;
ALTER TABLE call_dispatch_attempts
  ADD CONSTRAINT call_dispatch_attempts_worker_v2_chk
  CHECK (worker_id ~ '^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$') NOT VALID;

ALTER TABLE call_concurrency_leases
  DROP CONSTRAINT IF EXISTS call_concurrency_leases_worker_v2_chk;
ALTER TABLE call_concurrency_leases
  ADD CONSTRAINT call_concurrency_leases_worker_v2_chk
  CHECK (worker_id ~ '^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$') NOT VALID;

-- Clamp any pre-hardening pending/retry eligibility timestamp into the immutable Call scheduling
-- window.  This is non-destructive: it only prevents a mutable job timestamp from making work
-- execute early or from hiding already-expired work beyond latestAt.
UPDATE call_dispatch_jobs job
SET next_eligible_at = CASE
      WHEN parent.schedule_latest_at IS NOT NULL THEN
        LEAST(
          GREATEST(job.next_eligible_at, COALESCE(parent.schedule_earliest_at, job.next_eligible_at)),
          parent.schedule_latest_at
        )
      ELSE
        GREATEST(job.next_eligible_at, COALESCE(parent.schedule_earliest_at, job.next_eligible_at))
    END,
    updated_at = now()
FROM calls parent
WHERE parent.id = job.call_id
  AND parent.org_id = job.org_id
  AND job.state IN ('pending', 'retry_wait')
  AND (
    (parent.schedule_earliest_at IS NOT NULL AND job.next_eligible_at < parent.schedule_earliest_at)
    OR (parent.schedule_latest_at IS NOT NULL AND job.next_eligible_at > parent.schedule_latest_at)
  );

-- ---------------------------------------------------------------------------
-- Mutable dispatch-job eligibility may never escape the authoritative Call window.
-- Keep all 0013 identity/state-transition rules intact.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION enforce_call_dispatch_job_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_org text;
DECLARE parent_type call_type;
DECLARE parent_schedule_earliest timestamptz;
DECLARE parent_schedule_latest timestamptz;
BEGIN
  SELECT org_id, type, schedule_earliest_at, schedule_latest_at
    INTO parent_org, parent_type, parent_schedule_earliest, parent_schedule_latest
  FROM calls WHERE id = NEW.call_id;

  IF parent_org IS NULL OR parent_org <> NEW.org_id THEN
    RAISE EXCEPTION 'dispatch job must belong to the exact call organization' USING ERRCODE = '23514';
  END IF;
  IF parent_type = 'inboundPhoneCall' THEN
    RAISE EXCEPTION 'inbound call dispatch is not implemented in this phase' USING ERRCODE = '23514';
  END IF;

  IF NEW.state IN ('pending', 'retry_wait') THEN
    IF parent_schedule_earliest IS NOT NULL AND NEW.next_eligible_at < parent_schedule_earliest THEN
      RAISE EXCEPTION 'dispatch eligibility cannot precede the authoritative call schedule earliestAt'
        USING ERRCODE = '23514';
    END IF;
    IF parent_schedule_latest IS NOT NULL AND NEW.next_eligible_at > parent_schedule_latest THEN
      RAISE EXCEPTION 'pending/retry dispatch eligibility cannot extend beyond the authoritative call schedule latestAt'
        USING ERRCODE = '23514';
    END IF;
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

-- ---------------------------------------------------------------------------
-- Runtime snapshots are durable *admission* snapshots.  Scheduled Calls must not have one at
-- commit, otherwise a direct SQL pre-resolution could freeze "current" before execution time.
-- Executable Calls still require exactly one matching immutable snapshot.
-- ---------------------------------------------------------------------------

-- 0013 never intentionally created a runtime snapshot for a scheduled Call. If a database was
-- manually corrupted before this migration, fail closed rather than silently blessing a snapshot
-- that may have frozen CURRENT too early. Operators can remove the invalid scheduled snapshot and
-- re-run the migration; the Call will then resolve normally at admission.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM calls parent
    JOIN call_runtime_resolutions resolution ON resolution.call_id = parent.id
    WHERE parent.status = 'scheduled'
  ) THEN
    RAISE EXCEPTION 'cannot harden dispatcher runtime admission while a scheduled Call already owns a runtime resolution'
      USING ERRCODE = '23514';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION enforce_call_runtime_commit_consistency() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_call_id text;
DECLARE parent_status call_status;
DECLARE parent_version_id text;
DECLARE parent_version_label text;
DECLARE resolution_count integer;
DECLARE matching_count integer;
BEGIN
  IF TG_TABLE_NAME = 'calls' THEN
    IF TG_OP = 'DELETE' THEN target_call_id := OLD.id; ELSE target_call_id := NEW.id; END IF;
  ELSE
    IF TG_OP = 'DELETE' THEN target_call_id := OLD.call_id; ELSE target_call_id := NEW.call_id; END IF;
  END IF;

  SELECT status, resolved_assistant_version_id, resolved_assistant_version_label
    INTO parent_status, parent_version_id, parent_version_label
  FROM calls WHERE id = target_call_id;
  IF parent_status IS NULL THEN RETURN NULL; END IF;

  SELECT count(*)::integer INTO resolution_count
  FROM call_runtime_resolutions
  WHERE call_id = target_call_id;

  IF parent_status = 'scheduled' THEN
    IF resolution_count <> 0 THEN
      RAISE EXCEPTION 'scheduled call must remain runtime-unresolved until dispatcher admission'
        USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
  END IF;

  IF parent_status IN ('queued', 'ringing', 'in-progress', 'forwarding') THEN
    SELECT count(*)::integer INTO matching_count
    FROM call_runtime_resolutions
    WHERE call_id = target_call_id
      AND assistant_version_id = parent_version_id
      AND assistant_version_label = parent_version_label;
    IF resolution_count <> 1 OR matching_count <> 1 THEN
      RAISE EXCEPTION 'executable call must have one exact durable runtime resolution' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NULL;
END $$;

-- Warning persistence is intentionally a tiny, non-secret contract.  Runtime executable config,
-- headers and credentials never belong in call_runtime_resolutions.
CREATE OR REPLACE FUNCTION validate_call_runtime_resolution() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  parent_org text;
  parent_assistant text;
  parent_status call_status;
  parent_version_id text;
  parent_version_label text;
  version_org text;
  version_assistant text;
  version_label text;
  version_published timestamptz;
  entry jsonb;
  warning_entry jsonb;
  key_name text;
  tool_org text;
  tool_parent text;
  tool_label text;
  tool_published timestamptz;
  tool_count integer;
  unique_tool_count integer;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'call runtime resolutions are immutable' USING ERRCODE = '23514';
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF EXISTS (
      SELECT 1 FROM calls
      WHERE id = OLD.call_id AND status IN ('queued', 'ringing', 'in-progress', 'forwarding')
    ) THEN
      RAISE EXCEPTION 'runtime resolution cannot be removed from an executable call' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;

  SELECT org_id, assistant_id, status, resolved_assistant_version_id, resolved_assistant_version_label
    INTO parent_org, parent_assistant, parent_status, parent_version_id, parent_version_label
  FROM calls WHERE id = NEW.call_id;
  IF parent_org IS NULL OR parent_org <> NEW.org_id OR parent_assistant <> NEW.assistant_id THEN
    RAISE EXCEPTION 'runtime resolution must belong to the exact call organization and assistant' USING ERRCODE = '23514';
  END IF;
  IF parent_status = 'ended' THEN
    RAISE EXCEPTION 'runtime resolution cannot be fabricated after a Call is terminal' USING ERRCODE = '23514';
  END IF;

  SELECT org_id, assistant_id, label, published_at
    INTO version_org, version_assistant, version_label, version_published
  FROM assistant_versions WHERE id = NEW.assistant_version_id;
  IF version_org IS NULL
    OR version_org <> NEW.org_id
    OR version_assistant <> NEW.assistant_id
    OR version_published IS NULL
    OR version_label IS DISTINCT FROM NEW.assistant_version_label
  THEN
    RAISE EXCEPTION 'runtime resolution assistant version must be an exact published version of the call assistant' USING ERRCODE = '23514';
  END IF;

  IF parent_version_id IS NOT NULL AND (
    parent_version_id IS DISTINCT FROM NEW.assistant_version_id
    OR parent_version_label IS DISTINCT FROM NEW.assistant_version_label
  ) THEN
    RAISE EXCEPTION 'runtime resolution must match the call resolved assistant version' USING ERRCODE = '23514';
  END IF;

  IF jsonb_typeof(NEW.tool_versions) <> 'array' OR jsonb_typeof(NEW.warnings) <> 'array' THEN
    RAISE EXCEPTION 'runtime resolution tool_versions and warnings must be arrays' USING ERRCODE = '23514';
  END IF;

  SELECT count(*), count(DISTINCT value ->> 'toolId')
    INTO tool_count, unique_tool_count
  FROM jsonb_array_elements(NEW.tool_versions);
  IF tool_count <> unique_tool_count THEN
    RAISE EXCEPTION 'runtime resolution contains duplicate tool ids' USING ERRCODE = '23514';
  END IF;

  FOR entry IN SELECT value FROM jsonb_array_elements(NEW.tool_versions)
  LOOP
    IF jsonb_typeof(entry) <> 'object'
      OR NOT (entry ? 'toolId') OR NOT (entry ? 'toolVersionId') OR NOT (entry ? 'toolVersion')
      OR jsonb_typeof(entry -> 'toolId') <> 'string'
      OR jsonb_typeof(entry -> 'toolVersionId') <> 'string'
      OR jsonb_typeof(entry -> 'toolVersion') <> 'string'
    THEN
      RAISE EXCEPTION 'runtime resolution tool entries must contain string toolId/toolVersionId/toolVersion only' USING ERRCODE = '23514';
    END IF;

    FOR key_name IN SELECT jsonb_object_keys(entry)
    LOOP
      IF key_name NOT IN ('toolId', 'toolVersionId', 'toolVersion') THEN
        RAISE EXCEPTION 'runtime resolution tool entries may not contain executable configuration or secrets' USING ERRCODE = '23514';
      END IF;
    END LOOP;

    SELECT org_id, tool_id, label, published_at
      INTO tool_org, tool_parent, tool_label, tool_published
    FROM tool_versions WHERE id = entry ->> 'toolVersionId';
    IF tool_org IS NULL
      OR tool_org <> NEW.org_id
      OR tool_parent <> entry ->> 'toolId'
      OR tool_label IS DISTINCT FROM entry ->> 'toolVersion'
      OR tool_published IS NULL
    THEN
      RAISE EXCEPTION 'runtime resolution tool version must be an exact published version in the call organization' USING ERRCODE = '23514';
    END IF;
  END LOOP;

  FOR warning_entry IN SELECT value FROM jsonb_array_elements(NEW.warnings)
  LOOP
    IF jsonb_typeof(warning_entry) <> 'object'
      OR NOT (warning_entry ? 'code') OR NOT (warning_entry ? 'message')
      OR jsonb_typeof(warning_entry -> 'code') <> 'string'
      OR jsonb_typeof(warning_entry -> 'message') <> 'string'
    THEN
      RAISE EXCEPTION 'runtime resolution warnings must contain string code/message only' USING ERRCODE = '23514';
    END IF;
    FOR key_name IN SELECT jsonb_object_keys(warning_entry)
    LOOP
      IF key_name NOT IN ('code', 'message') THEN
        RAISE EXCEPTION 'runtime resolution warnings may not contain executable configuration or secrets' USING ERRCODE = '23514';
      END IF;
    END LOOP;

    IF NOT (
      (warning_entry ->> 'code' = 'LEGACY_ASSISTANT_VERSION_TOOL_SELECTIONS_UNVERSIONED'
       AND warning_entry ->> 'message' = 'This legacy Assistant version predates reusable Tool version snapshots; current materialized Tool selections were used.')
      OR
      (warning_entry ->> 'code' = 'LEGACY_CALL_RUNTIME_REHYDRATED'
       AND warning_entry ->> 'message' = 'This queued Call predates durable Call runtime snapshots; its exact Assistant version was preserved and Tool versions were re-resolved during dispatcher migration recovery.')
    ) THEN
      RAISE EXCEPTION 'runtime resolution warning is not a recognized non-secret durable warning' USING ERRCODE = '23514';
    END IF;
  END LOOP;

  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------------
-- Capacity leases are the admission boundary.  The trigger independently checks Call schedule,
-- runtime ownership and allocation, then atomically increments/decrements the allocation counter.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION enforce_call_concurrency_lease() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE configured_limit integer;
DECLARE committed_active integer;
DECLARE parent_org text;
DECLARE parent_call text;
DECLARE parent_active_attempt text;
DECLARE parent_state call_dispatch_job_state;
DECLARE attempt_org text;
DECLARE attempt_call text;
DECLARE attempt_job text;
DECLARE attempt_hash text;
DECLARE attempt_worker text;
DECLARE attempt_state call_dispatch_attempt_state;
DECLARE call_type_value call_type;
DECLARE call_status_value call_status;
DECLARE call_schedule_earliest timestamptz;
DECLARE call_schedule_latest timestamptz;
DECLARE runtime_count integer;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.released_at IS NOT NULL OR NEW.release_reason IS NOT NULL THEN
      RAISE EXCEPTION 'new concurrency lease must begin active' USING ERRCODE = '23514';
    END IF;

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

    SELECT org_id, call_id, active_attempt_id, state
      INTO parent_org, parent_call, parent_active_attempt, parent_state
    FROM call_dispatch_jobs WHERE id = NEW.job_id;
    SELECT org_id, call_id, job_id, lease_token_hash, worker_id, state
      INTO attempt_org, attempt_call, attempt_job, attempt_hash, attempt_worker, attempt_state
    FROM call_dispatch_attempts WHERE id = NEW.attempt_id;
    SELECT type, status, schedule_earliest_at, schedule_latest_at
      INTO call_type_value, call_status_value, call_schedule_earliest, call_schedule_latest
    FROM calls WHERE id = NEW.call_id AND org_id = NEW.org_id;

    IF parent_org IS NULL OR parent_org <> NEW.org_id OR parent_call <> NEW.call_id
      OR parent_active_attempt <> NEW.attempt_id OR parent_state <> 'leased'
      OR attempt_org <> NEW.org_id OR attempt_call <> NEW.call_id OR attempt_job <> NEW.job_id
      OR attempt_hash <> NEW.lease_token_hash OR attempt_worker <> NEW.worker_id OR attempt_state <> 'leased'
    THEN
      RAISE EXCEPTION 'concurrency lease must match the exact leased job/attempt ownership identity' USING ERRCODE = '23514';
    END IF;

    IF call_type_value IS NULL OR call_type_value = 'inboundPhoneCall'
      OR call_status_value NOT IN ('queued', 'ringing', 'in-progress', 'forwarding')
    THEN
      RAISE EXCEPTION 'capacity lease requires an executable outbound/web Call' USING ERRCODE = '23514';
    END IF;
    IF call_schedule_earliest IS NOT NULL AND NEW.acquired_at < call_schedule_earliest THEN
      RAISE EXCEPTION 'capacity lease cannot be acquired before the authoritative call schedule earliestAt' USING ERRCODE = '23514';
    END IF;
    IF call_schedule_latest IS NOT NULL AND NEW.acquired_at > call_schedule_latest THEN
      RAISE EXCEPTION 'capacity lease cannot be acquired after the authoritative call schedule latestAt' USING ERRCODE = '23514';
    END IF;

    SELECT count(*)::integer INTO runtime_count
    FROM call_runtime_resolutions
    WHERE call_id = NEW.call_id AND org_id = NEW.org_id;
    IF runtime_count <> 1 THEN
      RAISE EXCEPTION 'capacity lease requires one immutable runtime resolution for the Call' USING ERRCODE = '23514';
    END IF;

    UPDATE organization_concurrency_limits
    SET active_lease_count = active_lease_count + 1,
        updated_at = now()
    WHERE org_id = NEW.org_id;
  ELSE
    IF NEW.id IS DISTINCT FROM OLD.id
      OR NEW.org_id IS DISTINCT FROM OLD.org_id
      OR NEW.job_id IS DISTINCT FROM OLD.job_id
      OR NEW.attempt_id IS DISTINCT FROM OLD.attempt_id
      OR NEW.call_id IS DISTINCT FROM OLD.call_id
      OR NEW.worker_id IS DISTINCT FROM OLD.worker_id
      OR NEW.lease_token_hash IS DISTINCT FROM OLD.lease_token_hash
      OR NEW.acquired_at IS DISTINCT FROM OLD.acquired_at
      OR NEW.created_at IS DISTINCT FROM OLD.created_at
    THEN
      RAISE EXCEPTION 'concurrency lease ownership identity is immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD.released_at IS NOT NULL AND NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'released concurrency leases are immutable' USING ERRCODE = '23514';
    END IF;
    IF NEW.expires_at < OLD.expires_at THEN
      RAISE EXCEPTION 'heartbeat cannot shorten a concurrency lease' USING ERRCODE = '23514';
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

-- Any direct manipulation of active_lease_count must still equal durable unreleased lease rows at
-- transaction commit.  The same check makes limit-vs-admission races fail closed.
CREATE OR REPLACE FUNCTION enforce_organization_capacity_counter_consistency() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE actual_active integer;
DECLARE stored_active integer;
DECLARE configured_limit integer;
BEGIN
  SELECT active_lease_count, concurrency_limit
    INTO stored_active, configured_limit
  FROM organization_concurrency_limits
  WHERE org_id = NEW.org_id;
  IF stored_active IS NULL THEN RETURN NULL; END IF;

  SELECT count(*)::integer INTO actual_active
  FROM call_concurrency_leases
  WHERE org_id = NEW.org_id AND released_at IS NULL;

  IF stored_active <> actual_active THEN
    RAISE EXCEPTION 'organization active capacity counter must equal durable active lease rows' USING ERRCODE = '23514';
  END IF;
  IF actual_active > configured_limit THEN
    RAISE EXCEPTION 'organization committed capacity cannot exceed its concurrency limit' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS organization_capacity_counter_consistency_trigger ON organization_concurrency_limits;
CREATE CONSTRAINT TRIGGER organization_capacity_counter_consistency_trigger
AFTER INSERT OR UPDATE OF active_lease_count, concurrency_limit ON organization_concurrency_limits
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION enforce_organization_capacity_counter_consistency();

-- Tighten the existing deferred job/Call consistency with one extra invariant: attempt-exhausted
-- retry work is never an admissible nonterminal state.
CREATE OR REPLACE FUNCTION enforce_dispatch_job_commit_consistency() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_job_id text;
DECLARE job_state call_dispatch_job_state;
DECLARE job_call_id text;
DECLARE parent_call_status call_status;
DECLARE job_attempt_count integer;
DECLARE job_max_attempts integer;
DECLARE active_attempt text;
DECLARE actual_attempt_count integer;
DECLARE latest_attempt_id text;
DECLARE latest_attempt_state call_dispatch_attempt_state;
DECLARE active_lease_count integer;
BEGIN
  IF TG_TABLE_NAME = 'call_dispatch_jobs' THEN
    IF TG_OP = 'DELETE' THEN target_job_id := OLD.id; ELSE target_job_id := NEW.id; END IF;
  ELSE
    IF TG_OP = 'DELETE' THEN target_job_id := OLD.job_id; ELSE target_job_id := NEW.job_id; END IF;
  END IF;

  SELECT state, call_id, attempt_count, max_attempts, active_attempt_id
    INTO job_state, job_call_id, job_attempt_count, job_max_attempts, active_attempt
  FROM call_dispatch_jobs WHERE id = target_job_id;
  IF job_state IS NULL THEN RETURN NULL; END IF;
  SELECT status INTO parent_call_status FROM calls WHERE id = job_call_id;
  IF parent_call_status IS NULL THEN RETURN NULL; END IF;

  IF job_state IN ('pending', 'retry_wait') AND parent_call_status NOT IN ('scheduled', 'queued') THEN
    RAISE EXCEPTION 'pending/retry dispatch job requires a scheduled or queued call' USING ERRCODE = '23514';
  ELSIF job_state IN ('leased', 'dispatched') AND parent_call_status NOT IN ('queued', 'ringing', 'in-progress', 'forwarding') THEN
    RAISE EXCEPTION 'leased/dispatched job requires an executable non-terminal call' USING ERRCODE = '23514';
  ELSIF job_state IN ('completed', 'dead_letter', 'cancelled') AND parent_call_status <> 'ended' THEN
    RAISE EXCEPTION 'terminal dispatch job requires an ended call' USING ERRCODE = '23514';
  END IF;

  IF job_state IN ('pending', 'retry_wait') AND job_attempt_count >= job_max_attempts THEN
    RAISE EXCEPTION 'attempt-exhausted dispatch work cannot remain pending or retry-wait' USING ERRCODE = '23514';
  END IF;

  SELECT count(*)::integer INTO actual_attempt_count FROM call_dispatch_attempts WHERE job_id = target_job_id;
  IF actual_attempt_count <> job_attempt_count THEN
    RAISE EXCEPTION 'dispatch job attempt_count must equal durable attempt history' USING ERRCODE = '23514';
  END IF;

  SELECT id, state INTO latest_attempt_id, latest_attempt_state
  FROM call_dispatch_attempts WHERE job_id = target_job_id ORDER BY sequence DESC LIMIT 1;
  IF job_attempt_count = 0 AND active_attempt IS NOT NULL THEN
    RAISE EXCEPTION 'zero-attempt dispatch job cannot have active_attempt_id' USING ERRCODE = '23514';
  END IF;
  IF job_attempt_count > 0 AND active_attempt IS DISTINCT FROM latest_attempt_id THEN
    RAISE EXCEPTION 'dispatch job active_attempt_id must identify the latest attempt' USING ERRCODE = '23514';
  END IF;

  SELECT count(*)::integer INTO active_lease_count
  FROM call_concurrency_leases WHERE job_id = target_job_id AND released_at IS NULL;

  IF job_state = 'leased' AND (latest_attempt_state <> 'leased' OR active_lease_count <> 1) THEN
    RAISE EXCEPTION 'leased dispatch job requires one exact leased attempt and active capacity lease' USING ERRCODE = '23514';
  ELSIF job_state = 'dispatched' AND (latest_attempt_state <> 'dispatched' OR active_lease_count <> 1) THEN
    RAISE EXCEPTION 'dispatched job requires one exact dispatched attempt and active capacity lease' USING ERRCODE = '23514';
  ELSIF job_state = 'retry_wait' AND (latest_attempt_state NOT IN ('retry_wait', 'expired') OR active_lease_count <> 0) THEN
    RAISE EXCEPTION 'retry-wait job requires a failed/expired latest attempt and no active capacity lease' USING ERRCODE = '23514';
  ELSIF job_state = 'dead_letter' AND (job_attempt_count = 0 OR latest_attempt_state <> 'dead_letter' OR active_lease_count <> 0) THEN
    RAISE EXCEPTION 'dead-letter job requires a dead-letter latest attempt and no active capacity lease' USING ERRCODE = '23514';
  ELSIF job_state = 'completed' AND (job_attempt_count = 0 OR latest_attempt_state <> 'completed' OR active_lease_count <> 0) THEN
    RAISE EXCEPTION 'completed dispatch job requires a completed latest attempt and no active capacity lease' USING ERRCODE = '23514';
  ELSIF job_state = 'cancelled' AND (
    active_lease_count <> 0
    OR (job_attempt_count > 0 AND latest_attempt_state NOT IN ('cancelled', 'retry_wait', 'expired'))
  ) THEN
    RAISE EXCEPTION 'cancelled dispatch job requires no active capacity lease and a cancellation-compatible latest attempt' USING ERRCODE = '23514';
  ELSIF job_state = 'pending' AND (job_attempt_count <> 0 OR active_lease_count <> 0) THEN
    RAISE EXCEPTION 'pending dispatch job cannot have attempts or capacity' USING ERRCODE = '23514';
  END IF;

  RETURN NULL;
END $$;
