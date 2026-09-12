-- ---------------------------------------------------------------------------
-- Who actually picked up
-- ---------------------------------------------------------------------------
--
-- Campaign analytics needed to separate a human answering from an answering machine, and the
-- only thing available to separate them was the ended reason:
--
--   count(*) FILTER (WHERE started_at IS NOT NULL
--                      AND coalesce(ended_reason, '') NOT ILIKE '%voicemail%')
--
-- That is a substring search over a field nobody promised would keep its spelling. Renaming an
-- ended reason -- a thing the platform does freely, because it is a description -- would
-- silently move numbers on a customer's campaign dashboard, and no test would notice. It is
-- also unable to represent the case that matters most: a machine that answered and hung up
-- with a perfectly ordinary ended reason.
--
-- So the classification becomes evidence in its own right, written by whatever actually
-- observed it, rather than something re-derived from prose at read time.
--
--   answer_kind                  human | machine | unknown
--   answer_detection_source      what observed it (carrier AMD, SIP signal, runtime detector)
--   answer_detection_confidence  0..1 where the source reports one, else NULL
--   answer_detection_at          when the observation was made, not when it was stored
--
-- `unknown` is a real answer, not a missing one: it records that detection RAN and could not
-- decide. A NULL `answer_kind` means no detection ran at all -- a deployment with no AMD, or a
-- call that was never answered. The two must stay distinguishable, because "we looked and could
-- not tell" and "nobody looked" justify different product behaviour.
--
-- Nothing here decides what a campaign counts as a pick-up. That is a product question and it
-- lives in the campaign metrics query; this migration only makes an honest answer possible.
CREATE TYPE call_answer_kind AS ENUM ('human', 'machine', 'unknown');

ALTER TABLE calls
  ADD COLUMN answer_kind call_answer_kind,
  ADD COLUMN answer_detection_source text,
  ADD COLUMN answer_detection_confidence real,
  ADD COLUMN answer_detection_at timestamptz,

  -- All four travel together. A kind with no source is an assertion with no provenance, and a
  -- source with no kind is provenance for nothing.
  ADD CONSTRAINT calls_answer_detection_shape_chk CHECK (
    (answer_kind IS NULL
      AND answer_detection_source IS NULL
      AND answer_detection_at IS NULL
      AND answer_detection_confidence IS NULL)
    OR (answer_kind IS NOT NULL
      AND answer_detection_source IS NOT NULL
      AND answer_detection_at IS NOT NULL)
  ),

  ADD CONSTRAINT calls_answer_detection_source_chk CHECK (
    answer_detection_source IS NULL
    OR (length(answer_detection_source) BETWEEN 1 AND 64 AND answer_detection_source !~ '[[:space:]]')
  ),

  ADD CONSTRAINT calls_answer_confidence_range_chk CHECK (
    answer_detection_confidence IS NULL
    OR (answer_detection_confidence >= 0 AND answer_detection_confidence <= 1)
  );

-- ---------------------------------------------------------------------------
-- First observation wins, permanently
-- ---------------------------------------------------------------------------
--
-- Carrier callbacks are replayed, delivered out of order, and occasionally contradict each
-- other. A classification that could be overwritten would let the LAST message to arrive decide
-- what happened, which is the one thing arrival order must never determine. Whoever observed it
-- first is who observed it; a later contradicting signal is a fact about the signal, not about
-- the call, and the service records it as such rather than rewriting history.
--
-- Enforced in the database rather than only in the service, because the service is not the only
-- thing that can hold a connection to this table.
CREATE OR REPLACE FUNCTION enforce_call_answer_detection_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.answer_kind IS NOT NULL AND (
    NEW.answer_kind IS DISTINCT FROM OLD.answer_kind
    OR NEW.answer_detection_source IS DISTINCT FROM OLD.answer_detection_source
    OR NEW.answer_detection_at IS DISTINCT FROM OLD.answer_detection_at
    OR NEW.answer_detection_confidence IS DISTINCT FROM OLD.answer_detection_confidence
  ) THEN
    RAISE EXCEPTION 'call answer classification is immutable once observed' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS calls_answer_detection_immutable_trigger ON calls;
CREATE TRIGGER calls_answer_detection_immutable_trigger
  BEFORE UPDATE OF answer_kind, answer_detection_source, answer_detection_confidence, answer_detection_at
  ON calls FOR EACH ROW EXECUTE FUNCTION enforce_call_answer_detection_immutable();

COMMENT ON COLUMN calls.answer_kind IS
  'Who answered, as observed. NULL means no detection ran; ''unknown'' means detection ran and could not decide. Immutable once set.';
