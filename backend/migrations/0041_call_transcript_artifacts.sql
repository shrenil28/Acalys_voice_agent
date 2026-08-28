-- Round 4B: the durable transcript artifact primitive.
--
-- The governing distinction, which the schema is shaped to preserve:
--
--   EPHEMERAL CANONICAL RUNTIME HISTORY   !=   DURABLE TRANSCRIPT ARTIFACT
--   everything the model, handoff logic        only content whose effective artifact
--   and variable extraction need               policy permits capture
--
-- A member configured with transcript capture off must still be reasoned about by the runtime
-- and must still leave nothing durable behind. Deriving the artifact by dumping the session's
-- history at the end of a Call would defeat that -- and would also be incomplete, because the
-- session replaces its history at every handoff.

-- --- 1. The artifact table becomes genuinely multi-kind -------------------------------------
--
-- `desired_recording` was the right name while recording was the only artifact. Transcript is
-- the second kind and logging will be the third, and a per-kind boolean column for each would
-- turn one table into three overlapping ones. The column always meant "what the admitted
-- policy asked this artifact to do", so it is renamed to say that.
ALTER TABLE call_artifacts RENAME COLUMN desired_recording TO desired_capture;

ALTER TABLE call_artifacts
  DROP CONSTRAINT call_artifacts_desired_state_chk,
  ADD CONSTRAINT call_artifacts_desired_state_chk
    CHECK (desired_capture OR state <> 'recording');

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
  IF NEW.desired_capture <> OLD.desired_capture OR NEW.admitted_plan <> OLD.admitted_plan THEN
    RAISE EXCEPTION 'The admitted recording policy of a Call artifact is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'call_artifacts_admitted_policy_immutable_chk';
  END IF;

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

COMMENT ON COLUMN call_artifacts.desired_capture IS
  'What the admitted policy asked this artifact to produce. Frozen at admission, never re-derived.';

-- Safe inside this transaction: PostgreSQL only forbids USING a new enum value in the
-- transaction that adds it, and nothing here writes one.
ALTER TYPE call_artifact_kind ADD VALUE IF NOT EXISTS 'transcript';

