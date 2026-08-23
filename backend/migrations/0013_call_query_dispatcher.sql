-- Calls query + durable dispatcher eligibility.
-- PostgreSQL is authoritative for runtime resolution identity, dispatch ownership, capacity,
-- state history, and cleanup. Provider/media dispatch remains a later phase.

CREATE TYPE call_dispatch_job_state AS ENUM (
  'pending', 'leased', 'dispatched', 'retry_wait', 'completed', 'dead_letter', 'cancelled'
);
CREATE TYPE call_dispatch_attempt_state AS ENUM (
  'leased', 'dispatched', 'retry_wait', 'expired', 'completed', 'dead_letter', 'cancelled'
);

ALTER TABLE calls DROP CONSTRAINT calls_web_shape_chk;
ALTER TABLE calls DROP CONSTRAINT calls_requested_version_resolution_chk;

ALTER TABLE calls
  ADD COLUMN customer_phone text GENERATED ALWAYS AS (customer ->> 'number') STORED,
  ADD COLUMN duration_ms bigint GENERATED ALWAYS AS (
    CASE
      WHEN started_at IS NULL OR ended_at IS NULL THEN NULL
      ELSE GREATEST(0::bigint, (EXTRACT(EPOCH FROM (ended_at - started_at)) * 1000)::bigint)
    END
  ) STORED,
  ADD CONSTRAINT calls_type_shape_chk CHECK (
    (type = 'webCall' AND phone_number_id IS NULL AND customer IS NULL AND schedule_earliest_at IS NULL AND schedule_latest_at IS NULL)
    OR
    (type = 'outboundPhoneCall' AND phone_number_id IS NOT NULL AND customer IS NOT NULL)
    OR
    (type = 'inboundPhoneCall' AND customer IS NOT NULL AND schedule_earliest_at IS NULL AND schedule_latest_at IS NULL)
  ),
  ADD CONSTRAINT calls_requested_version_resolution_v2_chk CHECK (
    assistant_version_requested IS NULL
    OR resolved_assistant_version_label IS NULL
    OR resolved_assistant_version_label = assistant_version_requested
  );

-- Call Core resolved scheduled Calls too early. Scheduled Calls must resolve at execution
-- eligibility so current Assistant and Tool Latest selections do not freeze at schedule creation.
-- This is a one-time migration correction; request identity and transition history are unchanged.
ALTER TABLE calls DISABLE TRIGGER calls_identity_and_status_trigger;
UPDATE calls
SET resolved_assistant_version_id = NULL, resolved_assistant_version_label = NULL
WHERE status = 'scheduled' AND resolved_assistant_version_id IS NOT NULL;
ALTER TABLE calls ENABLE TRIGGER calls_identity_and_status_trigger;

CREATE INDEX calls_org_type_created_idx ON calls(org_id, type, created_at DESC, id DESC);
CREATE INDEX calls_org_customer_phone_created_idx ON calls(org_id, customer_phone, created_at DESC, id DESC) WHERE customer_phone IS NOT NULL;
CREATE INDEX calls_org_ended_reason_created_idx ON calls(org_id, ended_reason, created_at DESC, id DESC) WHERE ended_reason IS NOT NULL;
CREATE INDEX calls_org_started_idx ON calls(org_id, started_at DESC NULLS LAST, id DESC);
CREATE INDEX calls_org_duration_idx ON calls(org_id, duration_ms DESC NULLS LAST, id DESC);
CREATE INDEX calls_org_cost_idx ON calls(org_id, cost_micros DESC, id DESC);

CREATE TABLE organization_concurrency_limits (
  org_id text PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  concurrency_limit integer NOT NULL DEFAULT 10,
  last_dispatch_turn_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT organization_concurrency_limits_positive_chk CHECK (concurrency_limit >= 1 AND concurrency_limit <= 100000)
);

INSERT INTO organization_concurrency_limits (org_id, concurrency_limit)
SELECT id, 10 FROM organizations
ON CONFLICT (org_id) DO NOTHING;

CREATE OR REPLACE FUNCTION create_default_organization_concurrency_limit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO organization_concurrency_limits (org_id, concurrency_limit)
  VALUES (NEW.id, 10)
  ON CONFLICT (org_id) DO NOTHING;
  RETURN NEW;
