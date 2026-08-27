-- Phase 3B.2: operator-configurable handoff limits.
--
-- A handoff chain has to be bounded -- A hands to B, B hands back to A, and a live call burns
-- provider spend until the max duration catches it. But the right bound is a business
-- decision, not one this codebase can make: a triage Squad might legitimately pass a caller
-- through six specialists, while a two-member Squad should never hand off twice.
--
-- So the limit is stored, defaulted to something generous enough that nobody meets it by
-- accident and tight enough that a loop is caught in seconds rather than minutes.

ALTER TABLE squads
  ADD COLUMN handoff_policy jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE squads
  ADD CONSTRAINT squads_handoff_policy_object_chk CHECK (jsonb_typeof(handoff_policy) = 'object');
