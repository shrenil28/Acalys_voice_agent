-- Durable Call core. Telephony/media execution is intentionally a later phase; this migration
-- establishes the tenant-safe resource, state machine, idempotent creation target, and the
-- minimal phone-number identity boundary required to reject cross-tenant outbound requests.

CREATE TYPE call_type AS ENUM ('webCall', 'outboundPhoneCall');
CREATE TYPE call_status AS ENUM ('scheduled', 'queued', 'ringing', 'in-progress', 'forwarding', 'ended');

CREATE TABLE phone_numbers (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider text NOT NULL,
  number text,
  sip_uri text,
  name text NOT NULL DEFAULT '',
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT phone_numbers_destination_chk CHECK ((number IS NOT NULL) <> (sip_uri IS NOT NULL))
);
CREATE INDEX phone_numbers_org_created_idx ON phone_numbers(org_id, created_at DESC);
CREATE UNIQUE INDEX phone_numbers_org_number_uidx ON phone_numbers(org_id, number) WHERE deleted_at IS NULL AND number IS NOT NULL;
CREATE UNIQUE INDEX phone_numbers_org_sip_uidx ON phone_numbers(org_id, sip_uri) WHERE deleted_at IS NULL AND sip_uri IS NOT NULL;

CREATE TABLE calls (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  batch_id text,
  created_by_actor_type text NOT NULL,
  created_by_actor_id text,
  type call_type NOT NULL,
  status call_status NOT NULL,
  assistant_id text NOT NULL REFERENCES assistants(id) ON DELETE RESTRICT,
  assistant_version_requested text,
  resolved_assistant_version_id text REFERENCES assistant_versions(id) ON DELETE RESTRICT,
  resolved_assistant_version_label text,
  phone_number_id text REFERENCES phone_numbers(id) ON DELETE RESTRICT,
  customer jsonb,
  assistant_overrides jsonb NOT NULL DEFAULT '{}'::jsonb,
  schedule_earliest_at timestamptz,
  schedule_latest_at timestamptz,
  cost_micros bigint NOT NULL DEFAULT 0,
  ended_reason text,
  started_at timestamptz,
  ended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT calls_cost_nonnegative_chk CHECK (cost_micros >= 0),
  CONSTRAINT calls_schedule_window_chk CHECK (schedule_latest_at IS NULL OR (schedule_earliest_at IS NOT NULL AND schedule_latest_at >= schedule_earliest_at)),
  CONSTRAINT calls_ended_pair_chk CHECK ((status = 'ended') = (ended_at IS NOT NULL)),
  CONSTRAINT calls_ended_reason_pair_chk CHECK ((status = 'ended') = (ended_reason IS NOT NULL)),
  CONSTRAINT calls_active_started_chk CHECK (status NOT IN ('in-progress', 'forwarding') OR started_at IS NOT NULL),
  CONSTRAINT calls_web_shape_chk CHECK (
    (type = 'webCall' AND phone_number_id IS NULL AND customer IS NULL AND schedule_earliest_at IS NULL AND schedule_latest_at IS NULL)
    OR
    (type = 'outboundPhoneCall' AND phone_number_id IS NOT NULL AND customer IS NOT NULL)
  ),
  CONSTRAINT calls_resolved_version_pair_chk CHECK ((resolved_assistant_version_id IS NULL) = (resolved_assistant_version_label IS NULL)),
  CONSTRAINT calls_requested_version_label_chk CHECK (assistant_version_requested IS NULL OR assistant_version_requested ~ '^v[1-9][0-9]*$'),
  CONSTRAINT calls_resolved_version_label_chk CHECK (resolved_assistant_version_label IS NULL OR resolved_assistant_version_label ~ '^v[1-9][0-9]*$'),
  CONSTRAINT calls_requested_version_resolution_chk CHECK (
    assistant_version_requested IS NULL
    OR (resolved_assistant_version_label IS NOT NULL AND resolved_assistant_version_label = assistant_version_requested)
  ),
  CONSTRAINT calls_executable_resolution_chk CHECK (
    status NOT IN ('queued', 'ringing', 'in-progress', 'forwarding')
    OR resolved_assistant_version_id IS NOT NULL
  )
);
CREATE INDEX calls_org_created_idx ON calls(org_id, created_at DESC, id DESC);
CREATE INDEX calls_org_assistant_created_idx ON calls(org_id, assistant_id, created_at DESC);
CREATE INDEX calls_org_phone_created_idx ON calls(org_id, phone_number_id, created_at DESC) WHERE phone_number_id IS NOT NULL;
CREATE INDEX calls_org_status_created_idx ON calls(org_id, status, created_at DESC);
CREATE INDEX calls_org_batch_idx ON calls(org_id, batch_id) WHERE batch_id IS NOT NULL;

