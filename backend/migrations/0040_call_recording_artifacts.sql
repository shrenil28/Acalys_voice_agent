-- Round 4A.1: the durable recording lifecycle.
--
-- Recording is modelled as a DESIRED state that a coordinator converges toward, never as
-- pause/resume calls issued at a provider. Physical recorders (LiveKit Egress among them)
-- expose start and stop, not pause, so "recording was paused" is represented the only way it
-- can be represented honestly: as an ordered sequence of started and stopped segments.
--
-- Three states are deliberately distinct and never assumed equal:
--   desired   -- what the admitted Call policy asks for
--   observed  -- what the external provider actually has
--   durable   -- what these tables say happened
-- The coordinator's whole job is reconciling those three, which is only possible if the
-- durable side can express "we asked the provider to start and do not yet know the outcome".
-- That is what the `starting` and `stopping` states are for; they are not decoration.
--
-- NOTE ON PHYSICAL OUTPUT: this migration models the lifecycle. It does NOT imply a
-- production storage sink exists. Until one does, no segment can legitimately leave `planned`
-- in a production deployment, and the capability report says so.

-- Composite parents. Every child below is org-scoped through its parent so that no artifact,
-- and no segment, can be attached to another organization's Call even through direct SQL.
ALTER TABLE calls
  ADD CONSTRAINT calls_org_id_uidx UNIQUE (org_id, id);

CREATE TYPE call_artifact_kind AS ENUM ('recording');

-- Rollup of the segments beneath it. The artifact is the thing a customer asks about
-- ("is there a recording of this Call"); the segments are how it was physically produced.
CREATE TYPE call_artifact_state AS ENUM (
  'pending',      -- durable intent exists, nothing has been produced yet
  'recording',    -- at least one segment is live
  'finalizing',   -- the Call is over; segments are being converged to terminal states
  'finalized',    -- terminal, and the durable record is complete
  'failed'        -- terminal, and the durable record is known-incomplete
);

CREATE TYPE call_recording_segment_state AS ENUM (
  'planned',      -- committed BEFORE any provider contact. Proves nothing external exists yet.
  'starting',     -- committed BEFORE the start call. An external operation MAY exist.
  'active',       -- the provider confirmed a running operation and its identity is durable
  'stopping',     -- committed BEFORE the stop call. The operation MAY already have stopped.
  'finalized',    -- the provider confirmed the operation completed
  'failed',       -- terminal: the provider reported failure
  'abandoned',    -- terminal: provider state could not be determined within the retry budget
  'cancelled'     -- terminal: planned but never started, and no longer wanted
);

CREATE TABLE call_artifacts (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  call_id text NOT NULL,
  kind call_artifact_kind NOT NULL,
  state call_artifact_state NOT NULL DEFAULT 'pending',

  -- The DESIRED side of the invariant, and the only place it is authoritative. It is derived
  -- once from the admitted (frozen) Assistant policy and stored here, so that editing the
  -- Assistant mid-Call cannot retroactively change whether this Call was being recorded.
  desired_recording boolean NOT NULL,

  -- The frozen policy this artifact was derived from, kept verbatim for explainability. This
  -- is evidence, not an input: nothing re-reads it to make a decision.
  admitted_plan jsonb NOT NULL DEFAULT '{}'::jsonb,

  -- Logical storage profile only. Never a bucket, endpoint, key, or credential: the domain
  -- layer is not permitted to know how bytes are physically stored.
  storage_profile text,

  next_segment_sequence integer NOT NULL DEFAULT 1,
  failure_code text,
  failure_message text,
  finalized_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT call_artifacts_org_id_uidx UNIQUE (org_id, id),
  CONSTRAINT call_artifacts_call_org_fk
    FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id)
    ON UPDATE RESTRICT ON DELETE CASCADE,
  -- Exactly one artifact of a kind per Call. This is what makes the artifact id derivable
  -- from (org, call, kind) rather than random, and therefore reproducible after a crash.
  CONSTRAINT call_artifacts_call_kind_uidx UNIQUE (call_id, kind),
  CONSTRAINT call_artifacts_admitted_plan_object_chk CHECK (jsonb_typeof(admitted_plan) = 'object'),
  CONSTRAINT call_artifacts_sequence_chk CHECK (next_segment_sequence BETWEEN 1 AND 10000),
  CONSTRAINT call_artifacts_storage_profile_chk
    CHECK (storage_profile IS NULL OR storage_profile ~ '^[a-z][a-z0-9-]{0,62}$'),
  -- A Call that was never asked to record must not be able to claim it recorded something.
  CONSTRAINT call_artifacts_desired_state_chk
    CHECK (desired_recording OR state <> 'recording'),
  CONSTRAINT call_artifacts_terminal_chk CHECK (
    (state IN ('finalized', 'failed')) = (finalized_at IS NOT NULL)
  )
);

