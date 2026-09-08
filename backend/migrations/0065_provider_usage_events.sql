-- ---------------------------------------------------------------------------
-- Round 4A -- what an organization used, and whose account paid for it
-- ---------------------------------------------------------------------------
--
-- Rounds 1-3 and 6 decided WHICH account a unit of work authenticates against. Nothing
-- recorded what that work cost or who bore it, so the deployment could answer "whose key ran
-- this" but not "how much did this organization use" or "what is Acalys paying for on behalf
-- of customers who brought no key".
--
-- Two questions, deliberately answered by one row:
--
--   usage  -- how much did this organization consume  (always recorded)
--   cost   -- whose provider account bore it          (recorded when there IS an account)
--
-- They are separate because they diverge. A deployment configured with an embedding provider
-- that runs locally bills nobody, but the organization still consumed work that a quota must
-- be able to stop. Recording usage only when money changed hands would make such a deployment
-- unlimited, which is the opposite of what a quota is for.

CREATE TABLE provider_usage_events (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,

  -- WHAT was used.
  provider_key text NOT NULL,
  unit text NOT NULL,
  -- Fractional units exist (audio seconds), and floating point would make a month's sum
  -- depend on the order rows were added. numeric is exact.
  quantity numeric(20, 6) NOT NULL,

  -- WHO bore it. `none` is not "unknown": it is a positive statement that this work
  -- authenticated against nothing, so there is no account to attribute a cost to.
  account_kind text NOT NULL,
  -- Deliberately NOT a foreign key. A credential is deleted when a customer revokes it, and
  -- the record of what it was used for must survive that -- an accounting row that vanishes
  -- when someone rotates a key cannot be reconciled against a provider invoice.
  credential_id text,

  -- WHICH unit of work produced it, so a row can be traced back and, more importantly, so a
  -- retry cannot count twice.
  resource_kind text NOT NULL,
  resource_id text NOT NULL,

  occurred_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT provider_usage_events_unit_chk
    CHECK (unit IN ('tokens', 'requests', 'seconds')),
  CONSTRAINT provider_usage_events_account_kind_chk
    CHECK (account_kind IN ('organization', 'platform', 'none')),
  CONSTRAINT provider_usage_events_resource_kind_chk
    CHECK (resource_kind IN ('call', 'file_ingestion', 'kb_query')),

  -- Quantity may be zero (a request that returned nothing still happened) but never negative:
  -- there is no such thing as negative consumption, and permitting it would let one bad write
  -- silently cancel real usage out of a quota total.
  CONSTRAINT provider_usage_events_quantity_chk CHECK (quantity >= 0),

  -- The shape rule. An organization account names the credential it used; a platform account
  -- and an unbilled one have no credential to name. Without this, `credential_id` could be
  -- left null on an organization row and the cost would silently become unattributable.
  CONSTRAINT provider_usage_events_account_shape_chk CHECK (
    CASE account_kind
      WHEN 'organization' THEN credential_id IS NOT NULL
      ELSE credential_id IS NULL
    END
  )
);

-- ---------------------------------------------------------------------------
-- Counting once
-- ---------------------------------------------------------------------------
--
-- Every producer of these rows retries. An ingestion job that fails after embedding and
-- before committing runs again; a Call that reconnects reports again. Without a uniqueness
-- rule the retry adds a second row and the organization is billed twice for work done once.
--
-- The key is the unit of work, the PROVIDER, and the unit measured.
--
-- All three are load-bearing. One file ingestion may record both tokens and requests, but only
-- ever one of each -- that is the `unit`. And one unit of work bills SEVERAL providers: a Call
-- runs a model, a voice and a transcriber, and each of them charges for the same duration. A
-- key without `provider_key` would keep whichever provider reported first and silently discard
-- the rest, which is the shape of an under-billing nobody would notice.
--
-- Enforced by the DATABASE rather than a check-then-insert in the service, because two workers
-- racing the same job would both pass the check.
CREATE UNIQUE INDEX provider_usage_events_once_idx
  ON provider_usage_events(org_id, provider_key, resource_kind, resource_id, unit);

-- Answering "what did this organization use this month, by provider" -- the query a quota
-- window and an invoice reconciliation both run.
CREATE INDEX provider_usage_events_org_window_idx
  ON provider_usage_events(org_id, provider_key, occurred_at DESC);

-- Answering "what is Acalys paying for", which is the platform-account subset specifically.
CREATE INDEX provider_usage_events_account_idx
  ON provider_usage_events(account_kind, provider_key, occurred_at DESC)
  WHERE account_kind = 'platform';

COMMENT ON TABLE provider_usage_events IS
  'What an organization consumed and whose provider account bore it. Unique per (unit of work, unit) so a retry cannot double-count.';
COMMENT ON COLUMN provider_usage_events.credential_id IS
  'The organization credential that paid, when one did. Intentionally not a foreign key: this record must outlive a revoked credential.';
COMMENT ON COLUMN provider_usage_events.account_kind IS
  'organization = the customer''s own key paid; platform = the deployment paid; none = the work authenticated against nothing and cost nobody anything.';

-- ---------------------------------------------------------------------------
-- A usage record is history, not state
-- ---------------------------------------------------------------------------
--
-- Accounting rows are only trustworthy if they cannot be edited after the fact. A correction
-- is a new row, not a rewrite of an old one -- the same reasoning that makes `ended_at`
-- immutable on a Call.
CREATE OR REPLACE FUNCTION reject_provider_usage_event_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'provider usage events are immutable once written' USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER provider_usage_events_immutable_trigger
  BEFORE UPDATE ON provider_usage_events
  FOR EACH ROW EXECUTE FUNCTION reject_provider_usage_event_mutation();
