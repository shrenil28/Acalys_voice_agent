-- Fix the definition list indexes: the tiebreaker must run in the same direction as the key.
--
-- `GET /structured-output` orders by `created_at DESC, id DESC`, and by `created_at ASC, id ASC`
-- when the caller asks for ascending. The indexes 0085 created carry a FIXED ASC tiebreaker,
-- which serves neither of those: PostgreSQL can read a composite index forwards or backwards,
-- but never with one column's direction flipped. So every page of that list fell back to sorting
-- the organization's entire definition table, and at a few thousand definitions the planner
-- correctly stopped using the index at all.
--
-- Measured on a seeded organization of 3,020 definitions: the list planned a sequential scan
-- plus a sort. With the tiebreaker corrected it is an index scan, and
-- tests/integration/structured-outputs-scale.e2e.spec.ts asserts that it stays one.
--
-- This is a NEW migration rather than an edit to 0085 on purpose. 0085 has already been applied
-- to real databases, and the migration runner verifies a checksum precisely so an applied file
-- can never change underneath a deployment. Rewriting it would make the runner refuse to start
-- against every database that already had it -- which is exactly what happened on the first
-- development database this was tried against.

DROP INDEX IF EXISTS structured_outputs_org_created_idx;
CREATE INDEX structured_outputs_org_created_idx
  ON structured_outputs(org_id, created_at DESC, id DESC)
  WHERE deleted_at IS NULL;

DROP INDEX IF EXISTS structured_outputs_org_updated_idx;
CREATE INDEX structured_outputs_org_updated_idx
  ON structured_outputs(org_id, updated_at DESC, id DESC)
  WHERE deleted_at IS NULL;