CREATE INDEX call_artifacts_org_call_idx ON call_artifacts (org_id, call_id);
CREATE INDEX call_artifacts_open_idx ON call_artifacts (state, updated_at)
  WHERE state NOT IN ('finalized', 'failed');

CREATE TABLE call_recording_segments (
  -- Deterministic, derived from (org, call, artifact, sequence) before any provider is
  -- contacted. A restarted worker recomputes exactly this id, which is what lets it find the
  -- row it may have already written, and what lets it recognise its own external operation.
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  call_id text NOT NULL,
  artifact_id text NOT NULL,
  sequence integer NOT NULL,
  state call_recording_segment_state NOT NULL DEFAULT 'planned',

  -- The logical operation identity handed to the provider as correlation metadata and
  -- embedded in the server-generated object key. Reconciliation matches on THIS, never on
  -- "whatever recording happens to exist in the room", so a foreign or concurrent recording
  -- can never be adopted as ours.
  operation_key text NOT NULL,

  provider text NOT NULL,
  -- Null until the provider's own identifier has been durably persisted. Every state that
  -- asserts an external operation exists requires it (enforced by trigger below).
  provider_operation_id text,

  -- The safe, core-visible half of the storage target. Credentials, signed URLs and
  -- provider-specific output structures are resolved on the infrastructure side and are
  -- deliberately absent here.
  storage_target jsonb NOT NULL DEFAULT '{}'::jsonb,

  -- Fencing evidence: which execution attempt last moved this row, for forensics. Authority
  -- itself is proved against runtime_sessions inside the writing transaction, not from here.
  owner_worker_id text,
  owner_execution_attempt integer,

  start_attempts integer NOT NULL DEFAULT 0,
  stop_attempts integer NOT NULL DEFAULT 0,
  adopted boolean NOT NULL DEFAULT false,

  requested_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  stop_requested_at timestamptz,
  ended_at timestamptz,
  duration_ms bigint,
  failure_code text,
  failure_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT call_recording_segments_org_id_uidx UNIQUE (org_id, id),
  CONSTRAINT call_recording_segments_artifact_org_fk
    FOREIGN KEY (org_id, artifact_id) REFERENCES call_artifacts (org_id, id)
    ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT call_recording_segments_call_org_fk
    FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id)
    ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT call_recording_segments_artifact_sequence_uidx UNIQUE (artifact_id, sequence),
  -- Globally unique: two rows must never claim the same external operation identity.
  CONSTRAINT call_recording_segments_operation_key_uidx UNIQUE (operation_key),
  CONSTRAINT call_recording_segments_sequence_chk CHECK (sequence BETWEEN 1 AND 10000),
  CONSTRAINT call_recording_segments_operation_key_chk CHECK (operation_key ~ '^[a-z0-9][a-z0-9._:-]{7,127}$'),
  CONSTRAINT call_recording_segments_provider_chk CHECK (provider ~ '^[a-z][a-z0-9_-]{0,31}$'),
  -- 255, not 256: PostgreSQL's regex engine caps a bounded repetition at 255, and {1,256}
  -- is not a stricter rule, it is a constraint that throws at every write.
  CONSTRAINT call_recording_segments_provider_operation_chk
    CHECK (provider_operation_id IS NULL OR provider_operation_id ~ '^[A-Za-z0-9._:-]{1,255}$'),
  CONSTRAINT call_recording_segments_storage_target_object_chk
    CHECK (jsonb_typeof(storage_target) = 'object'),
  CONSTRAINT call_recording_segments_attempts_chk
    CHECK (start_attempts BETWEEN 0 AND 1000 AND stop_attempts BETWEEN 0 AND 1000),
  CONSTRAINT call_recording_segments_duration_chk
    CHECK (duration_ms IS NULL OR duration_ms >= 0),
  CONSTRAINT call_recording_segments_ended_chk CHECK (
    (state IN ('finalized', 'failed', 'abandoned', 'cancelled')) = (ended_at IS NOT NULL)
  )
);

