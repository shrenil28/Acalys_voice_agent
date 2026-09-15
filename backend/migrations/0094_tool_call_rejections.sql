-- ---------------------------------------------------------------------------
-- Function Tool parity P5: a reusable Tool call refused by its rejection plan
-- ---------------------------------------------------------------------------
--
-- A rejection is a decision, not a failure: nothing was sent, accepted or left on a mailbox, so it is
-- recorded as its own Call log event rather than as `tool.execution.failed`. The constraint mirrors
-- CALL_ARTIFACT_LOG_EVENT_TYPES and the call-log taxonomy contract test compares the two, so it is
-- replaced whole: 0092's list, plus `tool.execution.rejected`.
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
  'tool.execution.rejected',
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
