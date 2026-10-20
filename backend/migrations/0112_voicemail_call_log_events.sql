-- ---------------------------------------------------------------------------
-- T3 voicemail: automatic detection and delivery in the customer Call log
-- ---------------------------------------------------------------------------
--
-- What the detector decided, whether prerecorded audio could be used, and what became of the
-- message. Payloads are allowlisted metadata (kinds, reasons, sources, counts): never the audio
-- URL, the callee's words or the message. The constraint mirrors CALL_ARTIFACT_LOG_EVENT_TYPES
-- and the call-log taxonomy contract test compares the two, so it is replaced whole: 0094's list,
-- plus the four voicemail events.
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
  'runtime.adapter.failed',
  'voicemail.detection.concluded',
  'voicemail.audio.failed',
  'voicemail.delivery.completed',
  'voicemail.delivery.failed'
));