CREATE TABLE call_state_transitions (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  call_id text NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  sequence integer NOT NULL,
  from_status call_status,
  to_status call_status NOT NULL,
  reason text,
  actor_type text NOT NULL,
  actor_id text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT call_state_transitions_sequence_chk CHECK (sequence >= 1),
  CONSTRAINT call_state_transitions_initial_chk CHECK ((sequence = 1) = (from_status IS NULL))
);
CREATE UNIQUE INDEX call_state_transitions_call_sequence_uidx ON call_state_transitions(call_id, sequence);
CREATE INDEX call_state_transitions_org_call_idx ON call_state_transitions(org_id, call_id, sequence);

CREATE OR REPLACE FUNCTION enforce_call_identity_and_status() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE assistant_org text;
DECLARE assistant_deleted_at timestamptz;
DECLARE phone_org text;
DECLARE phone_deleted_at timestamptz;
DECLARE version_org text;
DECLARE version_assistant text;
DECLARE version_label text;
DECLARE version_published_at timestamptz;
DECLARE validate_resolved_version boolean := false;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT org_id, deleted_at INTO assistant_org, assistant_deleted_at
    FROM assistants WHERE id = NEW.assistant_id;
    IF assistant_org IS NULL OR assistant_org <> NEW.org_id OR assistant_deleted_at IS NOT NULL THEN
      RAISE EXCEPTION 'call assistant must be active and belong to the call organization' USING ERRCODE = '23514';
    END IF;

    IF NEW.phone_number_id IS NOT NULL THEN
      SELECT org_id, deleted_at INTO phone_org, phone_deleted_at
      FROM phone_numbers WHERE id = NEW.phone_number_id;
      IF phone_org IS NULL OR phone_org <> NEW.org_id OR phone_deleted_at IS NOT NULL THEN
        RAISE EXCEPTION 'call phone number must be active and belong to the call organization' USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
      OR NEW.org_id IS DISTINCT FROM OLD.org_id
      OR NEW.batch_id IS DISTINCT FROM OLD.batch_id
      OR NEW.created_by_actor_type IS DISTINCT FROM OLD.created_by_actor_type
      OR NEW.created_by_actor_id IS DISTINCT FROM OLD.created_by_actor_id
      OR NEW.type IS DISTINCT FROM OLD.type
      OR NEW.assistant_id IS DISTINCT FROM OLD.assistant_id
      OR NEW.assistant_version_requested IS DISTINCT FROM OLD.assistant_version_requested
      OR NEW.phone_number_id IS DISTINCT FROM OLD.phone_number_id
      OR NEW.customer IS DISTINCT FROM OLD.customer
      OR NEW.assistant_overrides IS DISTINCT FROM OLD.assistant_overrides
      OR NEW.schedule_earliest_at IS DISTINCT FROM OLD.schedule_earliest_at
      OR NEW.schedule_latest_at IS DISTINCT FROM OLD.schedule_latest_at
      OR NEW.created_at IS DISTINCT FROM OLD.created_at
    THEN
      RAISE EXCEPTION 'call request identity is immutable' USING ERRCODE = '23514';
    END IF;

    IF OLD.resolved_assistant_version_id IS NOT NULL AND (
      NEW.resolved_assistant_version_id IS DISTINCT FROM OLD.resolved_assistant_version_id
      OR NEW.resolved_assistant_version_label IS DISTINCT FROM OLD.resolved_assistant_version_label
    ) THEN
      RAISE EXCEPTION 'resolved assistant version is immutable once selected' USING ERRCODE = '23514';
    END IF;

    IF OLD.started_at IS NOT NULL AND NEW.started_at IS DISTINCT FROM OLD.started_at THEN
      RAISE EXCEPTION 'call started_at is immutable once set' USING ERRCODE = '23514';
    END IF;
    IF NEW.started_at IS DISTINCT FROM OLD.started_at AND NOT (
      OLD.started_at IS NULL AND NEW.started_at IS NOT NULL AND NEW.status IN ('in-progress', 'forwarding', 'ended')
    ) THEN
      RAISE EXCEPTION 'call started_at may only be set when the call becomes active' USING ERRCODE = '23514';
    END IF;

    IF OLD.ended_at IS NOT NULL AND NEW.ended_at IS DISTINCT FROM OLD.ended_at THEN
      RAISE EXCEPTION 'call ended_at is immutable once set' USING ERRCODE = '23514';
    END IF;
    IF NEW.ended_at IS DISTINCT FROM OLD.ended_at AND NOT (
      OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL AND NEW.status = 'ended'
    ) THEN
      RAISE EXCEPTION 'call ended_at may only be set when the call ends' USING ERRCODE = '23514';
    END IF;

    IF OLD.status = 'ended' AND NEW.ended_reason IS DISTINCT FROM OLD.ended_reason THEN
      RAISE EXCEPTION 'call ended_reason is immutable after termination' USING ERRCODE = '23514';
    END IF;
    IF NEW.ended_reason IS DISTINCT FROM OLD.ended_reason AND NEW.status <> 'ended' THEN
      RAISE EXCEPTION 'call ended_reason may only be set when the call ends' USING ERRCODE = '23514';
    END IF;

    IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
      (OLD.status = 'scheduled' AND NEW.status IN ('queued', 'ended'))
      OR (OLD.status = 'queued' AND NEW.status IN ('ringing', 'in-progress', 'ended'))
      OR (OLD.status = 'ringing' AND NEW.status IN ('in-progress', 'ended'))
      OR (OLD.status = 'in-progress' AND NEW.status IN ('forwarding', 'ended'))
      OR (OLD.status = 'forwarding' AND NEW.status IN ('in-progress', 'ended'))
    ) THEN
      RAISE EXCEPTION 'invalid call status transition % -> %', OLD.status, NEW.status USING ERRCODE = '23514';
    END IF;
  ELSE
    IF NEW.status NOT IN ('scheduled', 'queued') THEN
      RAISE EXCEPTION 'new calls must start scheduled or queued' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.resolved_assistant_version_id IS NOT NULL THEN
    IF TG_OP = 'INSERT' THEN
      validate_resolved_version := true;
    ELSIF NEW.resolved_assistant_version_id IS DISTINCT FROM OLD.resolved_assistant_version_id THEN
      validate_resolved_version := true;
    END IF;
  END IF;

  IF validate_resolved_version THEN
    SELECT org_id, assistant_id, label, published_at
      INTO version_org, version_assistant, version_label, version_published_at
    FROM assistant_versions WHERE id = NEW.resolved_assistant_version_id;
    IF version_org IS NULL
      OR version_org <> NEW.org_id
      OR version_assistant <> NEW.assistant_id
      OR version_published_at IS NULL
      OR version_label IS DISTINCT FROM NEW.resolved_assistant_version_label
    THEN
      RAISE EXCEPTION 'resolved assistant version must be a published version of the call assistant and organization' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER calls_identity_and_status_trigger
