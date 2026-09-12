-- ---------------------------------------------------------------------------
-- Campaigns 2 -- durable campaign slot authority
-- ---------------------------------------------------------------------------
--
-- Campaign concurrency and organization concurrency are different limits with different
-- owners, and this table is only the first one. The organization limit is untouched: the Call
-- dispatcher still acquires `organization_concurrency_limits` at dispatch time exactly as it
-- does for a Call nobody's campaign asked for. A campaign slot reserves nothing there.
--
-- So both hold at once, which is the point:
--
--     active Calls for a Campaign      <= campaigns.max_concurrency
--     active Calls for an Organization <= organization_concurrency_limits.concurrency_limit
--
-- A campaign may therefore hold ten campaign slots while the organization grants it two
-- dispatches. That is not a bug -- it is what "this campaign may run ten at a time, and the
-- organization may run twenty across everything" means.
--
-- ---------------------------------------------------------------------------
-- Why a table and a counter rather than either alone
-- ---------------------------------------------------------------------------
--
-- The counter (`campaigns.active_slot_count`) is what makes the limit checkable in one read
-- under one row lock, so two workers racing for the last slot serialize on the campaign row
-- and exactly one wins. A COUNT(*) over this table would be correct but would either take a
-- table lock or race.
--
-- The rows are what make the counter repairable and attributable. A bare counter that drifts
-- is unfixable -- nothing says which call it is counting -- and it has no way to refuse a
-- double release. Together: the counter decides, the rows explain and reconcile.
--
-- This mirrors `call_concurrency_leases` + `organization_concurrency_limits.active_lease_count`
-- deliberately. An operator who understands one now understands the other.
--
-- ---------------------------------------------------------------------------
-- The two lives of a lease
-- ---------------------------------------------------------------------------
--
--   UNBOUND   call_id IS NULL, expires_at IS NOT NULL
--             Held across the blocking pre-dial request, when no Call exists yet and nothing
--             else can vouch for the slot. This is the ONLY window that needs a time-based
--             expiry, and it is the only thing the recovery sweep reclaims.
--
--   BOUND     call_id IS NOT NULL, expires_at IS NULL
--             The Call exists and is authoritative. No expiry, because a lease must never be
--             reclaimed out from underneath a live phone call -- a timer cannot know whether
--             a two-hour call is stuck or simply long. Released by Call-terminal
--             reconciliation instead.
--
-- The CHECK below states that as an equivalence, so a lease cannot be in neither life or
-- both, and the sweep's WHERE clause can never accidentally match a bound lease.
--
-- Acquisition commits in the SAME transaction as the Call insert, so a rolled-back admission
-- rolls the slot back with it. There is no compensating release to get wrong.

CREATE TABLE campaign_capacity_leases (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  campaign_id text NOT NULL,
  contact_id text NOT NULL,

  -- Set when the lease binds to its Call, inside the admission transaction. Never changed
  -- afterwards; the trigger below refuses re-pointing.
  call_id text,

  -- Which process is holding an unbound lease. Diagnostics, not authority -- the unique index
  -- is what actually prevents a second holder.
  worker_id text NOT NULL,

  acquired_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  bound_at timestamptz,
  released_at timestamptz,
  release_reason text,

  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT campaign_capacity_leases_campaign_org_fk
    FOREIGN KEY (org_id, campaign_id) REFERENCES campaigns (org_id, id) ON DELETE CASCADE,
  CONSTRAINT campaign_capacity_leases_contact_org_fk
    FOREIGN KEY (org_id, contact_id) REFERENCES campaign_contacts (org_id, id) ON DELETE CASCADE,
  CONSTRAINT campaign_capacity_leases_call_org_fk
    FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,

  CONSTRAINT campaign_capacity_leases_life_chk CHECK (
    (call_id IS NULL) = (expires_at IS NOT NULL)
  ),
  CONSTRAINT campaign_capacity_leases_bound_at_chk CHECK (
    (bound_at IS NOT NULL) = (call_id IS NOT NULL)
  ),
  CONSTRAINT campaign_capacity_leases_release_chk CHECK (
    (released_at IS NULL) = (release_reason IS NULL)
  ),
  CONSTRAINT campaign_capacity_leases_worker_chk CHECK (
    char_length(worker_id) BETWEEN 1 AND 128
  ),
  CONSTRAINT campaign_capacity_leases_release_reason_chk CHECK (
    release_reason IS NULL OR char_length(release_reason) <= 64
  )
);

