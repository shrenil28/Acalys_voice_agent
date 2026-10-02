-- T7 slice 2b: an answered caller whose runtime never carried the call is transferred to the
-- number's fallback destination, instead of being left in silence and then hung up.
--
-- Such a transfer is not asked for by a Tool -- nothing ran to ask -- so a transfer now names its
-- SOURCE. A `tool` transfer keeps naming the published Tool version that asked; a `number_fallback`
-- transfer names none, and there is at most one per Call: the fallback is a last resort, not a
-- retry loop.

ALTER TABLE call_transfers
  ADD COLUMN source text NOT NULL DEFAULT 'tool',
  ALTER COLUMN tool_id DROP NOT NULL,
  ALTER COLUMN tool_version_id DROP NOT NULL,
  ADD CONSTRAINT call_transfers_source_chk CHECK (
    (source = 'tool' AND tool_id IS NOT NULL AND tool_version_id IS NOT NULL)
    OR (source = 'number_fallback' AND tool_id IS NULL AND tool_version_id IS NULL
        AND destination_kind = 'phone' AND mode = 'blind-transfer' AND verb = 'refer')
  );

CREATE UNIQUE INDEX call_transfers_one_number_fallback_idx ON call_transfers (call_id)
  WHERE source = 'number_fallback';

-- The 0118 history rule, with the source added to what may never change.
CREATE OR REPLACE FUNCTION enforce_call_transfer_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.call_id IS DISTINCT FROM OLD.call_id
    OR NEW.runtime_session_id IS DISTINCT FROM OLD.runtime_session_id
    OR NEW.source IS DISTINCT FROM OLD.source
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

COMMENT ON COLUMN call_transfers.source IS
  'tool: asked for by a published transferCall Tool. number_fallback: the runtime never carried the call, so its number''s fallback took the caller (at most one per Call).';
