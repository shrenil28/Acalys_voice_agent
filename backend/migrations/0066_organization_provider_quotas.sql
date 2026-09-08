-- ---------------------------------------------------------------------------
-- Round 4B -- a limit an organization cannot exceed
-- ---------------------------------------------------------------------------
--
-- 4A recorded what an organization used. Nothing stopped it. One organization could consume a
-- provider account without bound, and where that account is the deployment's own -- every
-- organization that has brought no key of its own -- the cost lands on Acalys with no ceiling
-- and no signal until an invoice arrives.
--
-- This is NOT the same thing as `provider_quota_exhausted` in the runtime failure taxonomy.
-- That code means the customer's account with the PROVIDER ran out, and the remedy is to top
-- that account up. This is a limit Acalys imposes, and the remedy is a different conversation.
-- Reporting one as the other would send a customer to fix something that is not broken.

CREATE TABLE organization_provider_quotas (
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider_key text NOT NULL,
  unit text NOT NULL,
  -- Calendar windows anchored to UTC, not rolling ones.
  --
  -- A rolling window resists bursts better, but it cannot be explained to a customer without
  -- describing an algorithm, and it never resets at a moment anyone can point to. A calendar
  -- month is what an invoice uses and what "your limit resets on the 1st" means.
  window_kind text NOT NULL,
  limit_quantity numeric(20, 6) NOT NULL,

  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  -- One limit per organization, provider, unit and window. Two limits on the same thing would
  -- make "which one applies" a question with no answer in the data.
  PRIMARY KEY (org_id, provider_key, unit, window_kind),

  CONSTRAINT organization_provider_quotas_unit_chk
    CHECK (unit IN ('tokens', 'requests', 'seconds')),
  CONSTRAINT organization_provider_quotas_window_chk
    CHECK (window_kind IN ('day', 'month')),
  -- Zero is a meaningful limit: it stops an organization entirely, which is what suspending
  -- one looks like. Negative is not, and would refuse everything while reading as a number
  -- somebody meant.
  CONSTRAINT organization_provider_quotas_limit_chk CHECK (limit_quantity >= 0)
);

COMMENT ON TABLE organization_provider_quotas IS
  'Limits Acalys imposes on an organization. NO ROW MEANS NO LIMIT -- every organization that predates this table is unaffected.';
COMMENT ON COLUMN organization_provider_quotas.window_kind IS
  'Calendar day or calendar month, anchored to UTC. Chosen over a rolling window because a customer can be told when it resets.';
COMMENT ON COLUMN organization_provider_quotas.limit_quantity IS
  'Zero is a real limit and stops the organization entirely; it is not "unlimited". Unlimited is the absence of a row.';

-- The enforcement read is "this organization, this provider, all units" on every unit of work,
-- so it is worth being a single index scan.
CREATE INDEX organization_provider_quotas_lookup_idx
  ON organization_provider_quotas(org_id, provider_key);
