-- T5 call transfer: the durable transfer operation, and its Call log events.
--
-- A transfer hands a live Call's caller to a destination published on a transferCall Tool. It is
-- durable for the same reason an outbound dial is: its side effects (a SIP REFER to the carrier,
-- or a new PSTN leg dialled into the room) are external, may be ambiguous, and must never be
-- repeated because a worker restarted. At most one transfer is live per Call.
--
--   requested  intent committed; policy and budget checked and reserved
--   referring  a SIP REFER was sent for the caller's leg          (verb refer)
--   dialing    the destination is being dialled into the room      (verb dial)
--   referred   the carrier accepted the REFER: the caller has left Acalys
--   bridged    the destination answered and is talking to the caller in the room
--   completed  a bridged transfer ended (either side hung up, or the Call ended)
--   failed     the destination did not take the call; the caller is still with the Assistant
--   canceled   the Call ended before the transfer settled
--
-- The destination is the customer's own configured target (a business number or SIP URI), not
-- the caller's number; it is recorded because it is what was dialled and what is billed.
CREATE TABLE call_transfers (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  call_id text NOT NULL,
  runtime_session_id text NOT NULL REFERENCES runtime_sessions(id) ON DELETE CASCADE,
  tool_id text NOT NULL,
  tool_version_id text NOT NULL,
  destination_id text NOT NULL CHECK (length(destination_id) BETWEEN 1 AND 100),
  destination_kind text NOT NULL CHECK (destination_kind IN ('phone', 'sip')),
  target text NOT NULL CHECK (
    (destination_kind = 'phone' AND target ~ '^\+[1-9][0-9]{6,14}$')
    OR (destination_kind = 'sip' AND target ~ '^sips?:[^@\s]{1,64}@[^\s]{1,260}$')
  ),
  mode text NOT NULL CHECK (mode IN ('blind-transfer', 'warm-transfer', 'warm-transfer-with-summary')),
  verb text NOT NULL CHECK (verb IN ('refer', 'dial')),
  caller_id text CHECK (caller_id IS NULL OR caller_id ~ '^\+[1-9][0-9]{6,14}$'),
  participant_identity text CHECK (participant_identity IS NULL OR length(participant_identity) BETWEEN 1 AND 128),
  livekit_trunk_id text,
  max_call_duration_seconds integer CHECK (max_call_duration_seconds IS NULL OR max_call_duration_seconds BETWEEN 1 AND 86400),
  state text NOT NULL DEFAULT 'requested' CHECK (state IN (
    'requested', 'referring', 'dialing', 'referred', 'bridged', 'completed', 'failed', 'canceled'
  )),
  sip_status_code integer CHECK (sip_status_code IS NULL OR sip_status_code BETWEEN 100 AND 699),
  failure_code text CHECK (failure_code IS NULL OR failure_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  answered_at timestamptz,
  settled_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT call_transfers_verb_kind_chk CHECK (verb = 'refer' OR destination_kind = 'phone'),
  CONSTRAINT call_transfers_dial_evidence_chk CHECK (
    verb <> 'dial' OR state IN ('requested', 'canceled', 'failed')
    OR (participant_identity IS NOT NULL AND livekit_trunk_id IS NOT NULL)
  ),
  CONSTRAINT call_transfers_answered_chk CHECK (
    (state IN ('bridged', 'completed') AND answered_at IS NOT NULL) OR state NOT IN ('bridged', 'completed')
  ),
  CONSTRAINT call_transfers_settled_chk CHECK (
    (state IN ('requested', 'referring', 'dialing') AND settled_at IS NULL)
    OR (state NOT IN ('requested', 'referring', 'dialing') AND settled_at IS NOT NULL)
  ),
  CONSTRAINT call_transfers_failure_chk CHECK ((state = 'failed') = (failure_code IS NOT NULL))
);

-- At most one live transfer per Call: a second request while one runs is refused, not queued.
CREATE UNIQUE INDEX call_transfers_one_live_idx ON call_transfers (call_id)
  WHERE state IN ('requested', 'referring', 'dialing', 'bridged');
CREATE UNIQUE INDEX call_transfers_participant_idx ON call_transfers (participant_identity)
  WHERE participant_identity IS NOT NULL;
CREATE INDEX call_transfers_org_created_idx ON call_transfers (org_id, created_at);

-- Forward only, and what was asked for never changes afterwards.
CREATE FUNCTION enforce_call_transfer_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.call_id IS DISTINCT FROM OLD.call_id
    OR NEW.runtime_session_id IS DISTINCT FROM OLD.runtime_session_id
    OR NEW.tool_id IS DISTINCT FROM OLD.tool_id OR NEW.tool_version_id IS DISTINCT FROM OLD.tool_version_id
    OR NEW.destination_id IS DISTINCT FROM OLD.destination_id OR NEW.destination_kind IS DISTINCT FROM OLD.destination_kind
    OR NEW.target IS DISTINCT FROM OLD.target OR NEW.mode IS DISTINCT FROM OLD.mode OR NEW.verb IS DISTINCT FROM OLD.verb
    OR NEW.caller_id IS DISTINCT FROM OLD.caller_id OR NEW.requested_at IS DISTINCT FROM OLD.requested_at
    OR (OLD.participant_identity IS NOT NULL AND NEW.participant_identity IS DISTINCT FROM OLD.participant_identity)
  THEN
    RAISE EXCEPTION 'call transfer identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state AND NOT (
    (OLD.state = 'requested' AND NEW.state IN ('referring', 'dialing', 'failed', 'canceled'))
    OR (OLD.state = 'referring' AND NEW.state IN ('referred', 'failed', 'canceled'))
    OR (OLD.state = 'dialing' AND NEW.state IN ('bridged', 'failed', 'canceled'))
    OR (OLD.state = 'bridged' AND NEW.state = 'completed')
  ) THEN
    RAISE EXCEPTION 'invalid call transfer transition' USING ERRCODE = '23514';
  END IF;
  IF OLD.state IN ('referred', 'completed', 'failed', 'canceled') AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'a settled call transfer is final' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER call_transfers_history_trigger
  BEFORE UPDATE ON call_transfers
  FOR EACH ROW EXECUTE FUNCTION enforce_call_transfer_history();