-- The exactly-once acquire, and the reason a double release cannot happen.
--
-- One active lease per contact means: a second worker cannot claim a contact that is already
-- being worked, a retry cannot acquire a second slot for work already in flight, and the
-- release path -- a conditional UPDATE on `released_at IS NULL` -- can only ever match one row.
-- The claim query's anti-join reads this index, and because it holds at most max_concurrency
-- live rows per campaign it stays tiny however large the audience is.
CREATE UNIQUE INDEX campaign_capacity_leases_contact_active_uidx
  ON campaign_capacity_leases (contact_id)
  WHERE released_at IS NULL;

-- One active lease per Call, so a Call can never be counted twice against a campaign's limit.
CREATE UNIQUE INDEX campaign_capacity_leases_call_active_uidx
  ON campaign_capacity_leases (call_id)
  WHERE released_at IS NULL AND call_id IS NOT NULL;

-- The reconciliation scan: bound leases whose Call has gone terminal.
CREATE INDEX campaign_capacity_leases_active_call_idx
  ON campaign_capacity_leases (call_id)
  WHERE released_at IS NULL AND call_id IS NOT NULL;

-- The crash-recovery sweep. Partial on exactly the unbound-and-unreleased population, which
-- is bounded by total campaign concurrency across the deployment rather than by audience size,
-- so the sweep never degrades into a scan of every lease ever taken.
CREATE INDEX campaign_capacity_leases_expiry_idx
  ON campaign_capacity_leases (expires_at)
  WHERE released_at IS NULL AND call_id IS NULL;

CREATE INDEX campaign_capacity_leases_campaign_active_idx
  ON campaign_capacity_leases (campaign_id)
  WHERE released_at IS NULL;

COMMENT ON TABLE campaign_capacity_leases IS
  'One row per held campaign slot. Also the contact claim token: a contact being worked on is a contact with an unbound active lease, so ownership has exactly one mechanism instead of two that can disagree.';
COMMENT ON COLUMN campaign_capacity_leases.expires_at IS
  'Set only while the lease is unbound -- the pre-dial window, where no Call exists to vouch for the slot. NULL once bound, because a live Call must never have its slot reclaimed by a timer.';
COMMENT ON COLUMN campaign_capacity_leases.worker_id IS
  'Diagnostics only. The partial unique index on (contact_id) WHERE released_at IS NULL is what actually prevents a second holder.';

-- ---------------------------------------------------------------------------
-- A lease's Call link is a fact, not a field
-- ---------------------------------------------------------------------------
--
-- Re-pointing a bound lease would move a slot between two real phone calls and leave the
-- counter describing neither. Releasing is likewise one-way: a released lease that came back
-- would be a slot handed out twice.

CREATE FUNCTION campaign_capacity_leases_enforce_monotonic() RETURNS trigger AS $$
BEGIN
  IF OLD.call_id IS NOT NULL AND NEW.call_id IS DISTINCT FROM OLD.call_id THEN
    RAISE EXCEPTION 'campaign capacity lease % is already bound to call %', OLD.id, OLD.call_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'campaign_capacity_leases_binding_is_final';
  END IF;
  IF OLD.released_at IS NOT NULL AND NEW.released_at IS DISTINCT FROM OLD.released_at THEN
    RAISE EXCEPTION 'campaign capacity lease % is already released', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'campaign_capacity_leases_release_is_final';
  END IF;
  IF NEW.contact_id IS DISTINCT FROM OLD.contact_id
     OR NEW.campaign_id IS DISTINCT FROM OLD.campaign_id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
  THEN
    RAISE EXCEPTION 'campaign capacity lease identity is immutable (lease %)', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'campaign_capacity_leases_identity_immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER campaign_capacity_leases_monotonic
  BEFORE UPDATE ON campaign_capacity_leases
  FOR EACH ROW EXECUTE FUNCTION campaign_capacity_leases_enforce_monotonic();