-- --- 2. The durable conversation-message substrate ------------------------------------------
--
-- Rows, not one growing JSON array on `calls`: concurrent append safety, crash recovery,
-- ordered reads at any size, and -- the reason that matters most here -- a per-message capture
-- decision. A single blob could not express "this message was permitted and that one was not".
--
-- This is ONE source of truth. `transcript`, `messages` and OpenAI-formatted views are
-- renderings over these rows, never independently stored copies that can drift apart.
CREATE TABLE call_artifact_messages (
  -- Derived from (org, call, execution attempt, ordinal) before the row is written, so a
  -- retried write recomputes the same identity instead of appending the utterance twice.
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  call_id text NOT NULL,
  artifact_id text NOT NULL,

  /**
   * Which media-worker execution produced this message.
   *
   * A re-claimed execution restarts the conversation with an empty history, so its messages
   * are genuinely new rather than duplicates of the previous attempt's. Carrying the attempt
   * makes that distinction explicit instead of leaving it implied by ordering.
   */
  execution_attempt integer NOT NULL,
  /**
   * The commit ordinal within the attempt: every message the runtime commits takes the next
   * one, whether or not policy permits capturing it. Gaps are therefore meaningful and honest
   * -- they mark where a member with capture disabled was speaking -- and they are what keeps
   * the logical identity of a permitted message stable regardless of what came before it.
   */
  sequence integer NOT NULL,

  role text NOT NULL,
  content text NOT NULL,
  /** Present only on an assistant message that requested tools. */
  tool_calls jsonb,
  /** Present only on a tool result. */
  tool_call_id text,
  is_error boolean NOT NULL DEFAULT false,

  /**
   * Capture-time provenance, so a future engineer can explain why this message exists.
   *
   * The speaker LABEL is resolved at capture and stored, while `role` keeps the semantic
   * identity. A Squad may run "Concierge" and then "Payments" within one Call, and renaming
   * either afterwards must not retroactively relabel what was already said.
   */
  member_name text,
  assistant_version_id text,
  speaker_label text,

  /** Milliseconds from the authoritative session start. One timeline per Call. */
  ms_from_start bigint NOT NULL,
  duration_ms bigint,

  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT call_artifact_messages_org_id_uidx UNIQUE (org_id, id),
  CONSTRAINT call_artifact_messages_call_org_fk
    FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id)
    ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT call_artifact_messages_artifact_org_fk
    FOREIGN KEY (org_id, artifact_id) REFERENCES call_artifacts (org_id, id)
    ON UPDATE RESTRICT ON DELETE CASCADE,
  -- THE exact-once invariant. One logical runtime message, one durable row -- enforced by the
  -- database rather than by the producer remembering what it already wrote. Deliberately NOT
  -- keyed on content: "Okay." is a legitimate thing to say twice.
  CONSTRAINT call_artifact_messages_logical_uidx UNIQUE (call_id, execution_attempt, sequence),

  CONSTRAINT call_artifact_messages_role_chk
    CHECK (role IN ('user', 'assistant', 'tool', 'system')),
  CONSTRAINT call_artifact_messages_sequence_chk CHECK (sequence BETWEEN 1 AND 1000000),
  CONSTRAINT call_artifact_messages_attempt_chk CHECK (execution_attempt BETWEEN 1 AND 1000),
  -- Bounded, and bounded generously: this is customer conversation data, and silently
  -- truncating it would be worse than refusing the write and recording the failure.
  CONSTRAINT call_artifact_messages_content_chk CHECK (length(content) <= 262144),
  CONSTRAINT call_artifact_messages_speaker_chk
    CHECK (speaker_label IS NULL OR length(speaker_label) <= 256),
  CONSTRAINT call_artifact_messages_member_chk
    CHECK (member_name IS NULL OR length(member_name) <= 256),
  CONSTRAINT call_artifact_messages_timing_chk
    CHECK (ms_from_start >= 0 AND (duration_ms IS NULL OR duration_ms >= 0)),
  CONSTRAINT call_artifact_messages_tool_calls_chk
    CHECK (tool_calls IS NULL OR jsonb_typeof(tool_calls) = 'array'),
  -- Only an assistant message may carry requests, and only a tool message may answer one.
  CONSTRAINT call_artifact_messages_tool_shape_chk CHECK (
    (tool_calls IS NULL OR role = 'assistant')
    AND (tool_call_id IS NULL OR role = 'tool')
  )
);

CREATE INDEX call_artifact_messages_ordered_idx
  ON call_artifact_messages (org_id, call_id, execution_attempt, sequence);
CREATE INDEX call_artifact_messages_artifact_idx
  ON call_artifact_messages (artifact_id, sequence);

-- Append-only. A transcript that could be edited after the fact is not evidence of anything,
-- and nothing in the product has a reason to rewrite what was said.
CREATE OR REPLACE FUNCTION enforce_call_artifact_message_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Call artifact messages are append-only'
    USING ERRCODE = '23514', CONSTRAINT = 'call_artifact_messages_append_only_chk';
END $$;

CREATE TRIGGER call_artifact_messages_append_only_trigger
BEFORE UPDATE ON call_artifact_messages
FOR EACH ROW EXECUTE FUNCTION enforce_call_artifact_message_append_only();

COMMENT ON TABLE call_artifact_messages IS
  'Durable, append-only conversation substrate. Only messages whose effective artifact policy permitted capture appear here; sequence gaps mark permitted omissions.';

-- --- 3. Back the Transcript control the Assistant editor already exposes --------------------
--
-- The editor has shipped a Transcript toggle whose own description promises per-member Squad
-- privacy, and nothing persisted it. Backfilled onto live configuration only: immutable
-- version snapshots are never rewritten, and a snapshot published without a transcript plan is
-- upcast on read instead.
UPDATE assistants
SET advanced = advanced || jsonb_build_object(
      'transcriptPlan',
      jsonb_build_object('enabled', true, 'assistantName', '', 'userName', '')
    )
WHERE NOT (advanced ? 'transcriptPlan');

UPDATE assistant_drafts
SET advanced = advanced || jsonb_build_object(
      'transcriptPlan',
      jsonb_build_object('enabled', true, 'assistantName', '', 'userName', '')
    )
WHERE NOT (advanced ? 'transcriptPlan');