END $$;

CREATE TRIGGER organizations_default_concurrency_trigger
AFTER INSERT ON organizations
FOR EACH ROW EXECUTE FUNCTION create_default_organization_concurrency_limit();

CREATE TABLE call_runtime_resolutions (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  call_id text NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  assistant_id text NOT NULL REFERENCES assistants(id) ON DELETE RESTRICT,
  assistant_version_id text NOT NULL REFERENCES assistant_versions(id) ON DELETE RESTRICT,
  assistant_version_label text NOT NULL,
  selected_by text NOT NULL,
  tool_versions jsonb NOT NULL DEFAULT '[]'::jsonb,
  warnings jsonb NOT NULL DEFAULT '[]'::jsonb,
  resolved_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT call_runtime_resolutions_selected_by_chk CHECK (selected_by IN ('current', 'explicit')),
  CONSTRAINT call_runtime_resolutions_version_label_chk CHECK (assistant_version_label ~ '^v[1-9][0-9]*$'),
  CONSTRAINT call_runtime_resolutions_tools_array_chk CHECK (jsonb_typeof(tool_versions) = 'array'),
  CONSTRAINT call_runtime_resolutions_warnings_array_chk CHECK (jsonb_typeof(warnings) = 'array')
);
CREATE UNIQUE INDEX call_runtime_resolutions_call_uidx ON call_runtime_resolutions(call_id);
CREATE INDEX call_runtime_resolutions_org_call_idx ON call_runtime_resolutions(org_id, call_id);
CREATE INDEX call_runtime_resolutions_assistant_version_idx ON call_runtime_resolutions(org_id, assistant_version_id);

CREATE OR REPLACE FUNCTION validate_call_runtime_resolution() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  parent_org text;
  parent_assistant text;
  parent_version_id text;
  parent_version_label text;
  version_org text;
  version_assistant text;
  version_label text;
  version_published timestamptz;
  entry jsonb;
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

  SELECT org_id, assistant_id, resolved_assistant_version_id, resolved_assistant_version_label
    INTO parent_org, parent_assistant, parent_version_id, parent_version_label
  FROM calls WHERE id = NEW.call_id;
  IF parent_org IS NULL OR parent_org <> NEW.org_id OR parent_assistant <> NEW.assistant_id THEN
    RAISE EXCEPTION 'runtime resolution must belong to the exact call organization and assistant' USING ERRCODE = '23514';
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

  RETURN NEW;
END $$;

CREATE TRIGGER call_runtime_resolutions_validation_trigger
BEFORE INSERT OR UPDATE OR DELETE ON call_runtime_resolutions
FOR EACH ROW EXECUTE FUNCTION validate_call_runtime_resolution();

CREATE TABLE call_dispatch_jobs (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  call_id text NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  state call_dispatch_job_state NOT NULL DEFAULT 'pending',
  next_eligible_at timestamptz NOT NULL DEFAULT now(),
  attempt_count integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 8,
  active_attempt_id text,
  provider_idempotency_key text NOT NULL,
  last_failure_code text,
  last_failure_message text,
  leased_at timestamptz,
  dispatched_at timestamptz,
  completed_at timestamptz,
  cancelled_at timestamptz,
  dead_lettered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT call_dispatch_jobs_attempt_count_chk CHECK (attempt_count >= 0 AND attempt_count <= max_attempts),
  CONSTRAINT call_dispatch_jobs_max_attempts_chk CHECK (max_attempts >= 1 AND max_attempts <= 100),
  CONSTRAINT call_dispatch_jobs_failure_code_chk CHECK (last_failure_code IS NULL OR length(last_failure_code) <= 128),
  CONSTRAINT call_dispatch_jobs_failure_message_chk CHECK (last_failure_message IS NULL OR length(last_failure_message) <= 1000)
);
CREATE UNIQUE INDEX call_dispatch_jobs_call_uidx ON call_dispatch_jobs(call_id);
CREATE UNIQUE INDEX call_dispatch_jobs_provider_idem_uidx ON call_dispatch_jobs(provider_idempotency_key);
CREATE INDEX call_dispatch_jobs_org_state_eligible_idx ON call_dispatch_jobs(org_id, state, next_eligible_at, created_at, id);

