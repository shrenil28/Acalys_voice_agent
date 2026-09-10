-- ---------------------------------------------------------------------------
-- Every runnable campaign gets a turn
-- ---------------------------------------------------------------------------
--
-- The worker selects runnable campaigns like this:
--
--   ORDER BY started_at ASC, id ASC LIMIT :max_campaigns_per_tick   -- default 25
--
-- That ordering is stable, which is the problem. With more runnable campaigns than the per-tick
-- bound, the same oldest 25 are chosen on every tick, forever. The 26th campaign is dispatched
-- only once one of the first 25 stops being runnable -- and a ten-thousand-contact campaign
-- stays runnable for a very long time. A large campaign does not merely go first; it goes
-- INSTEAD, and nothing in the system ever notices.
--
-- The per-tick bound itself is right: unbounded fan-out across campaigns is how one tick starves
-- everything else. What was missing is rotation, so the bound limits how many campaigns are
-- served per tick rather than WHICH campaigns are ever served.
--
-- `last_serviced_at` is the rotation key. The worker stamps it when it takes a campaign, before
-- doing any work, so a campaign that errors or makes no progress still yields its turn. NULL
-- sorts first, so a newly started campaign is served before any campaign already in rotation
-- rather than waiting behind the whole cycle.
--
-- This is a fairness key, not a lease and not an audit record: it says when the campaign was
-- last CONSIDERED, which is exactly what round-robin needs and deliberately not the same thing
-- as when it last dispatched.
ALTER TABLE campaigns ADD COLUMN last_serviced_at timestamptz;

-- The runnable query's exact shape: partial on in-progress so it stays proportional to live
-- campaigns rather than to campaigns that have ever existed, and ordered by the rotation key so
-- selection is an index scan that stops at the per-tick bound.
DROP INDEX IF EXISTS campaigns_progression_idx;

CREATE INDEX campaigns_service_rotation_idx
  ON campaigns (last_serviced_at NULLS FIRST, started_at, id)
  WHERE status = 'in-progress';

-- `expireDispatchWindows` still needs the deadline path that 0081's index served.
CREATE INDEX campaigns_dispatch_deadline_idx
  ON campaigns (dispatch_deadline_at, id)
  WHERE status = 'in-progress';

COMMENT ON COLUMN campaigns.last_serviced_at IS
  'Round-robin key: when the worker last TOOK this campaign for a tick, stamped before the work so a failing campaign still yields its turn. NULL sorts first. Not a lease.';
COMMENT ON INDEX campaigns_service_rotation_idx IS
  'Serves runnable-campaign selection in rotation order. Partial on in-progress so the worker tick is proportional to live campaigns.';
