-- T3 voicemail detection: the durable result of automatic answering-machine detection.
--
-- The verdict itself lands in the existing answer classification (`answer_kind`,
-- `answer_detection_source = 'runtime-detector'`, confidence, time), which is already immutable
-- once observed. This adds what only automatic detection knows, written in the same statement:
--
--   voicemail_detection_reason  WHICH evidence decided (a closed vocabulary, never raw input)
--   voicemail_beep_observed     whether a recording beep was heard
--   voicemail_delivery_outcome  what became of the message on a machine
--
-- `ended_reason` is NOT overloaded to mean "a machine answered": a call that reached a machine
-- can still end for another reason, and a person can end a call the detector flagged.
-- Detector inputs (transcripts, audio) are never stored here.

ALTER TABLE calls
  ADD COLUMN voicemail_detection_reason text,
  ADD COLUMN voicemail_beep_observed boolean,
  ADD COLUMN voicemail_delivery_outcome text,
  ADD CONSTRAINT calls_voicemail_detection_reason_chk CHECK (
    voicemail_detection_reason IS NULL OR voicemail_detection_reason IN (
      'transcript_phrase', 'beep', 'greeting_length', 'model', 'human_speech',
      'call_screening', 'ivr_menu', 'checkpoints_exhausted'
    )
  ),
  ADD CONSTRAINT calls_voicemail_delivery_outcome_chk CHECK (
    voicemail_delivery_outcome IS NULL
    OR voicemail_delivery_outcome IN ('voicemail_left', 'no_message', 'mailbox_full', 'delivery_failed')
  ),
  -- The detector's facts travel with its verdict, and a delivery happens only on a machine.
  ADD CONSTRAINT calls_voicemail_detection_shape_chk CHECK (
    (voicemail_detection_reason IS NULL
      AND voicemail_beep_observed IS NULL
      AND voicemail_delivery_outcome IS NULL)
    OR (voicemail_detection_reason IS NOT NULL
      AND voicemail_beep_observed IS NOT NULL
      -- NULL-safe comparisons: a bare `=` against a NULL column is NULL, which a CHECK accepts.
      AND answer_detection_source IS NOT DISTINCT FROM 'runtime-detector'
      AND (voicemail_delivery_outcome IS NULL OR answer_kind IS NOT DISTINCT FROM 'machine'))
  );

CREATE OR REPLACE FUNCTION enforce_call_voicemail_detection_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.voicemail_detection_reason IS NOT NULL AND (
    NEW.voicemail_detection_reason IS DISTINCT FROM OLD.voicemail_detection_reason
    OR NEW.voicemail_beep_observed IS DISTINCT FROM OLD.voicemail_beep_observed
    OR NEW.voicemail_delivery_outcome IS DISTINCT FROM OLD.voicemail_delivery_outcome
  ) THEN
    RAISE EXCEPTION 'call voicemail detection result is immutable once recorded' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER calls_voicemail_detection_immutable_trigger
  BEFORE UPDATE OF voicemail_detection_reason, voicemail_beep_observed, voicemail_delivery_outcome
  ON calls FOR EACH ROW EXECUTE FUNCTION enforce_call_voicemail_detection_immutable();

-- Detection is its own usage category: audio analysis on Acalys workers, and model
-- classifications on the call's model provider.
ALTER TABLE provider_usage_events DROP CONSTRAINT provider_usage_events_resource_kind_chk;
ALTER TABLE provider_usage_events
  ADD CONSTRAINT provider_usage_events_resource_kind_chk
  CHECK (resource_kind IN ('call', 'file_ingestion', 'kb_query', 'structured_output_run', 'voicemail_detection'));