BEFORE INSERT OR UPDATE ON calls
FOR EACH ROW EXECUTE FUNCTION enforce_call_identity_and_status();

CREATE OR REPLACE FUNCTION enforce_call_transition_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_org text;
DECLARE parent_status call_status;
DECLARE previous_status call_status;
DECLARE previous_sequence integer;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    RAISE EXCEPTION 'call state transitions are append-only' USING ERRCODE = '23514';
  END IF;
  SELECT org_id, status INTO parent_org, parent_status FROM calls WHERE id = NEW.call_id;
  IF parent_org IS NULL OR parent_org <> NEW.org_id THEN
    RAISE EXCEPTION 'call transition must belong to the call organization' USING ERRCODE = '23514';
  END IF;
  IF NEW.to_status <> parent_status THEN
    RAISE EXCEPTION 'transition target must match current call status' USING ERRCODE = '23514';
  END IF;
  SELECT sequence, to_status INTO previous_sequence, previous_status
  FROM call_state_transitions WHERE call_id = NEW.call_id ORDER BY sequence DESC LIMIT 1;
  IF previous_sequence IS NULL THEN
    IF NEW.sequence <> 1 OR NEW.from_status IS NOT NULL THEN
      RAISE EXCEPTION 'first call transition must be sequence 1 with null from_status' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.sequence <> previous_sequence + 1 OR NEW.from_status IS DISTINCT FROM previous_status THEN
    RAISE EXCEPTION 'call transition history must be contiguous' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER call_state_transitions_append_only_trigger
BEFORE INSERT OR UPDATE OR DELETE ON call_state_transitions
FOR EACH ROW EXECUTE FUNCTION enforce_call_transition_identity();


-- The parent Call row and append-only transition log must agree at COMMIT. This is a deferred
-- constraint because application code updates the current row first and appends the transition
-- immediately afterward in the same transaction. Direct SQL that changes status without history
-- therefore fails even if it bypasses the application state machine.
CREATE OR REPLACE FUNCTION enforce_call_transition_history_consistency() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE current_status call_status;
DECLARE latest_status call_status;
DECLARE latest_sequence integer;
BEGIN
  SELECT status INTO current_status FROM calls WHERE id = NEW.id;
  IF current_status IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT sequence, to_status INTO latest_sequence, latest_status
  FROM call_state_transitions
  WHERE call_id = NEW.id
  ORDER BY sequence DESC
  LIMIT 1;

  IF latest_sequence IS NULL OR latest_status IS DISTINCT FROM current_status THEN
    RAISE EXCEPTION 'call current status must match append-only transition history' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER calls_transition_history_consistency_trigger
AFTER INSERT OR UPDATE OF status ON calls
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION enforce_call_transition_history_consistency();
