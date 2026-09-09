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

  -- Why the PRE-ANSWER decision said no. Only ever set on `refused`.
  --
  -- Acalys' words about a category, never a carrier's body: that is third-party text, and this
  -- value is read by an operator and may reach a customer.
  refusal_code text,
  refusal_message text,

  -- Why a call that WAS admitted did not go on to run. Deliberately a second pair rather than
  -- reusing the refusal columns: "we decided not to take this call" and "we took it and then
  -- something failed" are different events with different owners, and one column holding both
  -- would make them indistinguishable in every report that reads it.
  failure_code text,
  failure_message text,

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
  -- Ten states
  -- ---------------------------------------------------------------------------
  --
  -- There is deliberately no `received`. The ROW'S EXISTENCE is receipt, and making the first
  -- durable action an insert in `admitting` gives the same information while making that insert
  -- the idempotency claim -- the unique index below is what serialises two concurrent carrier
  -- retries. A separate `received` write would add a round trip to the one path that must be
  -- fast, to record something the row already says.
  --
  -- `answer_requested` and `answered` are SEMANTICALLY separate and may not be collapsed, even
  -- for a carrier that answers by responding to the webhook. The commit and the delivery of
  -- that response are not atomic: a process can commit and then crash before the response
  -- reaches the carrier. `answered` therefore means the carrier PROVED it -- by callback or
  -- reconciliation -- never that we intended to answer. They may be milliseconds apart; they
  -- may not be the same write.
  --
  -- The three terminal failures are distinct from `refused` on purpose. `refused` means the
  -- pre-answer decision said no, and nothing was ever attempted. Overloading it for a call we
  -- admitted and then lost would erase the difference between "we declined" and "we failed",
  -- which is the difference between a working system and a broken one.
  CONSTRAINT inbound_call_admissions_state_chk CHECK (state IN (
    'admitting', 'refused', 'admitted', 'answer_requested', 'answered', 'provisioning', 'active',
    'caller_abandoned', 'answer_failed', 'provisioning_failed'
  )),

  -- A refusal names its reason, and ONLY a refusal does.
  CONSTRAINT inbound_call_admissions_refusal_shape_chk CHECK (
    (state = 'refused') = (refusal_code IS NOT NULL)
  ),

  -- A post-admission failure names its reason, and only those do.
  CONSTRAINT inbound_call_admissions_failure_shape_chk CHECK (
    (state IN ('caller_abandoned', 'answer_failed', 'provisioning_failed')) = (failure_code IS NOT NULL)
  ),

  -- Past `admitted`, the row must name what it admitted. A state claiming a live call with no
  -- organization or Call attached cannot be acted on by anything.
  --
  -- `caller_abandoned` is exempt because a caller can hang up DURING admission, before the
  -- resolution that would have named them.
  CONSTRAINT inbound_call_admissions_admitted_shape_chk CHECK (
    state IN ('admitting', 'refused', 'caller_abandoned')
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
-- An explicit transition graph, not a ranking
-- ---------------------------------------------------------------------------
--
-- A rank comparison ("the new state must not be lower") is not the rule. It permits
-- `admitted -> refused`, which would rewrite a call we took as one we declined, and
-- `admitted -> active`, which would skip the two states recovery depends on. Only the edges
-- below are legal, and every one of them is a thing that actually happens:
--
--   admitting        -> refused             the pre-answer decision said no
--   admitting        -> admitted            it said yes
--   admitting        -> caller_abandoned    the caller hung up while we were deciding
--   admitted         -> answer_requested    committed BEFORE the answer leaves the process
--   admitted         -> caller_abandoned    the caller hung up before we answered
--   answer_requested -> answered            the CARRIER proved the call connected
--   answer_requested -> answer_failed       the carrier proved it never did
--   answered         -> provisioning        media and runtime are being brought up
--   provisioning     -> active              the Assistant is running
--   provisioning     -> provisioning_failed answered, then could not be run
--
-- `answer_requested -> answered` is the edge that makes this table worth having. It may only
-- be taken on evidence FROM THE CARRIER, because the commit and the delivery of our response
-- are not atomic: a process can commit and crash before the carrier ever receives it.
CREATE OR REPLACE FUNCTION enforce_inbound_admission_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  legal jsonb := '{
    "admitting":        ["refused", "admitted", "caller_abandoned"],
    "admitted":         ["answer_requested", "caller_abandoned"],
    "answer_requested": ["answered", "answer_failed"],
    "answered":         ["provisioning"],
    "provisioning":     ["active", "provisioning_failed"]
  }'::jsonb;
BEGIN
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    -- A state with no outgoing edges is terminal: refused, caller_abandoned, answer_failed,
    -- provisioning_failed and active. Naming them by their ABSENCE from the map above means a
    -- new terminal state cannot be added and silently left mutable.
    IF NOT (legal ? OLD.state) THEN
      RAISE EXCEPTION 'inbound admission state % is terminal and cannot change', OLD.state
        USING ERRCODE = '23514';
    END IF;
    IF NOT (legal -> OLD.state ? NEW.state) THEN
      RAISE EXCEPTION 'inbound admission cannot move from % to %', OLD.state, NEW.state
        USING ERRCODE = '23514';
    END IF;
  END IF;

  -- The carrier's identity for a call never changes. Rewriting it would move an admission onto
  -- a different ringing phone and break the idempotency the unique index provides.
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
