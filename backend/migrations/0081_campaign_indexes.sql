-- ---------------------------------------------------------------------------
-- Campaigns 4 -- the access paths, kept separate so they can be argued with
-- ---------------------------------------------------------------------------
--
-- A supported audience is ten thousand contacts, and several campaigns run at once. Every
-- index here exists for one named query, and the query is named. An index nobody can point at
-- a query for is one nobody can safely drop later either.
--
-- The rule this file exists to keep: no path in this domain may ever scan the global
-- `campaign_contacts` table. Every access is anchored on a campaign, an id, or a call.

-- ---------------------------------------------------------------------------
-- 1. Claim the next pending contacts
-- ---------------------------------------------------------------------------
--
--   SELECT ... FROM campaign_contacts
--   WHERE campaign_id = $1 AND status = 'contact.pending'
--     AND NOT EXISTS (active lease)
--   ORDER BY position
--   FOR UPDATE SKIP LOCKED LIMIT $2
--
-- Partial on pending, so the index shrinks as the campaign progresses instead of staying the
-- size of the audience -- by the end of a 10k campaign it holds almost nothing, which is
-- exactly when the finalization sweep is asking about it most often. `position` is in the
-- index so the ORDER BY is satisfied by the scan and dial order never costs a sort.
CREATE INDEX campaign_contacts_claim_idx
  ON campaign_contacts (campaign_id, position)
  WHERE status = 'contact.pending';

-- ---------------------------------------------------------------------------
-- 2. GET /v2/campaign/:id/contacts -- default ordering
-- ---------------------------------------------------------------------------
--
-- Already served by campaign_contacts_campaign_position_uk (campaign_id, position) from 0078.
-- Recorded here rather than duplicated: a second index on the same leading columns would be
-- write cost for no read benefit.

-- ---------------------------------------------------------------------------
-- 3. GET /v2/campaign/:id/contacts -- ?status= filter, and ?sortBy=status
-- ---------------------------------------------------------------------------
--
-- `status` is an enum whose DECLARATION order is the documented lifecycle order, so ORDER BY
-- status is already lifecycle order and this index satisfies both the filter and the sort
-- without a CASE expression or a second rank column that could drift out of agreement with the
-- enum it describes.
CREATE INDEX campaign_contacts_campaign_status_position_idx
  ON campaign_contacts (campaign_id, status, position);

-- ---------------------------------------------------------------------------
-- 4. Find the campaign contact for a Call that just went terminal
-- ---------------------------------------------------------------------------
--
-- The reconciliation path's only lookup. Served by campaign_contacts_call_uk (UNIQUE call_id)
-- from 0078, which is both the cardinality guarantee and the access path.

-- ---------------------------------------------------------------------------
-- 5. Count the status buckets for contactCounters
-- ---------------------------------------------------------------------------
--
--   SELECT campaign_id, status, count(*) FROM campaign_contacts
--   WHERE campaign_id = ANY($1) GROUP BY campaign_id, status
--
-- One query for a whole page of campaigns, not one per campaign. Index-only: (campaign_id,
-- status) covers both the predicate and the grouping, so the aggregate never touches the heap
-- and includeCounters=true stays a fixed small number of queries per request.
CREATE INDEX campaign_contacts_counter_idx
  ON campaign_contacts (campaign_id, status);

-- ---------------------------------------------------------------------------
-- 6. callMetrics -- dialed, and connected
-- ---------------------------------------------------------------------------
--
-- `dialed` is contacts that produced a Call, which is a partial count over call_id. Partial so
-- the index holds only dispatched contacts rather than the whole audience.
CREATE INDEX campaign_contacts_dialed_idx
  ON campaign_contacts (campaign_id)
  WHERE call_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 7. Campaign list filters
-- ---------------------------------------------------------------------------
--
-- GET /v2/campaign is org-scoped and sorted by createdAt DESC by default, with optional
-- status filtering and createdAt/updatedAt range predicates.
CREATE INDEX campaigns_org_created_idx
  ON campaigns (org_id, created_at DESC, id DESC);
CREATE INDEX campaigns_org_status_created_idx
  ON campaigns (org_id, status, created_at DESC, id DESC);
CREATE INDEX campaigns_org_updated_idx
  ON campaigns (org_id, updated_at DESC, id DESC);

-- ---------------------------------------------------------------------------
-- 8. The scheduler sweep -- which campaigns need attention right now
-- ---------------------------------------------------------------------------
--
-- Two questions, asked on every worker tick across ALL organizations, which is the one place
-- a global scan would be tempting and would not survive growth.
--
--   activation:   scheduled campaigns whose earliest instant has arrived
--   progression:  in-progress campaigns with work or deadlines left
--
-- Both partial on the status that can answer them, so each index holds only campaigns that are
-- actually live. A deployment with a hundred thousand finished campaigns and three running
-- ones scans three rows.
CREATE INDEX campaigns_activation_idx
  ON campaigns (schedule_earliest_at, id)
  WHERE status = 'scheduled';

CREATE INDEX campaigns_progression_idx
  ON campaigns (dispatch_deadline_at, id)
  WHERE status = 'in-progress';

COMMENT ON INDEX campaign_contacts_claim_idx IS
  'The dial-order claim path. Partial on pending so it shrinks as the campaign drains, which is when the finalization sweep queries it hardest.';
COMMENT ON INDEX campaigns_progression_idx IS
  'Partial on in-progress so the worker tick is proportional to live campaigns, not to campaigns that have ever existed.';
