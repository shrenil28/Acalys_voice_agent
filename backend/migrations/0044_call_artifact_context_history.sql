-- Round 4D.1, part 2: structural handoff truth and durable context membership.
--
-- Records WHICH messages the runtime's own context engineering actually selected -- as
-- references, never as copies -- so a final-context artifact can be produced later without
-- recomputing the projection over a privacy-filtered set. Recomputing it would silently
-- surface messages the model never held: a mode like last-n would reach further back to make
-- up for a suppressed message, and the artifact would then claim the destination member was
-- shown something it never was.

-- --- Structural handoff truth ---------------------------------------------------------------
--
-- NOT gated by loggingEnabled or transcriptPlan.enabled. A member that keeps its words private
-- still participates in the Call's structure, and disabling a customer artifact must never make
-- the artifact system unable to describe what happened structurally.
--
-- `state` is load-bearing. `prepared` means the durable record was written but the in-memory
-- transfer had not yet been proven to happen; only `completed` is evidence that the runtime
-- transition actually linearized. A deterministic id makes a retry IDEMPOTENT; it does not make
-- a later process AUTHORIZED to promote a prepared row. Nothing in 4D ever promotes one.
CREATE TABLE call_handoff_boundaries (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  call_id text NOT NULL,
  state text NOT NULL DEFAULT 'prepared',
  handoff_number integer NOT NULL,
  from_member_name text,
  to_member_name text,
  context_plan_type text NOT NULL,
  context_plan_safe_parameters jsonb NOT NULL DEFAULT '{}'::jsonb,
  /**
   * The session's COMMIT ORDINAL at prepare time -- deliberately NOT a durable row's `sequence`.
   * The two diverge exactly when capture was suppressed, because the ordinal advances for every
   * committed message while only permitted ones become rows. Human-readable provenance only;
   * the selector reads handoff_generation and never this.
   */
  outgoing_generation_last_commit_ordinal integer,
  boundary_execution_attempt integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT call_handoff_boundaries_org_id_uidx UNIQUE (org_id, id),
  CONSTRAINT call_handoff_boundaries_call_org_fk
    FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE,
  CONSTRAINT call_handoff_boundaries_number_uidx UNIQUE (call_id, handoff_number),
  CONSTRAINT call_handoff_boundaries_state_chk CHECK (state IN ('prepared', 'completed')),
  CONSTRAINT call_handoff_boundaries_number_chk CHECK (handoff_number BETWEEN 1 AND 1000),
  CONSTRAINT call_handoff_boundaries_attempt_chk CHECK (boundary_execution_attempt BETWEEN 1 AND 1000),
  CONSTRAINT call_handoff_boundaries_member_chk CHECK (
    (from_member_name IS NULL OR length(from_member_name) <= 256)
    AND (to_member_name IS NULL OR length(to_member_name) <= 256)
  ),
  CONSTRAINT call_handoff_boundaries_plan_type_chk
    CHECK (context_plan_type IN ('full', 'none', 'last-n', 'summary', 'user-assistant', 'previous-assistant')),
  CONSTRAINT call_handoff_boundaries_params_chk
    CHECK (jsonb_typeof(context_plan_safe_parameters) = 'object'),
  CONSTRAINT call_handoff_boundaries_sequence_chk
    CHECK (outgoing_generation_last_commit_ordinal IS NULL OR outgoing_generation_last_commit_ordinal BETWEEN 0 AND 1000000)
);

CREATE INDEX call_handoff_boundaries_ordered_idx
  ON call_handoff_boundaries (org_id, call_id, handoff_number);

-- The ONLY legal mutation is prepared -> completed. Everything else about a boundary is frozen
-- the moment it is written: it is a record of a decision that already happened.
CREATE OR REPLACE FUNCTION enforce_call_handoff_boundary_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.org_id <> OLD.org_id OR NEW.call_id <> OLD.call_id
     OR NEW.handoff_number <> OLD.handoff_number
     OR NEW.context_plan_type <> OLD.context_plan_type
     OR NEW.context_plan_safe_parameters <> OLD.context_plan_safe_parameters
     OR NEW.boundary_execution_attempt <> OLD.boundary_execution_attempt
     OR NEW.from_member_name IS DISTINCT FROM OLD.from_member_name
     OR NEW.to_member_name IS DISTINCT FROM OLD.to_member_name
     OR NEW.outgoing_generation_last_commit_ordinal IS DISTINCT FROM OLD.outgoing_generation_last_commit_ordinal THEN
    RAISE EXCEPTION 'A handoff boundary is immutable except for its completion state'
      USING ERRCODE = '23514', CONSTRAINT = 'call_handoff_boundaries_immutable_chk';
  END IF;
  IF OLD.state = 'completed' AND NEW.state <> 'completed' THEN
    RAISE EXCEPTION 'A completed handoff boundary cannot be reopened'
      USING ERRCODE = '23514', CONSTRAINT = 'call_handoff_boundaries_terminal_chk';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER call_handoff_boundaries_transition_trigger
