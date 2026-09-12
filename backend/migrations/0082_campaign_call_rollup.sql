-- ---------------------------------------------------------------------------
-- Campaigns 5 -- the Call rollup the list sort needs
-- ---------------------------------------------------------------------------
--
-- `GET /v2/campaign?sortBy=duration|cost` orders campaigns by facts that live on their Calls.
-- Both were previously accepted and then quietly ordered by createdAt, which is worse than
-- refusing them: a client asking for the most expensive campaigns got the newest ones and had
-- no way to tell. Ordering them honestly means aggregating each candidate campaign's Calls.
--
-- The aggregate is a correlated rollup, one per campaign the filter admits:
--
--   SELECT coalesce(sum(c.duration_ms), 0)
--   FROM campaign_contacts cc JOIN calls c ON c.id = cc.call_id
--   WHERE cc.campaign_id = campaigns.id
--
-- `campaign_contacts_dialed_idx` already anchors that scan on the campaign and holds only
-- dispatched contacts, but it stores no `call_id`, so every dispatched contact cost a heap
-- fetch just to learn which Call to add up. INCLUDE carries the payload into the index and the
-- contacts side becomes index-only; the Calls side is a primary-key probe. A campaign that has
-- dialed nothing touches no heap pages at all.
--
-- This replaces `campaign_contacts_dialed_idx` rather than joining it: the predicate and the
-- leading column are identical, so keeping both would mean maintaining two indexes over the
-- same rows for the same queries. `callMetrics` uses the new one unchanged.
DROP INDEX IF EXISTS campaign_contacts_dialed_idx;

CREATE INDEX campaign_contacts_call_rollup_idx
  ON campaign_contacts (campaign_id) INCLUDE (call_id)
  WHERE call_id IS NOT NULL;

COMMENT ON INDEX campaign_contacts_call_rollup_idx IS
  'Serves both callMetrics and the duration/cost list sort. Partial on dispatched contacts so it stays proportional to Calls placed rather than to audience size, and INCLUDE(call_id) keeps the contacts side index-only.';
