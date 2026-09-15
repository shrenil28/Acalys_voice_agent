-- Function Tool parity P2: durable async Tool execution.
--
-- Once Acalys tells the model an async action was accepted, ending the Call cannot revoke that
-- acceptance (owner decision, 15 September 2026). Aborting a client socket cannot undo a side
-- effect that already reached the destination, so the intent is persisted BEFORE the model is
-- told, and a separate executor carries it out whether or not the Call is still live.
--
--   accepted  ->  dispatching  ->  succeeded | failed | timed_out
--
-- THE REQUEST IS CONFIGURATION-FREE AND SHORT-LIVED.
--
--   stored:      the arguments after static fields, and only the context sections the Tool's
--                opt-ins and organization policy allowed at acceptance -- AES-GCM encrypted
--   never here:  the destination URL, headers, credentials, signing secrets (resolved again at
--                dispatch, through the same resolver the worker uses)
--   purged:      the moment the execution reaches a terminal state

CREATE TABLE tool_executions (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  call_id text NOT NULL REFERENCES calls (id) ON DELETE CASCADE,
  tool_id text NOT NULL,
  tool_version_id text NOT NULL REFERENCES tool_versions (id) ON DELETE RESTRICT,
  -- The model's own call id: the logical identity of this execution within the Call.
  tool_call_id text NOT NULL,
  tool_name text NOT NULL,
  state text NOT NULL DEFAULT 'accepted',
  attempts integer NOT NULL DEFAULT 0,
  worker_id text,
  lease_token_hash text,
  lease_expires_at timestamptz,
  accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deadline_at timestamptz NOT NULL,
  dispatched_at timestamptz,
  completed_at timestamptz,
  -- Whether the member active at acceptance allowed Call logging. Decided then, never later.
  logging_enabled boolean NOT NULL,
  member_name text,
  assistant_version_id text,
  request_ciphertext text,
  request_iv text,
  request_tag text,
  request_key_version integer,
  outcome_code text,
  status_code integer,
  duration_ms bigint,
  response_bytes integer,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),

  CONSTRAINT tool_executions_call_tool_call_uidx UNIQUE (call_id, tool_call_id),
  CONSTRAINT tool_executions_state_chk
    CHECK (state IN ('accepted', 'dispatching', 'succeeded', 'failed', 'timed_out')),
  CONSTRAINT tool_executions_attempts_chk CHECK (attempts BETWEEN 0 AND 1),
  -- The owner's ceiling: an async Tool waits at most 300 seconds, measured from acceptance.
  CONSTRAINT tool_executions_deadline_chk
    CHECK (deadline_at > accepted_at AND deadline_at <= accepted_at + interval '300 seconds'),
  CONSTRAINT tool_executions_identity_chk
    CHECK (char_length(tool_call_id) BETWEEN 1 AND 256 AND char_length(tool_name) BETWEEN 1 AND 128),
  -- An encrypted envelope is whole or absent: a partial one cannot be decrypted and cannot be
  -- told apart from tampering.
  CONSTRAINT tool_executions_request_envelope_chk CHECK (
    (request_ciphertext IS NULL AND request_iv IS NULL AND request_tag IS NULL AND request_key_version IS NULL)
    OR (request_ciphertext IS NOT NULL AND request_iv IS NOT NULL AND request_tag IS NOT NULL AND request_key_version IS NOT NULL)
  ),
  -- Live work carries its request; finished work never does.
  CONSTRAINT tool_executions_request_lifetime_chk CHECK (
    (state IN ('accepted', 'dispatching') AND request_ciphertext IS NOT NULL AND completed_at IS NULL)
    OR (state IN ('succeeded', 'failed', 'timed_out') AND request_ciphertext IS NULL AND completed_at IS NOT NULL
        AND outcome_code IS NOT NULL AND worker_id IS NULL AND lease_token_hash IS NULL AND lease_expires_at IS NULL)
  ),
  -- A lease is held only while dispatching, and wholly.
  CONSTRAINT tool_executions_lease_chk CHECK (
    (state = 'dispatching' AND worker_id IS NOT NULL AND lease_token_hash IS NOT NULL AND lease_expires_at IS NOT NULL)
    OR (state <> 'dispatching' AND worker_id IS NULL AND lease_token_hash IS NULL AND lease_expires_at IS NULL)
  ),
  CONSTRAINT tool_executions_outcome_code_chk CHECK (
    outcome_code IS NULL OR outcome_code IN (
      'delivered', 'http_status', 'unreachable', 'tool_reported_error', 'invalid_response',
      'deadline_exceeded', 'destination_unresolvable', 'request_unreadable', 'executor_lost'
    )
  ),
  CONSTRAINT tool_executions_measurements_chk CHECK (
    (status_code IS NULL OR status_code BETWEEN 100 AND 599)
    AND (duration_ms IS NULL OR duration_ms >= 0)
    AND (response_bytes IS NULL OR response_bytes >= 0)
  )
);

CREATE INDEX tool_executions_claim_idx
  ON tool_executions (accepted_at, id) WHERE state = 'accepted';
CREATE INDEX tool_executions_lease_recovery_idx
  ON tool_executions (lease_expires_at) WHERE state = 'dispatching';
CREATE INDEX tool_executions_call_idx
  ON tool_executions (org_id, call_id, accepted_at);

COMMENT ON TABLE tool_executions IS
  'Durable async Function Tool executions. Accepted before the model is acknowledged; carried out by the tool-execution worker independently of the Call. The encrypted request is purged at any terminal state.';

-- ---------------------------------------------------------------------------
-- Call log events for async Tools
-- ---------------------------------------------------------------------------
--
-- The live session records `tool.execution.accepted`; the tool-execution worker records the
-- terminal event, including `tool.execution.timed_out`. The constraint mirrors
-- CALL_ARTIFACT_LOG_EVENT_TYPES and the call-log taxonomy contract test compares the two, so it is
-- replaced whole: 0042's list, plus the two new types.
ALTER TABLE call_artifact_log_events DROP CONSTRAINT call_artifact_log_events_type_chk;
ALTER TABLE call_artifact_log_events ADD CONSTRAINT call_artifact_log_events_type_chk CHECK (event_type IN (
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
  'tool.execution.accepted',
  'tool.execution.timed_out',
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
));

-- ---------------------------------------------------------------------------
-- A reserved execution attempt for events recorded outside any live execution
-- ---------------------------------------------------------------------------
--
-- A live session numbers its Call log events with an in-memory counter per execution attempt
-- (1-1000). An async Tool finishing after the caller hung up must not share that numbering, or its
-- sequence could collide with a session still appending. Attempt 1001 is reserved for such
-- detached writers: no live execution can reach it (claim refuses beyond 1000), and it orders after
-- every live attempt.
ALTER TABLE call_artifact_log_events DROP CONSTRAINT call_artifact_log_events_attempt_chk;
ALTER TABLE call_artifact_log_events ADD CONSTRAINT call_artifact_log_events_attempt_chk
  CHECK (execution_attempt BETWEEN 1 AND 1001);
