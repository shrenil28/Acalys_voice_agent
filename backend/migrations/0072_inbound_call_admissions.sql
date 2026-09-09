-- ---------------------------------------------------------------------------
-- Phase 3B.3 -- deciding whether to answer, before answering
-- ---------------------------------------------------------------------------
--
-- A carrier tells us a call is arriving and waits. Answering is the moment the call becomes
-- billable and connected, so everything that can already be known must be known BEFORE that
-- moment: an unrouted number, a deleted Assistant, an organization over its concurrency limit,
-- a LiveKit project this deployment cannot serve. Discovering any of those after answering
-- means a customer paid for a leg that was never going to run.
--
-- The rule this table exists to enforce:
--
--   DO NOT TELL THE CARRIER TO ANSWER UNTIL THE ADMISSION DECISION HAS COMMITTED.
--
-- Everything on the pre-answer path reads local PostgreSQL state only. No provider request --
-- no model, no transcriber, no voice, no LiveKit room provisioning -- may sit on it. A slow
-- third party must not be able to hold a ringing caller.

CREATE TABLE inbound_call_admissions (
  id text PRIMARY KEY,

  -- ---------------------------------------------------------------------------
  -- The carrier's identity for this call, which is what makes a retry idempotent
  -- ---------------------------------------------------------------------------
  --
  -- A carrier retries. It retries because our response was slow, or lost, or because it always
  -- retries. Every one of those must map to the SAME admission and the SAME Call -- a second
  -- Call for one ringing phone is a double charge and two Assistants answering one caller.
  --
  -- Deliberately NOT scoped by organization: the organization is a CONCLUSION of admission
  -- (resolved from the dialled number), not an input to it, so it is not yet known when this
  -- row must be claimed. The provider plus the provider's own call id is the identity.
  provider text NOT NULL,
  provider_call_id text NOT NULL,

  -- Resolved during admission. Null until then, and null forever on a refusal that could not
  -- get far enough to determine them.
  org_id text REFERENCES organizations(id) ON DELETE CASCADE,
  phone_number_id text,
  call_id text,

  state text NOT NULL,

  -- Why a call was refused, in Acalys' words. Never a carrier's body: that is third-party text
  -- and this value is read by an operator and may reach a customer.
  refusal_code text,
  refusal_message text,

  -- ---------------------------------------------------------------------------
  -- The latency of the decision itself
  -- ---------------------------------------------------------------------------
  --
  -- Stored on the row that is written anyway, so measuring costs nothing extra. The carrier's
  -- own timeout is not the budget: by the time a carrier gives up, a caller has already been
  -- listening to silence. p50/p95/p99 are read from this column.
  admission_duration_ms integer,

  received_at timestamptz NOT NULL DEFAULT now(),
  admitted_at timestamptz,
  answer_requested_at timestamptz,
  answered_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),

  -- ---------------------------------------------------------------------------
  -- Six states, not seven
  -- ---------------------------------------------------------------------------
  --
  -- There is deliberately no `received` state. The ROW'S EXISTENCE is receipt, and making the
  -- first durable action an insert in `admitting` gives the same information while making that
  -- insert the idempotency claim -- the unique index below is what serialises two concurrent
  -- carrier retries. A separate `received` write would add a round trip to the one path that
  -- must be fast, to record something the row already says.
  --
  -- `answer_requested` and `answered` are NOT collapsed, because a crash between them is the
  -- case recovery cannot guess: the carrier may or may not have received the answer. They are
  -- permitted to occur in the same transaction, though, because for a carrier that answers by
  -- RESPONDING TO THE WEBHOOK there is no window between them -- requiring both to be distinct
  -- moments would make such an adapter unable to ever reach `answered`.
  CONSTRAINT inbound_call_admissions_state_chk CHECK (state IN (
    'admitting', 'refused', 'admitted', 'answer_requested', 'answered', 'provisioning', 'active'
  )),

  -- A refusal names its reason, and nothing else does. Without this, a refusal with no code
  -- would be a call nobody can explain, and an admitted call carrying one would read as
  -- refused to anything scanning for problems.
  CONSTRAINT inbound_call_admissions_refusal_shape_chk CHECK (
    (state = 'refused') = (refusal_code IS NOT NULL)
  ),

  -- Past `admitted`, the row must name what it admitted. A state claiming a live call with no
  -- organization or Call attached cannot be acted on by anything.
  CONSTRAINT inbound_call_admissions_admitted_shape_chk CHECK (
    state IN ('admitting', 'refused')
    OR (org_id IS NOT NULL AND phone_number_id IS NOT NULL AND call_id IS NOT NULL)
  ),

  CONSTRAINT inbound_call_admissions_duration_chk CHECK (
    admission_duration_ms IS NULL OR admission_duration_ms >= 0
  )
);