-- Upgrade existing Call-Core work into the durable dispatcher. Ended Calls are historical and
-- intentionally need no job. Existing scheduled/queued web/outbound Calls become claimable.
INSERT INTO call_dispatch_jobs (
  id, org_id, call_id, state, next_eligible_at, attempt_count, max_attempts,
  active_attempt_id, provider_idempotency_key, created_at, updated_at
)
SELECT
  'calldj_migrated_' || c.id,
  c.org_id,
  c.id,
  'pending'::call_dispatch_job_state,
  CASE WHEN c.status = 'scheduled' THEN COALESCE(c.schedule_earliest_at, c.created_at) ELSE c.created_at END,
  0,
  8,
  NULL,
  'acalys-call-' || c.id,
  c.created_at,
  now()
FROM calls c
WHERE c.type IN ('webCall', 'outboundPhoneCall')
  AND c.status IN ('scheduled', 'queued')
ON CONFLICT (call_id) DO NOTHING;

CREATE TABLE call_dispatch_attempts (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  job_id text NOT NULL REFERENCES call_dispatch_jobs(id) ON DELETE CASCADE,
  call_id text NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  sequence integer NOT NULL,
  state call_dispatch_attempt_state NOT NULL,
  worker_id text NOT NULL,
  lease_token_hash text,
  lease_started_at timestamptz,
  lease_expires_at timestamptz,
  provider_dispatch_id text,
  failure_code text,
  failure_message text,
  dispatched_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT call_dispatch_attempts_sequence_chk CHECK (sequence >= 1),
  CONSTRAINT call_dispatch_attempts_worker_chk CHECK (length(worker_id) BETWEEN 1 AND 200),
  CONSTRAINT call_dispatch_attempts_hash_chk CHECK (lease_token_hash IS NULL OR lease_token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT call_dispatch_attempts_lease_pair_chk CHECK (
    (lease_token_hash IS NULL AND lease_started_at IS NULL AND lease_expires_at IS NULL)
    OR
    (lease_token_hash IS NOT NULL AND lease_started_at IS NOT NULL AND lease_expires_at IS NOT NULL AND lease_expires_at > lease_started_at)
  ),
  CONSTRAINT call_dispatch_attempts_failure_code_chk CHECK (failure_code IS NULL OR length(failure_code) <= 128),
  CONSTRAINT call_dispatch_attempts_failure_message_chk CHECK (failure_message IS NULL OR length(failure_message) <= 1000)
);
CREATE UNIQUE INDEX call_dispatch_attempts_job_sequence_uidx ON call_dispatch_attempts(job_id, sequence);
CREATE INDEX call_dispatch_attempts_org_call_idx ON call_dispatch_attempts(org_id, call_id, sequence);
CREATE INDEX call_dispatch_attempts_job_state_idx ON call_dispatch_attempts(job_id, state);

ALTER TABLE call_dispatch_jobs
  ADD CONSTRAINT call_dispatch_jobs_active_attempt_fk
  FOREIGN KEY (active_attempt_id) REFERENCES call_dispatch_attempts(id) ON DELETE RESTRICT;

CREATE TABLE call_concurrency_leases (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  job_id text NOT NULL REFERENCES call_dispatch_jobs(id) ON DELETE CASCADE,
  attempt_id text NOT NULL REFERENCES call_dispatch_attempts(id) ON DELETE CASCADE,
  call_id text NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  worker_id text NOT NULL,
  lease_token_hash text NOT NULL,
  acquired_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  last_heartbeat_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz,
  release_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT call_concurrency_leases_hash_chk CHECK (lease_token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT call_concurrency_leases_expiry_chk CHECK (expires_at > acquired_at),
  CONSTRAINT call_concurrency_leases_release_pair_chk CHECK ((released_at IS NULL) = (release_reason IS NULL))
);
CREATE UNIQUE INDEX call_concurrency_leases_attempt_uidx ON call_concurrency_leases(attempt_id);
CREATE UNIQUE INDEX call_concurrency_leases_active_job_uidx ON call_concurrency_leases(job_id) WHERE released_at IS NULL;
CREATE UNIQUE INDEX call_concurrency_leases_active_call_uidx ON call_concurrency_leases(call_id) WHERE released_at IS NULL;
CREATE INDEX call_concurrency_leases_org_active_idx ON call_concurrency_leases(org_id, released_at, expires_at);
CREATE INDEX call_concurrency_leases_recovery_idx ON call_concurrency_leases(expires_at, id) WHERE released_at IS NULL;

CREATE OR REPLACE FUNCTION enforce_call_dispatch_job_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_org text;
DECLARE parent_type call_type;
BEGIN
  SELECT org_id, type INTO parent_org, parent_type FROM calls WHERE id = NEW.call_id;
  IF parent_org IS NULL OR parent_org <> NEW.org_id THEN
    RAISE EXCEPTION 'dispatch job must belong to the exact call organization' USING ERRCODE = '23514';
  END IF;
  IF parent_type = 'inboundPhoneCall' THEN
    RAISE EXCEPTION 'inbound call dispatch is not implemented in this phase' USING ERRCODE = '23514';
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

CREATE TRIGGER call_dispatch_jobs_identity_trigger
BEFORE INSERT OR UPDATE ON call_dispatch_jobs
FOR EACH ROW EXECUTE FUNCTION enforce_call_dispatch_job_identity();

CREATE OR REPLACE FUNCTION enforce_call_dispatch_attempt_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_org text;
DECLARE parent_call text;
DECLARE current_attempt_count integer;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT org_id, call_id, attempt_count INTO parent_org, parent_call, current_attempt_count
    FROM call_dispatch_jobs WHERE id = NEW.job_id FOR UPDATE;
    IF parent_org IS NULL OR parent_org <> NEW.org_id OR parent_call <> NEW.call_id THEN
      RAISE EXCEPTION 'dispatch attempt must belong to the exact job/call/organization' USING ERRCODE = '23514';
    END IF;
    IF NEW.sequence <> current_attempt_count + 1 THEN
      RAISE EXCEPTION 'dispatch attempt sequence must be contiguous' USING ERRCODE = '23514';
    END IF;
  ELSE
    IF NEW.id IS DISTINCT FROM OLD.id
      OR NEW.org_id IS DISTINCT FROM OLD.org_id
      OR NEW.job_id IS DISTINCT FROM OLD.job_id
      OR NEW.call_id IS DISTINCT FROM OLD.call_id
      OR NEW.sequence IS DISTINCT FROM OLD.sequence
      OR NEW.worker_id IS DISTINCT FROM OLD.worker_id
      OR NEW.lease_token_hash IS DISTINCT FROM OLD.lease_token_hash
      OR NEW.lease_started_at IS DISTINCT FROM OLD.lease_started_at
      OR NEW.created_at IS DISTINCT FROM OLD.created_at
    THEN
      RAISE EXCEPTION 'dispatch attempt ownership identity is immutable' USING ERRCODE = '23514';
    END IF;
    IF NEW.lease_expires_at IS DISTINCT FROM OLD.lease_expires_at THEN
      IF NEW.lease_expires_at IS NULL OR OLD.lease_expires_at IS NULL OR NEW.lease_expires_at < OLD.lease_expires_at THEN
        RAISE EXCEPTION 'heartbeat cannot clear or shorten a dispatch attempt lease' USING ERRCODE = '23514';
      END IF;
      IF OLD.state NOT IN ('leased', 'dispatched') OR NEW.state IS DISTINCT FROM OLD.state THEN
        RAISE EXCEPTION 'only an active dispatch attempt heartbeat may extend lease expiry' USING ERRCODE = '23514';
      END IF;
    END IF;
    IF OLD.state IN ('expired', 'completed', 'dead_letter', 'cancelled') AND NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'terminal dispatch attempts are immutable' USING ERRCODE = '23514';
    END IF;
    IF NEW.state IS DISTINCT FROM OLD.state AND NOT (
      (OLD.state = 'leased' AND NEW.state IN ('dispatched', 'retry_wait', 'expired', 'completed', 'dead_letter', 'cancelled'))
      OR (OLD.state = 'dispatched' AND NEW.state IN ('retry_wait', 'expired', 'completed', 'dead_letter', 'cancelled'))
      OR (OLD.state = 'retry_wait' AND NEW.state = 'cancelled')
    ) THEN
      RAISE EXCEPTION 'invalid dispatch attempt state transition % -> %', OLD.state, NEW.state USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER call_dispatch_attempts_identity_trigger
BEFORE INSERT OR UPDATE ON call_dispatch_attempts
FOR EACH ROW EXECUTE FUNCTION enforce_call_dispatch_attempt_identity();

CREATE OR REPLACE FUNCTION enforce_call_concurrency_lease() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE configured_limit integer;
DECLARE active_count integer;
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
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT concurrency_limit INTO configured_limit
    FROM organization_concurrency_limits WHERE org_id = NEW.org_id FOR UPDATE;
    IF configured_limit IS NULL THEN
      RAISE EXCEPTION 'organization concurrency allocation is missing' USING ERRCODE = '23514';
    END IF;

    SELECT org_id, call_id, active_attempt_id, state
      INTO parent_org, parent_call, parent_active_attempt, parent_state
    FROM call_dispatch_jobs WHERE id = NEW.job_id;
    SELECT org_id, call_id, job_id, lease_token_hash, worker_id, state
      INTO attempt_org, attempt_call, attempt_job, attempt_hash, attempt_worker, attempt_state
    FROM call_dispatch_attempts WHERE id = NEW.attempt_id;

    IF parent_org IS NULL OR parent_org <> NEW.org_id OR parent_call <> NEW.call_id
      OR parent_active_attempt <> NEW.attempt_id OR parent_state <> 'leased'
      OR attempt_org <> NEW.org_id OR attempt_call <> NEW.call_id OR attempt_job <> NEW.job_id
      OR attempt_hash <> NEW.lease_token_hash OR attempt_worker <> NEW.worker_id OR attempt_state <> 'leased'
    THEN
      RAISE EXCEPTION 'concurrency lease must match the exact leased job/attempt ownership identity' USING ERRCODE = '23514';
    END IF;

    SELECT count(*)::integer INTO active_count
    FROM call_concurrency_leases
    WHERE org_id = NEW.org_id AND released_at IS NULL;
    IF active_count >= configured_limit THEN
      RAISE EXCEPTION 'organization concurrency limit reached' USING ERRCODE = '23514';
    END IF;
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
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER call_concurrency_leases_identity_trigger
BEFORE INSERT OR UPDATE ON call_concurrency_leases
FOR EACH ROW EXECUTE FUNCTION enforce_call_concurrency_lease();

CREATE OR REPLACE FUNCTION reject_call_dispatch_history_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'durable Call dispatcher/runtime history cannot be deleted' USING ERRCODE = '23514';
END $$;

CREATE TRIGGER call_runtime_resolutions_no_delete_trigger
BEFORE DELETE ON call_runtime_resolutions
FOR EACH ROW EXECUTE FUNCTION reject_call_dispatch_history_delete();
CREATE TRIGGER call_dispatch_jobs_no_delete_trigger
BEFORE DELETE ON call_dispatch_jobs
FOR EACH ROW EXECUTE FUNCTION reject_call_dispatch_history_delete();
CREATE TRIGGER call_dispatch_attempts_no_delete_trigger
BEFORE DELETE ON call_dispatch_attempts
FOR EACH ROW EXECUTE FUNCTION reject_call_dispatch_history_delete();
CREATE TRIGGER call_concurrency_leases_no_delete_trigger
BEFORE DELETE ON call_concurrency_leases
FOR EACH ROW EXECUTE FUNCTION reject_call_dispatch_history_delete();

CREATE OR REPLACE FUNCTION enforce_dispatch_job_commit_consistency() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_job_id text;
DECLARE job_state call_dispatch_job_state;
DECLARE job_call_id text;
DECLARE parent_call_status call_status;
DECLARE job_attempt_count integer;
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

  SELECT state, call_id, attempt_count, active_attempt_id INTO job_state, job_call_id, job_attempt_count, active_attempt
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

CREATE CONSTRAINT TRIGGER call_dispatch_jobs_commit_consistency_trigger
AFTER INSERT OR UPDATE ON call_dispatch_jobs
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION enforce_dispatch_job_commit_consistency();
CREATE CONSTRAINT TRIGGER call_dispatch_attempts_commit_consistency_trigger
AFTER INSERT OR UPDATE ON call_dispatch_attempts
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION enforce_dispatch_job_commit_consistency();
CREATE CONSTRAINT TRIGGER call_concurrency_leases_commit_consistency_trigger
AFTER INSERT OR UPDATE ON call_concurrency_leases
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION enforce_dispatch_job_commit_consistency();

CREATE OR REPLACE FUNCTION enforce_call_dispatch_presence_consistency() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_call_id text;
DECLARE parent_type call_type;
DECLARE parent_status call_status;
DECLARE job_count integer;
BEGIN
  IF TG_TABLE_NAME = 'calls' THEN
    IF TG_OP = 'DELETE' THEN target_call_id := OLD.id; ELSE target_call_id := NEW.id; END IF;
  ELSE
    IF TG_OP = 'DELETE' THEN target_call_id := OLD.call_id; ELSE target_call_id := NEW.call_id; END IF;
  END IF;

  SELECT type, status INTO parent_type, parent_status FROM calls WHERE id = target_call_id;
  IF parent_status IS NULL THEN RETURN NULL; END IF;

  SELECT count(*)::integer INTO job_count FROM call_dispatch_jobs WHERE call_id = target_call_id;
  IF parent_type = 'inboundPhoneCall' AND job_count <> 0 THEN
    RAISE EXCEPTION 'inbound call cannot own an outbound dispatcher job' USING ERRCODE = '23514';
  END IF;
  IF parent_type IN ('webCall', 'outboundPhoneCall')
    AND parent_status IN ('scheduled', 'queued', 'ringing', 'in-progress', 'forwarding')
    AND job_count <> 1
  THEN
    RAISE EXCEPTION 'non-terminal web/outbound call must own exactly one durable dispatcher job' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER calls_dispatch_presence_consistency_trigger
AFTER INSERT OR UPDATE OF status, type ON calls
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION enforce_call_dispatch_presence_consistency();
CREATE CONSTRAINT TRIGGER call_dispatch_jobs_presence_consistency_trigger
AFTER INSERT OR DELETE ON call_dispatch_jobs
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION enforce_call_dispatch_presence_consistency();

CREATE OR REPLACE FUNCTION enforce_call_runtime_commit_consistency() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_call_id text;
DECLARE parent_status call_status;
DECLARE parent_version_id text;
DECLARE parent_version_label text;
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

  IF parent_status IN ('queued', 'ringing', 'in-progress', 'forwarding') THEN
    SELECT count(*)::integer INTO matching_count
    FROM call_runtime_resolutions
    WHERE call_id = target_call_id
      AND assistant_version_id = parent_version_id
      AND assistant_version_label = parent_version_label;
    IF matching_count <> 1 THEN
      RAISE EXCEPTION 'executable call must have one exact durable runtime resolution' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER calls_runtime_commit_consistency_trigger
AFTER INSERT OR UPDATE OF status, resolved_assistant_version_id, resolved_assistant_version_label ON calls
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION enforce_call_runtime_commit_consistency();
CREATE CONSTRAINT TRIGGER call_runtime_resolutions_commit_consistency_trigger
AFTER INSERT OR DELETE ON call_runtime_resolutions
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION enforce_call_runtime_commit_consistency();

-- Keep dispatcher cleanup in the same transaction as Call termination. Explicit cancellation
-- marks the job/attempt first; ordinary Call end completes an admitted job or cancels work that
-- never held capacity. Lock order is Call -> job -> attempt -> lease.
CREATE OR REPLACE FUNCTION cleanup_dispatch_on_call_end() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE job_row call_dispatch_jobs%ROWTYPE;
DECLARE attempt_state call_dispatch_attempt_state;
BEGIN
  IF TG_OP <> 'UPDATE' OR OLD.status = 'ended' OR NEW.status <> 'ended' THEN RETURN NEW; END IF;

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

CREATE TRIGGER calls_dispatch_cleanup_trigger
AFTER UPDATE OF status ON calls
FOR EACH ROW EXECUTE FUNCTION cleanup_dispatch_on_call_end();
