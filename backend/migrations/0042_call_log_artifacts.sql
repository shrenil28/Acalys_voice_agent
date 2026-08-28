-- Round 4C.1: the durable structured call-log artifact.
--
-- TWO DIFFERENT KINDS OF LOGGING, and this table is only one of them:
--
--   PLATFORM OPERATIONAL TELEMETRY          CUSTOMER CALL LOG ARTIFACT
--   worker leases, crash codes, security    the detailed Call timeline a
--   events, dead-letter rows, audit         customer can inspect
--   ALWAYS produced                    !=   gated by loggingEnabled
--
-- Turning logging off for a payment Assistant must stop the customer artifact and must NOT
-- make a worker crash, a lease loss or a security violation invisible to Acalys operators.
-- Those live in runtime_sessions.failure_code, durable_jobs and outbox_events, and nothing
-- here touches them.
--
-- This is emphatically NOT captured application output. Nothing intercepts stdout or a logging
-- library. Only deliberately constructed, allowlisted runtime events reach this table, and the
-- allowlist is enforced by the database rather than by whichever service happens to be writing.

ALTER TYPE call_artifact_kind ADD VALUE IF NOT EXISTS 'log';

CREATE TABLE call_artifact_log_events (
  -- Derived from (org, call, execution attempt, logical event key) before the write, so a
  -- retried append recomputes the same identity and conflicts instead of duplicating an event.
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  call_id text NOT NULL,
  artifact_id text NOT NULL,

  execution_attempt integer NOT NULL,
  /**
   * Append order within the attempt.
   *
   * THE ordering authority. Wall-clock milliseconds are not: two asynchronous runtime
   * operations can complete inside the same millisecond, and a clock correction can reorder
   * them outright. Anything that needs to know what happened first reads this.
   */
  sequence integer NOT NULL,

  /**
   * The stable identity of the runtime operation this event describes -- a tool call id, a
   * message commit ordinal, a handoff generation -- plus its phase.
   *
   * Deliberately not the payload, the timestamp or the event type: two legitimate tool calls
   * in one turn can be identical in all three, and deduplicating on them would silently drop a
   * real event.
   */
  logical_event_key text NOT NULL,

  event_type text NOT NULL,
  /** Bumped when a payload shape changes, so old rows stay interpretable. */
  event_schema_version integer NOT NULL DEFAULT 1,

  /** Which member was active. Provenance for the per-member policy that admitted the event. */
  member_name text,
  assistant_version_id text,

  /** Milliseconds from the authoritative session start, on the Call's one monotonic timeline. */
  ms_from_start bigint NOT NULL,
  duration_ms bigint,
  /** Normalized, low cardinality. Never raw provider text. */
  outcome text,
  error_code text,

  /**
   * Sanitized structured metadata ONLY.
   *
   * Never a prompt, a conversation context, a request or response body, a header, a credential
   * or a tool result. What a customer needs from a log is what happened and how long it took;
   * what it said is the transcript's job, under the transcript's own separate policy.
   */
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,

  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT call_artifact_log_events_org_id_uidx UNIQUE (org_id, id),
  CONSTRAINT call_artifact_log_events_call_org_fk
    FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id)
    ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT call_artifact_log_events_artifact_org_fk
    FOREIGN KEY (org_id, artifact_id) REFERENCES call_artifacts (org_id, id)
    ON UPDATE RESTRICT ON DELETE CASCADE,
  -- Exact-once by logical identity, and separately by append position.
  CONSTRAINT call_artifact_log_events_logical_uidx UNIQUE (call_id, execution_attempt, logical_event_key),
  CONSTRAINT call_artifact_log_events_sequence_uidx UNIQUE (call_id, execution_attempt, sequence),

  CONSTRAINT call_artifact_log_events_sequence_chk CHECK (sequence BETWEEN 1 AND 1000000),
  CONSTRAINT call_artifact_log_events_attempt_chk CHECK (execution_attempt BETWEEN 1 AND 1000),
  CONSTRAINT call_artifact_log_events_schema_chk CHECK (event_schema_version BETWEEN 1 AND 1000),
  CONSTRAINT call_artifact_log_events_key_chk CHECK (logical_event_key ~ '^[a-z][a-z0-9._:-]{0,190}$'),
  CONSTRAINT call_artifact_log_events_timing_chk
    CHECK (ms_from_start >= 0 AND (duration_ms IS NULL OR duration_ms >= 0)),
  CONSTRAINT call_artifact_log_events_outcome_chk
    CHECK (outcome IS NULL OR outcome IN ('success', 'failed', 'rejected', 'aborted', 'skipped')),
  -- Low cardinality by construction: an error code that could carry provider text would become
  -- a place raw upstream errors leak into a customer-visible artifact.
  CONSTRAINT call_artifact_log_events_error_code_chk
    CHECK (error_code IS NULL OR error_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  CONSTRAINT call_artifact_log_events_payload_chk
    CHECK (jsonb_typeof(payload) = 'object' AND length(payload::text) <= 4096),
  CONSTRAINT call_artifact_log_events_member_chk
    CHECK (member_name IS NULL OR length(member_name) <= 256),

  /**
   * The event allowlist, enforced by PostgreSQL.
   *
   * Kept here as well as in TypeScript because this is the table's whole safety story: if an
   * arbitrary event type could be written, "only deliberately constructed events reach the
   * customer artifact" would be a convention rather than an invariant. A contract test parses
   * this list and compares it against the taxonomy module so the two cannot drift.
   */
  CONSTRAINT call_artifact_log_events_type_chk CHECK (event_type IN (
    'call.runtime.started',
    'call.runtime.finished',
    'conversation.user.committed',
    'conversation.assistant.committed',
    'conversation.tool_result.committed',
    'conversation.system.committed',
    'model.request.started',
    'model.request.completed',
    'model.request.failed',
    'tool.execution.started',
    'tool.execution.completed',
    'tool.execution.failed',
    'handoff.started',
    'handoff.completed',
    'handoff.rejected',
    'handoff.failed',
    'handoff.extraction.completed',
    'handoff.extraction.failed',
    'transcriber.replaced',
    'voice.synthesis.completed',
    'voice.synthesis.failed',
    'runtime.adapter.failed'
  ))
);

