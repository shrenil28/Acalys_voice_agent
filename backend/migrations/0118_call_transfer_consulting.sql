-- T5 warm transfer: the `consulting` state.
--
-- A warm transfer dials the destination while the caller is on hold, and the Assistant briefs the
-- destination before handing the caller over. Between the destination answering and the handover
-- the transfer is `consulting`: live (it still holds the Call's one transfer), not yet settled, and
-- it ends as `bridged` (handed over), `failed` (the destination hung up during the briefing, or the
-- handover could not be made) or `canceled` (the Call ended).
ALTER TABLE call_transfers DROP CONSTRAINT call_transfers_state_check;
ALTER TABLE call_transfers ADD CONSTRAINT call_transfers_state_check CHECK (state IN (
  'requested', 'referring', 'dialing', 'consulting', 'referred', 'bridged', 'completed', 'failed', 'canceled'
));

ALTER TABLE call_transfers DROP CONSTRAINT call_transfers_settled_chk;
ALTER TABLE call_transfers ADD CONSTRAINT call_transfers_settled_chk CHECK (
  (state IN ('requested', 'referring', 'dialing', 'consulting') AND settled_at IS NULL)
  OR (state NOT IN ('requested', 'referring', 'dialing', 'consulting') AND settled_at IS NOT NULL)
);

DROP INDEX call_transfers_one_live_idx;
CREATE UNIQUE INDEX call_transfers_one_live_idx ON call_transfers (call_id)
  WHERE state IN ('requested', 'referring', 'dialing', 'consulting', 'bridged');

CREATE OR REPLACE FUNCTION enforce_call_transfer_history() RETURNS trigger LANGUAGE plpgsql AS $$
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
    OR (OLD.state = 'dialing' AND NEW.state IN ('consulting', 'bridged', 'failed', 'canceled'))
    OR (OLD.state = 'consulting' AND NEW.state IN ('bridged', 'failed', 'canceled'))
    OR (OLD.state = 'bridged' AND NEW.state = 'completed')
  ) THEN
    RAISE EXCEPTION 'invalid call transfer transition' USING ERRCODE = '23514';
  END IF;
  -- Only a warm transfer consults: a blind one is handed over the moment it answers.
  IF NEW.state = 'consulting' AND NEW.mode = 'blind-transfer' THEN
    RAISE EXCEPTION 'only a warm transfer consults the destination' USING ERRCODE = '23514';
  END IF;
  IF OLD.state IN ('referred', 'completed', 'failed', 'canceled') AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'a settled call transfer is final' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