BEFORE UPDATE ON call_handoff_boundaries
FOR EACH ROW EXECUTE FUNCTION enforce_call_handoff_boundary_transition();

COMMENT ON TABLE call_handoff_boundaries IS
  'Durable structural handoff intents/results. Only state = completed is evidence that a runtime transition actually linearized; a surviving prepared row is a degraded state and is never promoted after its owning execution ends.';

-- --- Context membership ---------------------------------------------------------------------
--
-- The exact set of messages projectContext() selected, as REFERENCES. Never copies: one
-- durable content substrate, so a transcript rendering and a final-context rendering cannot
-- drift apart. A message the capture policy suppressed has no row here at all -- not a
-- placeholder, not a tombstone, because a row saying "something was here" would itself
-- disclose the conversational structure the member was configured to keep private.
CREATE TABLE call_artifact_context_snapshots (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  call_id text NOT NULL,
  handoff_boundary_id text NOT NULL,
  /**
   * The generation this membership feeds INTO. Authoritative for the final-context selector,
   * which must never infer it from whichever generation the last durable row happens to carry:
   * a fully capture-suppressed final member has zero rows of its own, and that inference would
   * silently pull the whole PREVIOUS segment into its final context.
   */
  handoff_generation integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT call_artifact_context_snapshots_org_id_uidx UNIQUE (org_id, id),
  CONSTRAINT call_artifact_context_snapshots_call_org_fk
    FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE,
  CONSTRAINT call_artifact_context_snapshots_boundary_org_fk
    FOREIGN KEY (org_id, handoff_boundary_id) REFERENCES call_handoff_boundaries (org_id, id) ON DELETE CASCADE,
  CONSTRAINT call_artifact_context_snapshots_generation_uidx UNIQUE (call_id, handoff_generation),
  CONSTRAINT call_artifact_context_snapshots_boundary_uidx UNIQUE (handoff_boundary_id),
  -- The composite-FK target for membership below.
  CONSTRAINT call_artifact_context_snapshots_org_call_id_uidx UNIQUE (org_id, call_id, id),
  CONSTRAINT call_artifact_context_snapshots_generation_chk CHECK (handoff_generation BETWEEN 1 AND 1000)
);

-- `org_id`/`call_id` are carried here so BOTH parents can be reached by a composite key that
-- includes the Call. With independent single-column FKs, a snapshot from Call X and a message
-- from Call Y would each be individually valid and the pair would be accepted -- exactly the
-- cross-Call contamination the adversarial suite probes with direct SQL. Denormalized, the
-- mismatch is unrepresentable rather than merely rejected by application code.
CREATE TABLE call_artifact_context_snapshot_messages (
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  call_id text NOT NULL,
  snapshot_id text NOT NULL,
  artifact_message_id text NOT NULL,
  /**
   * Position among the references that SURVIVED capture policy, numbered contiguously from 1 --
   * not the position in the live projection. A suppressed message leaves no gap, because a gap
   * would itself disclose that something was removed.
   */
  ordinal integer NOT NULL,

  CONSTRAINT call_artifact_context_snapshot_messages_pkey PRIMARY KEY (snapshot_id, ordinal),
  CONSTRAINT call_artifact_context_snapshot_messages_message_uidx UNIQUE (snapshot_id, artifact_message_id),
  CONSTRAINT call_artifact_context_snapshot_messages_ordinal_chk CHECK (ordinal BETWEEN 1 AND 1000000),
  CONSTRAINT call_artifact_context_snapshot_messages_snapshot_fk
    FOREIGN KEY (org_id, call_id, snapshot_id)
    REFERENCES call_artifact_context_snapshots (org_id, call_id, id) ON DELETE CASCADE,
  CONSTRAINT call_artifact_context_snapshot_messages_message_fk
    FOREIGN KEY (org_id, call_id, artifact_message_id)
    REFERENCES call_artifact_messages (org_id, call_id, id) ON DELETE RESTRICT
);

CREATE INDEX call_artifact_context_snapshot_messages_message_idx
  ON call_artifact_context_snapshot_messages (artifact_message_id);

-- Membership is a historical record; it is never edited. Rewriting a reference after the fact
-- would let the artifact claim the model was shown a message it was not.
CREATE OR REPLACE FUNCTION enforce_context_snapshot_message_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Context snapshot membership is append-only'
    USING ERRCODE = '23514', CONSTRAINT = 'call_artifact_context_snapshot_messages_append_only_chk';
END;
$$;

CREATE TRIGGER call_artifact_context_snapshot_messages_append_only_trigger
BEFORE UPDATE ON call_artifact_context_snapshot_messages
FOR EACH ROW EXECUTE FUNCTION enforce_context_snapshot_message_append_only();

COMMENT ON TABLE call_artifact_context_snapshot_messages IS
  'Ordered references to the exact capture-allowed messages the runtime context projection selected. References only -- never copies -- so there is one durable content substrate and no drift.';