-- ---------------------------------------------------------------------------
-- The carrier asking what to do with a REFER (Twilio `referUrl`) joins the carrier event ledger.
-- Its facts are the event's kind only: the REFER target is the transfer's own destination, which
-- `call_transfers` already records.
-- ---------------------------------------------------------------------------
ALTER TABLE carrier_webhook_events DROP CONSTRAINT carrier_webhook_events_event_kind_check;
ALTER TABLE carrier_webhook_events ADD CONSTRAINT carrier_webhook_events_event_kind_check
  CHECK (event_kind IN ('inbound_call', 'voice_status', 'call_refer'));
ALTER TABLE carrier_webhook_events DROP CONSTRAINT carrier_webhook_events_outcome_check;
ALTER TABLE carrier_webhook_events ADD CONSTRAINT carrier_webhook_events_outcome_check CHECK (outcome IS NULL OR outcome IN (
  'settled_answered', 'settled_not_answered', 'settled_terminal', 'ignored', 'stale',
  'answer_requested', 'refused', 'deferred',
  'transfer_accepted', 'transfer_declined'
));
ALTER TABLE carrier_webhook_events DROP CONSTRAINT carrier_webhook_events_outcome_kind_chk;
ALTER TABLE carrier_webhook_events ADD CONSTRAINT carrier_webhook_events_outcome_kind_chk CHECK (
  outcome IS NULL
  OR (event_kind = 'voice_status' AND outcome IN ('settled_answered', 'settled_not_answered', 'settled_terminal', 'ignored', 'stale'))
  OR (event_kind = 'inbound_call' AND outcome IN ('answer_requested', 'refused', 'deferred'))
  OR (event_kind = 'call_refer' AND outcome IN ('transfer_accepted', 'transfer_declined'))
);

-- ---------------------------------------------------------------------------
-- Call log events. The payload is how the transfer ran (mode, verb, destination kind, SIP
-- status) and never where it went. The constraint mirrors CALL_ARTIFACT_LOG_EVENT_TYPES and is
-- replaced whole: 0116's list, plus the three transfer events.
-- ---------------------------------------------------------------------------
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
  'voicemail.delivery.failed',
  'dtmf.sent',
  'dtmf.failed',
  'transfer.started',
  'transfer.completed',
  'transfer.failed'
));