-- THE one-active-segment invariant. Expressed over every non-terminal state, so a second
-- segment cannot even be PLANNED while one is still open. Without this, a retry that failed
-- to observe an existing segment would silently produce two parallel recordings of the same
-- conversation.
CREATE UNIQUE INDEX call_recording_segments_single_open_uidx
  ON call_recording_segments (artifact_id)
  WHERE state IN ('planned', 'starting', 'active', 'stopping');

CREATE INDEX call_recording_segments_org_call_idx
  ON call_recording_segments (org_id, call_id, sequence);
CREATE INDEX call_recording_segments_open_idx
  ON call_recording_segments (state, updated_at)
  WHERE state IN ('planned', 'starting', 'active', 'stopping');

-- The state machine, enforced by PostgreSQL rather than only by the service that happens to
-- be writing. A reconciler recovering from a crash is exactly the code most likely to hold a
-- stale view of the world, so the illegal transition it might attempt has to be refused by
-- the database, not by the process attempting it.
CREATE OR REPLACE FUNCTION enforce_call_recording_segment_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  legal boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'planned' THEN
      RAISE EXCEPTION 'A recording segment must be created in the planned state, not %', NEW.state
        USING ERRCODE = '23514', CONSTRAINT = 'call_recording_segments_initial_state_chk';
    END IF;
    RETURN NEW;
  END IF;

  -- Identity is immutable. If any of this could be rewritten, the deterministic identity that
  -- reconciliation depends on would stop being deterministic.
  IF NEW.id <> OLD.id OR NEW.org_id <> OLD.org_id OR NEW.call_id <> OLD.call_id
     OR NEW.artifact_id <> OLD.artifact_id OR NEW.sequence <> OLD.sequence
     OR NEW.operation_key <> OLD.operation_key OR NEW.provider <> OLD.provider THEN
    RAISE EXCEPTION 'A recording segment identity is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'call_recording_segments_identity_immutable_chk';
  END IF;

  -- A provider operation id, once durable, is the proof used to stop and to re-describe that
  -- exact operation. Repointing it would let a later write silently retarget a live recorder.
  IF OLD.provider_operation_id IS NOT NULL
     AND NEW.provider_operation_id IS DISTINCT FROM OLD.provider_operation_id THEN
    RAISE EXCEPTION 'A durable provider operation identity cannot be repointed'
      USING ERRCODE = '23514', CONSTRAINT = 'call_recording_segments_provider_operation_immutable_chk';
  END IF;

  IF NEW.state = OLD.state THEN
    RETURN NEW;
  END IF;

  legal := CASE OLD.state
    WHEN 'planned'  THEN NEW.state IN ('starting', 'cancelled', 'failed')
    -- No path back to `planned`: once the provider may have been contacted, pretending it was
    -- not is precisely the mistake that produces a second physical recording.
    WHEN 'starting' THEN NEW.state IN ('active', 'finalized', 'failed', 'abandoned')
    WHEN 'active'   THEN NEW.state IN ('stopping', 'finalized', 'failed')
    WHEN 'stopping' THEN NEW.state IN ('finalized', 'failed', 'abandoned')
    ELSE false
  END;

  IF NOT legal THEN
    RAISE EXCEPTION 'Illegal recording segment transition % -> %', OLD.state, NEW.state
      USING ERRCODE = '23514', CONSTRAINT = 'call_recording_segments_transition_chk';
  END IF;

  -- Any state that asserts an external operation exists must carry its identity. This is what
  -- makes "active but we do not know what to stop" unrepresentable.
  IF NEW.state IN ('active', 'stopping') AND NEW.provider_operation_id IS NULL THEN
    RAISE EXCEPTION 'State % requires a durable provider operation identity', NEW.state
      USING ERRCODE = '23514', CONSTRAINT = 'call_recording_segments_operation_identity_chk';
  END IF;

  -- Reaching `finalized` from `starting` is legitimate (a crash can hide the whole active
  -- window), but only when the provider identity was learned in the same write.
  IF NEW.state = 'finalized' AND NEW.provider_operation_id IS NULL THEN
    RAISE EXCEPTION 'A finalized recording segment requires a provider operation identity'
      USING ERRCODE = '23514', CONSTRAINT = 'call_recording_segments_operation_identity_chk';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER call_recording_segments_transition_trigger
