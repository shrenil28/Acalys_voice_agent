-- Round C.4D, Task 1: immutable arrival truth for every handoff destination.
--
-- C.4 froze the static Squad universe. What it could not represent is WHICH frozen configuration
-- a completed handoff actually arrived at. A boundary records `to_member_name` -- a NAME -- and a
-- name is not an identity: two transient Squads may each legitimately define a member called
-- `specialist`, with different artifact plans. Nothing afterwards can tell them apart.
--
-- The relationship established here, and its direction is the whole point:
--
--   tool invocation identity -> arrival operation identity -> immutable arrival
--     -> optional structural boundary -> handoff number
--
-- NEVER the reverse. An arrival is frozen after the destination resolves and BEFORE the boundary
-- is prepared, so a Call may abort in between and leave an arrival that no boundary references.
-- Identifying arrivals by `handoff_number` would then collide: the next legitimate handoff
-- resolves a different destination while `handoffsSoFar + 1` is unchanged, forcing a choice
-- between reusing the orphan's destination and overwriting immutable history.

CREATE TABLE call_runtime_arrivals (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  call_id text NOT NULL,

  -- Deterministic logical identity of the handoff INVOCATION, derived from
  -- (org, call, source handoff generation, model tool-call id). Deliberately independent of the
  -- execution attempt: worker recovery must never turn one logical arrival into two.
  operation_id text NOT NULL,

  -- HOW the configuration was obtained, kept orthogonal to WHAT kind of destination it is.
  -- Overloading one column to mean both would break the moment a transient and a dynamically
  -- returned destination resolve to the same conceptual kind.
  origin text NOT NULL,
  destination_kind text NOT NULL,

  source_member_name text,

  -- Resolution INPUTS, never resolved output. The C.4 rule, unchanged: precedence lives in the
  -- canonical resolver, so freezing an interpretation here would turn any future correction into
  -- a historical-compatibility problem for every already-admitted Call.
  --
  -- Never any decrypted secret material. References and provenance only.
  frozen_inputs jsonb NOT NULL,

  -- Canonical-JSON digest of frozen_inputs. Answers "is this retry claiming the same immutable
  -- fact?", which is a different question from "is this the same logical handoff?" -- that one is
  -- operation_id. Same operation with a conflicting payload fails closed; it never updates.
  payload_fingerprint text NOT NULL,

  -- Provenance ONLY. Never part of identity.
  created_by_execution_attempt integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),

  -- The arrival belongs to a real Call in the same org. Same shape every other Call-owned
  -- runtime table uses, so an arrival for a Call that does not exist is unrepresentable.
  CONSTRAINT call_runtime_arrivals_call_org_fk
    FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id)
    ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT call_runtime_arrivals_origin_check
    CHECK (origin IN ('admitted', 'transient', 'dynamic')),
  CONSTRAINT call_runtime_arrivals_kind_check
    CHECK (destination_kind IN ('assistant', 'squad')),

  -- One arrival per logical handoff invocation.
  CONSTRAINT call_runtime_arrivals_operation_uidx UNIQUE (org_id, call_id, operation_id),
  -- The composite FK target below. Makes a cross-Call or cross-org arrival reference
  -- unrepresentable rather than merely rejected by application code.
  CONSTRAINT call_runtime_arrivals_scope_uidx UNIQUE (org_id, call_id, id)
);

CREATE INDEX call_runtime_arrivals_call_idx ON call_runtime_arrivals (org_id, call_id, created_at);

-- Immutable after insert, at the same strength as the other frozen runtime truth. A retry that
-- finds an existing arrival READS it; there is deliberately no update path for one.
CREATE OR REPLACE FUNCTION enforce_call_runtime_arrival_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'call runtime arrivals are immutable' USING ERRCODE = '23514';
  END IF;
  RAISE EXCEPTION 'call runtime arrivals cannot be deleted individually' USING ERRCODE = '23514';
END $$;

-- Whole-Call retention still works: an organization cascade deletes the rows without firing a
-- row-level trigger, so this blocks piecemeal mutation without stranding the data forever.
CREATE TRIGGER call_runtime_arrivals_immutable_trigger
BEFORE UPDATE OR DELETE ON call_runtime_arrivals
FOR EACH ROW EXECUTE FUNCTION enforce_call_runtime_arrival_immutable();

-- --- Boundary linkage -------------------------------------------------------------------------
--
-- The boundary identifies WHICH arrival happened; the arrival owns the frozen destination inputs.
-- Deliberately not a growing destination payload on the boundary itself: 4D structural history is
-- stable and stays that way.
--
-- Nullable, because boundaries written before C.4D remain valid without rewriting history. MATCH
-- SIMPLE means a NULL arrival_id satisfies the composite key, so old rows are unaffected while
-- any non-null reference is fully enforced. New C.4D transfers require it by service invariant.
ALTER TABLE call_handoff_boundaries ADD COLUMN arrival_id text;

ALTER TABLE call_handoff_boundaries
  ADD CONSTRAINT call_handoff_boundaries_arrival_fk
  FOREIGN KEY (org_id, call_id, arrival_id)
  REFERENCES call_runtime_arrivals (org_id, call_id, id) ON DELETE RESTRICT;

-- One frozen arrival cannot authorize two structural transfers. Zero boundaries is legal by
-- design -- that is an aborted attempt, exactly analogous to a `prepared` boundary that never
-- reached `completed`.
CREATE UNIQUE INDEX call_handoff_boundaries_arrival_uidx
  ON call_handoff_boundaries (arrival_id) WHERE arrival_id IS NOT NULL;
