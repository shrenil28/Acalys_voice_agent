-- ---------------------------------------------------------------------------
-- A quota answer that does not get slower as a customer uses the product
-- ---------------------------------------------------------------------------
--
-- Round 4B read a quota by summing `provider_usage_events` over the window. Measured against
-- 500,000 events, one organization's month was 136,057 rows and the sum took 53 ms as a
-- parallel sequential scan.
--
-- An index does not fix that, and this was tested rather than assumed: a covering index on
-- (org_id, provider_key, unit, occurred_at) INCLUDE (quantity) was still passed over for a
-- sequential scan, because the query touches roughly a quarter of the table. Summing 136,057
-- rows IS the work. The cost is linear in what the customer used, so the busiest organizations
-- -- the ones a quota exists for -- get the slowest answers.
--
-- That is tolerable for a dashboard read and not for a gate on a ringing phone, where the
-- caller hears silence while it runs. Answering the call first to hide the latency is not an
-- option: it converts our latency into the customer's money.
--
-- So the total is maintained instead of derived. One row per (organization, provider, unit,
-- window), read by primary key.

CREATE TABLE provider_usage_counters (
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider_key text NOT NULL,
  unit text NOT NULL,
  -- The calendar window this total covers, anchored to UTC exactly as the quota is. Stored
  -- rather than computed so a row is addressable by primary key.
  window_kind text NOT NULL,
  window_start timestamptz NOT NULL,

  quantity numeric(20, 6) NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (org_id, provider_key, unit, window_kind, window_start),

  CONSTRAINT provider_usage_counters_unit_chk
    CHECK (unit IN ('tokens', 'requests', 'seconds')),
  CONSTRAINT provider_usage_counters_window_chk
    CHECK (window_kind IN ('day', 'month')),
  -- A counter that can go negative would let one bad increment cancel real usage out of a
  -- quota, which is the same failure the events table refuses for the same reason.
  CONSTRAINT provider_usage_counters_quantity_chk CHECK (quantity >= 0)
);

COMMENT ON TABLE provider_usage_counters IS
  'Maintained totals, so a quota check is a primary-key read rather than a scan whose cost grows with what the customer used. Incremented in the SAME transaction as the event it counts.';
COMMENT ON COLUMN provider_usage_counters.quantity IS
  'Derived from provider_usage_events and kept consistent by writing both in one transaction. The events remain the record of truth; this is an index over them that a quota can afford to read.';

-- ---------------------------------------------------------------------------
-- The counter is not a second source of truth
-- ---------------------------------------------------------------------------
--
-- `provider_usage_events` remains the record. This is a total OVER those rows, and the two are
-- written in one transaction so they cannot disagree -- which matters because a usage event is
-- deduplicated by unique index, and a retry that inserts nothing must increment nothing.
--
-- Deliberately no trigger doing the increment. A trigger would make the counter follow every
-- write to the events table including a backfill or a repair, which is exactly when an operator
-- needs to correct one without the other moving underneath them.
