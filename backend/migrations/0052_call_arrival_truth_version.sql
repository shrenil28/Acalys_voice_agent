-- Round C.5-C.9: tell a historical Call apart from a broken one.
--
-- A completed handoff boundary with no `arrival_id` has two causes that demand opposite
-- responses. For a Call admitted before C.4D it is normal, and the boundary's member name is the
-- only information that exists. For a Call admitted under arrival semantics it is a GAP IN THE
-- RECORD, and guessing would claim the Call is served by a member it demonstrably left.
--
-- Inferring this from "does the Call own any arrivals" was the first attempt, and it is a
-- heuristic that decays into a trap: a future bug that stops arrivals being written produces a
-- Call with zero arrivals, which is indistinguishable from a historical one. The compatibility
-- path would then quietly absorb a live regression -- exactly the failure mode compatibility
-- paths are notorious for.
--
-- So the Call records what it was admitted under, once, and nothing has to infer it.
ALTER TABLE call_runtime_resolutions ADD COLUMN arrival_truth_version integer;

-- Deliberately NOT backfilled. Every existing row stays NULL, which is the truthful statement
-- that those Calls were admitted before arrival truth existed. Defaulting them to 1 would assert
-- that they were admitted under semantics that did not exist when they ran, and would turn every
-- historical Call into a corruption report.
COMMENT ON COLUMN call_runtime_resolutions.arrival_truth_version IS
  'NULL for Calls admitted before C.4D arrival truth; 1 for Calls admitted under it. Never backfilled.';