-- ---------------------------------------------------------------------------
-- One ringing phone, one admission
-- ---------------------------------------------------------------------------
--
-- Enforced by the DATABASE rather than a read-then-insert, because two carrier retries can
-- arrive at two processes at the same instant and both would pass a check. The loser of this
-- insert stops, reads the winner's row, and replays its answer -- it does not admit again.
CREATE UNIQUE INDEX inbound_call_admissions_carrier_identity_idx
  ON inbound_call_admissions(provider, provider_call_id);

-- Answering "what is this organization doing right now", which the concurrency gate asks on
-- every inbound call and must not scan for.
CREATE INDEX inbound_call_admissions_live_idx
  ON inbound_call_admissions(org_id, state)
  WHERE state IN ('admitted', 'answer_requested', 'answered', 'provisioning', 'active');

-- Reading the latency distribution over a window.
CREATE INDEX inbound_call_admissions_received_idx
  ON inbound_call_admissions(received_at DESC);

COMMENT ON TABLE inbound_call_admissions IS
  'The decision to answer an inbound carrier call, taken from local state only and committed BEFORE the carrier is told to answer.';
COMMENT ON COLUMN inbound_call_admissions.provider_call_id IS
  'The carrier''s own call identifier. With `provider` it is the idempotency identity: every retry of one ringing phone maps here.';
COMMENT ON COLUMN inbound_call_admissions.admission_duration_ms IS
  'How long the pre-answer decision took. The carrier timeout is not the budget -- a caller hears silence long before a carrier gives up.';

-- ---------------------------------------------------------------------------
-- A call moves forward, never back
-- ---------------------------------------------------------------------------
--
-- Recovery reads this column to decide what may already have happened externally. If a state
-- could move backwards, `answer_requested` could be rewritten to `admitting` and a second
-- answer issued for a call already connected -- the exact double-answer this table exists to
-- prevent.
CREATE OR REPLACE FUNCTION enforce_inbound_admission_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  rank_of jsonb := '{
    "admitting": 0, "refused": 1, "admitted": 1,
    "answer_requested": 2, "answered": 3, "provisioning": 4, "active": 5
  }'::jsonb;
  old_rank integer := (rank_of ->> OLD.state)::integer;
  new_rank integer := (rank_of ->> NEW.state)::integer;
BEGIN
  IF NEW.state IS DISTINCT FROM OLD.state AND new_rank < old_rank THEN
    RAISE EXCEPTION 'inbound admission cannot move from % back to %', OLD.state, NEW.state
      USING ERRCODE = '23514';
  END IF;

  -- `refused` is terminal. A refusal that could later become admitted would mean a call we
  -- told the carrier we would not take is answered anyway.
  IF OLD.state = 'refused' AND NEW.state <> 'refused' THEN
    RAISE EXCEPTION 'a refused inbound admission is terminal' USING ERRCODE = '23514';
  END IF;

  -- The carrier's identity for a call never changes. Rewriting it would move an admission
  -- onto a different ringing phone and break the idempotency the unique index provides.
  IF NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.provider_call_id IS DISTINCT FROM OLD.provider_call_id THEN
    RAISE EXCEPTION 'inbound admission carrier identity is immutable' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER inbound_call_admissions_transition_trigger
  BEFORE UPDATE ON inbound_call_admissions
  FOR EACH ROW EXECUTE FUNCTION enforce_inbound_admission_transition();