CREATE INDEX call_artifact_log_events_ordered_idx
  ON call_artifact_log_events (org_id, call_id, execution_attempt, sequence);
CREATE INDEX call_artifact_log_events_artifact_idx
  ON call_artifact_log_events (artifact_id, sequence);
CREATE INDEX call_artifact_log_events_type_idx
  ON call_artifact_log_events (org_id, call_id, event_type);

-- Append-only, for the same reason the transcript is: a log that can be rewritten afterwards
-- is not a record of anything.
CREATE OR REPLACE FUNCTION enforce_call_artifact_log_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Call artifact log events are append-only'
    USING ERRCODE = '23514', CONSTRAINT = 'call_artifact_log_events_append_only_chk';
END $$;

CREATE TRIGGER call_artifact_log_events_append_only_trigger
BEFORE UPDATE ON call_artifact_log_events
FOR EACH ROW EXECUTE FUNCTION enforce_call_artifact_log_append_only();

COMMENT ON TABLE call_artifact_log_events IS
  'Customer-facing structured Call log. Gated by loggingEnabled; independent of platform operational telemetry, of transcript capture and of recording.';

-- Back the Logging control the Assistant editor already exposes. Live configuration only:
-- immutable version snapshots are never rewritten, and absence is upcast on read.
UPDATE assistants
SET advanced = advanced || jsonb_build_object('loggingEnabled', true)
WHERE NOT (advanced ? 'loggingEnabled');

UPDATE assistant_drafts
SET advanced = advanced || jsonb_build_object('loggingEnabled', true)
WHERE NOT (advanced ? 'loggingEnabled');