BEFORE INSERT OR UPDATE ON call_recording_segments
FOR EACH ROW EXECUTE FUNCTION enforce_call_recording_segment_transition();

CREATE OR REPLACE FUNCTION enforce_call_artifact_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  legal boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'pending' THEN
      RAISE EXCEPTION 'A Call artifact must be created in the pending state, not %', NEW.state
        USING ERRCODE = '23514', CONSTRAINT = 'call_artifacts_initial_state_chk';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.id <> OLD.id OR NEW.org_id <> OLD.org_id OR NEW.call_id <> OLD.call_id
     OR NEW.kind <> OLD.kind THEN
    RAISE EXCEPTION 'A Call artifact identity is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'call_artifacts_identity_immutable_chk';
  END IF;

  -- The admitted policy is frozen evidence. Recomputing it later from a mutable Assistant is
  -- the exact failure Round 3 removed from Squads; it must not reappear here.
  IF NEW.desired_recording <> OLD.desired_recording OR NEW.admitted_plan <> OLD.admitted_plan THEN
    RAISE EXCEPTION 'The admitted recording policy of a Call artifact is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'call_artifacts_admitted_policy_immutable_chk';
  END IF;

  -- Monotonic: a sequence counter that could go backwards would re-mint an identity that has
  -- already been handed to a provider.
  IF NEW.next_segment_sequence < OLD.next_segment_sequence THEN
    RAISE EXCEPTION 'A Call artifact segment sequence cannot move backwards'
      USING ERRCODE = '23514', CONSTRAINT = 'call_artifacts_sequence_monotonic_chk';
  END IF;

  IF NEW.state = OLD.state THEN
    RETURN NEW;
  END IF;

  legal := CASE OLD.state
    WHEN 'pending'    THEN NEW.state IN ('recording', 'finalizing', 'finalized', 'failed')
    WHEN 'recording'  THEN NEW.state IN ('pending', 'finalizing', 'failed')
    WHEN 'finalizing' THEN NEW.state IN ('finalized', 'failed')
    ELSE false
  END;

  IF NOT legal THEN
    RAISE EXCEPTION 'Illegal Call artifact transition % -> %', OLD.state, NEW.state
      USING ERRCODE = '23514', CONSTRAINT = 'call_artifacts_transition_chk';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER call_artifacts_transition_trigger
BEFORE INSERT OR UPDATE ON call_artifacts
FOR EACH ROW EXECUTE FUNCTION enforce_call_artifact_transition();

-- A finalized artifact must not be sitting on top of an unresolved segment. Deferred, because
-- the coordinator legitimately closes the last segment and the artifact in one transaction.
CREATE OR REPLACE FUNCTION enforce_call_artifact_finalization() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state IN ('finalized', 'failed') AND EXISTS (
    SELECT 1 FROM call_recording_segments s
    WHERE s.artifact_id = NEW.id
      AND s.state IN ('planned', 'starting', 'active', 'stopping')
  ) THEN
    RAISE EXCEPTION 'A Call artifact cannot reach % while a recording segment is still open', NEW.state
      USING ERRCODE = '23514', CONSTRAINT = 'call_artifacts_open_segment_chk';
  END IF;
  RETURN NEW;
END $$;

CREATE CONSTRAINT TRIGGER call_artifacts_finalization_trigger
AFTER INSERT OR UPDATE ON call_artifacts
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION enforce_call_artifact_finalization();

COMMENT ON TABLE call_artifacts IS
  'Durable per-Call artifact truth. desired_recording is frozen at admission and never re-derived.';
COMMENT ON TABLE call_recording_segments IS
  'Ordered physical recording segments. Pause/resume is modelled as stop/start, because recorders expose start and stop.';
COMMENT ON COLUMN call_recording_segments.operation_key IS
  'Deterministic logical operation identity; the basis for crash adoption and for the server-generated object key.';
