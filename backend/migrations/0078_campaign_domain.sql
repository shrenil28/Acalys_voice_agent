-- ---------------------------------------------------------------------------
-- Campaigns 1 -- the orchestration domain
-- ---------------------------------------------------------------------------
--
-- A Campaign decides WHICH contact becomes a Call, WHEN, and exactly once. It does not place
-- calls, run them, record them or price them. Everything after "this contact is eligible" is
-- the existing Call domain, unchanged.
--
-- Two tables carry that: `campaigns` is immutable execution configuration plus a lifecycle,
-- and `campaign_contacts` is an ordered audience where each row may become at most one Call.
--
-- ---------------------------------------------------------------------------
-- Why so much of this is a CHECK rather than a service method
-- ---------------------------------------------------------------------------
--
-- A campaign can turn into ten thousand phone calls to real people. The rules that stop that
-- happening twice, happening after cancellation, or happening against another organization's
-- phone number are not validation -- they are the product. Expressed only in TypeScript they
-- hold until the first script, backfill or console session goes around the service, which is
-- exactly the moment they matter most.
--
-- So the database owns: organization coherence, the target XOR, the phone-number-mode XOR,
-- the contact->Call cardinality, terminality monotonicity, and the immutability of launched
-- configuration. The service still checks all of it and returns good errors; the database is
-- what makes those checks true rather than merely customary.

-- ---------------------------------------------------------------------------
-- Prerequisite: the tenancy key phone numbers never needed until now
-- ---------------------------------------------------------------------------
--
-- Assistants, Squads, Calls and credentials all carry a UNIQUE (org_id, id) so other tables
-- can reference them through a COMPOSITE foreign key and have the database prove
-- same-organization ownership. Phone numbers never acquired one, because until now nothing
-- referenced a phone number from another table.
--
-- Campaigns reference one twice -- once per campaign in simple mode, once per contact in
-- dial-plan mode -- and both must be provably same-organization, so the key is added here
-- rather than the references being weakened to a plain `id` FK plus a service check.

CREATE UNIQUE INDEX IF NOT EXISTS phone_numbers_org_id_id_uidx
  ON phone_numbers (org_id, id);

-- ---------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------
--
-- Spelled exactly as the public V2 contract spells them, hyphens and dots included, so the
-- presenter is a projection and never a translation table. A value that only exists to be
-- renamed on the way out is a value two layers can disagree about.

CREATE TYPE campaign_status AS ENUM (
  'scheduled',
  'in-progress',
  'ended',
  'cancelled',
  'archived'
);

CREATE TYPE campaign_ended_reason AS ENUM (
  'campaign.scheduled.ended-by-user',
  'campaign.in-progress.ended-by-user',
  'campaign.ended.success'
);

-- Declaration order is meaningful: it is the lifecycle order the public contacts API sorts
-- by when asked to sort by status. Postgres orders an enum by declaration, so `ORDER BY
-- status` is already the documented lifecycle order and needs no CASE expression and no
-- second rank column that could drift from it.
CREATE TYPE campaign_contact_status AS ENUM (
  'contact.pending',
  'contact.dispatched',
  'contact.completed',
  'contact.failed',
  'contact.skipped',
  'contact.predial-failed'
);

-- Which side of the Campaign the caller chose. `workflow` is deliberately absent: Acalys has
-- no Workflow execution domain, and a column that can hold a value nothing can run would
-- turn a clear create-time refusal into a row that fails much later for a worse reason.
CREATE TYPE campaign_target_kind AS ENUM ('assistant', 'squad');

-- Simple mode names one number for the whole audience; dial-plan mode assigns numbers per
-- contact subset. Both resolve to the same per-contact `phone_number_id`, so the mode is
-- recorded rather than inferred -- a campaign whose dial plan happened to use one number is
-- still a dial-plan campaign, and must present as one.
CREATE TYPE campaign_phone_number_mode AS ENUM ('single', 'dial_plan');

-- What a pre-dial request concluded. Separate from contact status because the decision is
-- evidence about an external system, and it must survive as evidence even after the contact
-- moves on: "skipped" alone cannot tell an operator whether the server said no or never
-- answered.
CREATE TYPE campaign_predial_decision AS ENUM ('eligible', 'ineligible', 'failed');

-- ---------------------------------------------------------------------------
-- campaigns
-- ---------------------------------------------------------------------------

CREATE TABLE campaigns (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,

  name text NOT NULL,

  -- Target identity only. Never a copy of the Assistant or Squad document: reproducing what
  -- a Call actually executed is the Call's job, and it already does it properly through
  -- runtime resolution and the frozen Squad universe. A configuration snapshot taken here
  -- would be a second, weaker answer to a question that already has a good one.
  target_kind campaign_target_kind NOT NULL,
  assistant_id text,
  squad_id text,

  phone_number_mode campaign_phone_number_mode NOT NULL,
  -- Set only in simple mode. In dial-plan mode the numbers live on the contacts, because
  -- that is where they differ.
  phone_number_id text,

  -- Absolute instants, always. The execution decision compares these against the database
  -- clock and nothing else.
  schedule_earliest_at timestamptz,
  schedule_latest_at timestamptz,
  -- Presentation truth, not execution truth. Kept so the dashboard can redisplay and
  -- duplicate the window in the timezone the operator actually chose, which an absolute
  -- instant cannot recover. Never read by an eligibility decision.
  schedule_timezone text,

  max_concurrency integer NOT NULL DEFAULT 10,

  assistant_overrides jsonb NOT NULL DEFAULT '{}'::jsonb,
  squad_overrides jsonb NOT NULL DEFAULT '{}'::jsonb,

  -- Non-secret server document: url, timeout, header NAMES, network policy, encrypted paths,
  -- backoff plan. Header values live encrypted in campaign_server_headers. Same split phone
  -- numbers already use, for the same reason: a configuration read must be able to describe
  -- the integration without decrypting anything.
  server jsonb NOT NULL DEFAULT jsonb_build_object(
    'url', '',
    'timeoutSeconds', 20,
    'headerNames', '[]'::jsonb,
    'encryptedPaths', '[]'::jsonb,
    'networkPolicy', jsonb_build_object('staticEgressEnabled', false),
    'backoffPlan', 'null'::jsonb
  ),
  server_credential_id text,

  -- The selection is frozen with the campaign. Events produced tomorrow use the selection
  -- made at launch, not whatever a global default has become since.
  server_messages text[] NOT NULL DEFAULT ARRAY[]::text[],
  -- Distinguishes "the caller sent no serverMessages field" from "the caller sent []".
  -- Those are different intentions and an empty array cannot express both.
  server_messages_selected boolean NOT NULL DEFAULT false,

  -- Pre-dial is opt-in by the PRESENCE of predialPlan; `enabled:false` keeps the plan while
  -- turning the webhook off, which is what makes a duplicated campaign able to inherit the
  -- plan without inheriting the calls.
  predial_configured boolean NOT NULL DEFAULT false,
  predial_enabled boolean NOT NULL DEFAULT false,

  status campaign_status NOT NULL,
  ended_reason campaign_ended_reason,

  -- Computed once at activation as min(started_at + 1 hour, schedule_latest_at). Persisted
  -- rather than recomputed so eligibility is one indexed comparison against the DB clock
  -- instead of an expression over three nullable columns on every claim.
  dispatch_deadline_at timestamptz,

  started_at timestamptz,
  ended_at timestamptz,
  cancelled_at timestamptz,
  archived_at timestamptz,

  -- How many Calls this campaign currently has in flight. The counter half of the slot
  -- authority; campaign_capacity_leases (0079) is the row half. Mutated only under a row
  -- lock on this table, which is what serializes two workers racing for the last slot.
  active_slot_count integer NOT NULL DEFAULT 0,

  duplicated_from_campaign_id text,

  created_by_actor_type text NOT NULL,
  created_by_actor_id text,

  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  -- Tenancy is structural. A composite foreign key cannot be pointed at another
  -- organization's Assistant, Squad, phone number or credential, so cross-tenant reference
  -- is impossible rather than merely refused by a service that remembered to check.
  CONSTRAINT campaigns_org_id_uk UNIQUE (org_id, id),

  CONSTRAINT campaigns_assistant_org_fk
    FOREIGN KEY (org_id, assistant_id) REFERENCES assistants (org_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT campaigns_squad_org_fk
    FOREIGN KEY (org_id, squad_id) REFERENCES squads (org_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT campaigns_phone_number_org_fk
    FOREIGN KEY (org_id, phone_number_id) REFERENCES phone_numbers (org_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT campaigns_server_credential_fk
    FOREIGN KEY (org_id, server_credential_id) REFERENCES organization_credentials (org_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT campaigns_duplicated_from_org_fk
    FOREIGN KEY (org_id, duplicated_from_campaign_id) REFERENCES campaigns (org_id, id)
    ON UPDATE RESTRICT ON DELETE SET NULL,

  -- The target XOR, stated as "the column matching the kind is present and the other is
  -- absent" rather than "exactly one is non-null". The weaker form would allow a row whose
  -- target_kind says assistant while only squad_id is set.
  CONSTRAINT campaigns_target_shape_chk CHECK (
    (target_kind = 'assistant' AND assistant_id IS NOT NULL AND squad_id IS NULL)
    OR
    (target_kind = 'squad' AND squad_id IS NOT NULL AND assistant_id IS NULL)
  ),

  CONSTRAINT campaigns_phone_number_shape_chk CHECK (
    (phone_number_mode = 'single' AND phone_number_id IS NOT NULL)
    OR
    (phone_number_mode = 'dial_plan' AND phone_number_id IS NULL)
  ),

  CONSTRAINT campaigns_name_chk CHECK (char_length(name) BETWEEN 1 AND 200),

  -- 500 is the public ceiling. The organization's own limit is applied on top at create
  -- time; it is not repeated here because it lives in another table and would go stale.
  CONSTRAINT campaigns_max_concurrency_chk CHECK (max_concurrency BETWEEN 1 AND 500),

  CONSTRAINT campaigns_active_slot_count_chk CHECK (
    active_slot_count >= 0 AND active_slot_count <= max_concurrency
  ),

  CONSTRAINT campaigns_schedule_window_chk CHECK (
    schedule_latest_at IS NULL
    OR schedule_earliest_at IS NULL
    OR schedule_latest_at >= schedule_earliest_at
  ),

  -- A latest-only window has no meaning: without an earliest instant there is nothing for it
  -- to bound.
  CONSTRAINT campaigns_schedule_shape_chk CHECK (
    schedule_latest_at IS NULL OR schedule_earliest_at IS NOT NULL
  ),

  -- IANA names only, and only when a window exists. Length-bounded and character-bounded so
  -- the column cannot become a free-text field the dashboard then renders.
  CONSTRAINT campaigns_schedule_timezone_chk CHECK (
    schedule_timezone IS NULL
    OR (
      schedule_earliest_at IS NOT NULL
      AND char_length(schedule_timezone) BETWEEN 1 AND 64
      AND schedule_timezone ~ '^[A-Za-z][A-Za-z0-9_+./-]*$'
    )
  ),

  -- `enabled` without `configured` would be a campaign that intends to run a webhook it was
  -- never given a plan for.
  CONSTRAINT campaigns_predial_shape_chk CHECK (
    predial_configured OR NOT predial_enabled
  ),

  -- Terminal states carry their timestamps, non-terminal states do not.
  --
  -- Deliberately one-directional rather than an equivalence. Archive absorbs a campaign from
  -- any prior state, so `archived` is reachable both with and without a cancellation having
  -- happened, and an equivalence would have to reconstruct which -- an expression whose NULL
  -- arms silently pass rather than fail. "A cancellation timestamp implies a cancelled or
  -- archived campaign" is the part that is actually true, so it is the part asserted.
  CONSTRAINT campaigns_cancelled_at_chk CHECK (
    cancelled_at IS NULL OR status IN ('cancelled', 'archived')
  ),
  CONSTRAINT campaigns_cancelled_reason_chk CHECK (
    status <> 'cancelled' OR (cancelled_at IS NOT NULL AND ended_reason IN (
      'campaign.scheduled.ended-by-user', 'campaign.in-progress.ended-by-user'
    ))
  ),
  CONSTRAINT campaigns_archived_at_chk CHECK ((archived_at IS NOT NULL) = (status = 'archived')),
  CONSTRAINT campaigns_ended_at_chk CHECK (
    ended_at IS NULL OR status IN ('ended', 'cancelled', 'archived')
  ),
  CONSTRAINT campaigns_started_at_chk CHECK (
    started_at IS NOT NULL OR status IN ('scheduled', 'cancelled', 'archived')
  ),

  -- The ended reason is not free choice: it says which lifecycle produced the end, and the
  -- lifecycle is recorded elsewhere. Pairing them here stops a cancellation being reported
  -- as a success.
  CONSTRAINT campaigns_ended_reason_shape_chk CHECK (
    ended_reason IS NULL
    OR status IN ('ended', 'cancelled', 'archived')
  ),

  -- A campaign that has not started cannot have a dispatch deadline, because the deadline is
  -- derived from the moment it started.
  CONSTRAINT campaigns_dispatch_deadline_chk CHECK (
    dispatch_deadline_at IS NULL OR started_at IS NOT NULL
  ),

  CONSTRAINT campaigns_self_duplicate_chk CHECK (duplicated_from_campaign_id <> id),

  CONSTRAINT campaigns_server_messages_len_chk CHECK (
    array_length(server_messages, 1) IS NULL OR array_length(server_messages, 1) <= 16
  )
);

COMMENT ON TABLE campaigns IS
  'Immutable bulk-call orchestration configuration plus its lifecycle. Owns which contacts become Calls and when; owns nothing about how a Call executes.';
COMMENT ON COLUMN campaigns.dispatch_deadline_at IS
  'min(started_at + capacity horizon, schedule_latest_at). Past this instant no new Call may be created for this campaign. Persisted so eligibility is one indexed comparison.';
COMMENT ON COLUMN campaigns.active_slot_count IS
  'Calls this campaign currently has in flight. Counter half of the campaign slot authority; mutated only under a row lock on this row, which is what serializes workers racing for the last slot.';
COMMENT ON COLUMN campaigns.schedule_timezone IS
  'Presentation truth only -- the IANA zone the operator chose, kept so the dashboard can redisplay and duplicate the window faithfully. Never consulted for an eligibility decision.';
COMMENT ON COLUMN campaigns.server IS
  'Non-secret server configuration. Header VALUES live encrypted in campaign_server_headers, never here, so this document is safe to diff, log and present.';
COMMENT ON COLUMN campaigns.server_messages_selected IS
  'Whether the caller supplied a serverMessages selection at all. An empty array cannot distinguish "not provided" from "explicitly none", and those mean different things.';

-- ---------------------------------------------------------------------------
-- campaign_server_headers
-- ---------------------------------------------------------------------------
--
-- Values only, encrypted, one row per header. Modelled on phone_number_server_headers rather
-- than invented: same encryption envelope, same key-version column, same reason for existing.

CREATE TABLE campaign_server_headers (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  campaign_id text NOT NULL,
  position integer NOT NULL,
  name text NOT NULL,
  value_ciphertext text NOT NULL,
  value_iv text NOT NULL,
  value_tag text NOT NULL,
  value_key_version integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT campaign_server_headers_campaign_org_fk
    FOREIGN KEY (org_id, campaign_id) REFERENCES campaigns (org_id, id) ON DELETE CASCADE,
  -- Case-insensitive: HTTP field names are case-insensitive, so two rows differing only in
  -- case would make the effective request depend on insertion order nobody can see.
  CONSTRAINT campaign_server_headers_name_chk CHECK (char_length(name) BETWEEN 1 AND 512),
  CONSTRAINT campaign_server_headers_position_chk CHECK (position >= 0)
);

CREATE UNIQUE INDEX campaign_server_headers_campaign_name_uidx
  ON campaign_server_headers (campaign_id, lower(name));
CREATE INDEX campaign_server_headers_campaign_position_idx
  ON campaign_server_headers (campaign_id, position);

COMMENT ON TABLE campaign_server_headers IS
  'Encrypted header values for a campaign server destination. Names live in campaigns.server; only values are here, and a read never returns one.';

-- ---------------------------------------------------------------------------
-- campaign_contacts
-- ---------------------------------------------------------------------------

CREATE TABLE campaign_contacts (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  campaign_id text NOT NULL,

  -- Immutable audience order, and therefore dial order. Assigned at ingestion from the
  -- upload/array order and never recomputed: it is the only stable way to talk about "the
  -- 4,312th row of the CSV" once statuses start changing.
  position integer NOT NULL,

  -- Resolved at ingestion from either the campaign's single number or the dial-plan entry
  -- this contact came from, so the dispatch path reads one column and never re-derives which
  -- mode it is in.
  phone_number_id text NOT NULL,

  number text NOT NULL,
  sip_uri text,
  extension text,
  number_e164_check_enabled boolean NOT NULL DEFAULT true,

  name text,
  email text,
  external_id text,

  -- Per-contact overrides, deep-merged over the campaign-level overrides at dispatch and then
  -- handed to ordinary Call admission. This is the CSV's dynamic columns' final resting place;
  -- there is no Campaign templating engine and no second variable system.
  assistant_overrides jsonb NOT NULL DEFAULT '{}'::jsonb,
  squad_overrides jsonb NOT NULL DEFAULT '{}'::jsonb,

  status campaign_contact_status NOT NULL DEFAULT 'contact.pending',

  -- At most one Call, ever. NULL before dispatch, and still NULL for a contact that reached a
  -- terminal status without a Call ever existing -- which is the normal outcome for a skip or
  -- a pre-dial failure, not an anomaly.
  call_id text,

  -- Pre-dial evidence. Persisted rather than logged because it decides retry behaviour after
  -- a crash: an attempt id that survives lets a retry be the SAME request rather than a
  -- second one, which is the difference between a deterministic retry and a multiplied
  -- customer side effect.
  predial_attempt_id text,
  predial_attempt_count integer NOT NULL DEFAULT 0,
  predial_requested_at timestamptz,
  predial_decision campaign_predial_decision,
  predial_failure_code text,
  predial_decided_at timestamptz,

  dispatched_at timestamptz,
  terminal_at timestamptz,
  -- Projection of the Call's ended reason, or a campaign-side reason for contacts that never
  -- had a Call. A projection, not truth: the Call remains authoritative for its own outcome.
  ended_reason text,

  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT campaign_contacts_org_id_uk UNIQUE (org_id, id),

  CONSTRAINT campaign_contacts_campaign_org_fk
    FOREIGN KEY (org_id, campaign_id) REFERENCES campaigns (org_id, id) ON DELETE CASCADE,
  CONSTRAINT campaign_contacts_phone_number_org_fk
    FOREIGN KEY (org_id, phone_number_id) REFERENCES phone_numbers (org_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT campaign_contacts_call_org_fk
    FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,

  -- Two identical destinations may legitimately appear twice in one audience -- a person can
  -- be owed two calls -- so position, not number, is what makes a contact unique.
  CONSTRAINT campaign_contacts_campaign_position_uk UNIQUE (campaign_id, position),
  CONSTRAINT campaign_contacts_position_chk CHECK (position >= 0),

  -- The exactly-once cardinality, from the Call's side. One Call can back at most one
  -- campaign contact, so a Call cannot be double-counted into two campaigns' metrics.
  CONSTRAINT campaign_contacts_call_uk UNIQUE (call_id),

  -- Dispatched means a Call exists. The converse is deliberately NOT asserted: a completed or
  -- failed contact still has its call_id, which is how the outcome stays explainable.
  CONSTRAINT campaign_contacts_dispatched_call_chk CHECK (
    status <> 'contact.dispatched' OR call_id IS NOT NULL
  ),

  -- A contact that never crossed the dispatch boundary must never carry a Call. This is the
  -- constraint that makes "skipped means no call was placed" a fact rather than a convention.
  CONSTRAINT campaign_contacts_no_call_when_skipped_chk CHECK (
    status NOT IN ('contact.skipped', 'contact.predial-failed') OR call_id IS NULL
  ),

  CONSTRAINT campaign_contacts_pending_shape_chk CHECK (
    status <> 'contact.pending' OR (call_id IS NULL AND dispatched_at IS NULL AND terminal_at IS NULL)
  ),

  CONSTRAINT campaign_contacts_dispatched_at_chk CHECK (
    (dispatched_at IS NOT NULL) = (status <> 'contact.pending' AND call_id IS NOT NULL)
  ),

  CONSTRAINT campaign_contacts_terminal_at_chk CHECK (
    (terminal_at IS NOT NULL) = (status IN ('contact.completed', 'contact.failed', 'contact.skipped', 'contact.predial-failed'))
  ),

  -- At least one dialable destination. A contact with neither is a row that can only ever
  -- fail, and it should fail at ingestion where the operator can fix it.
  CONSTRAINT campaign_contacts_destination_chk CHECK (
    char_length(number) BETWEEN 1 AND 80 OR sip_uri IS NOT NULL
  ),
  CONSTRAINT campaign_contacts_number_len_chk CHECK (char_length(number) <= 80),
  CONSTRAINT campaign_contacts_name_chk CHECK (name IS NULL OR char_length(name) <= 200),
  CONSTRAINT campaign_contacts_email_chk CHECK (email IS NULL OR char_length(email) <= 320),
  CONSTRAINT campaign_contacts_external_id_chk CHECK (external_id IS NULL OR char_length(external_id) <= 256),
  CONSTRAINT campaign_contacts_extension_chk CHECK (extension IS NULL OR char_length(extension) <= 64),
  CONSTRAINT campaign_contacts_sip_uri_chk CHECK (sip_uri IS NULL OR char_length(sip_uri) BETWEEN 1 AND 512),
  CONSTRAINT campaign_contacts_predial_attempts_chk CHECK (predial_attempt_count >= 0 AND predial_attempt_count <= 100),
  CONSTRAINT campaign_contacts_predial_decision_chk CHECK (
    (predial_decision IS NULL) = (predial_decided_at IS NULL)
  ),
  CONSTRAINT campaign_contacts_ended_reason_chk CHECK (
    ended_reason IS NULL OR char_length(ended_reason) <= 256
  ),

  -- No control characters in a value that reaches a dialer or a webhook body.
  CONSTRAINT campaign_contacts_number_control_chk CHECK (number !~ '[\r\n\x00]')
);

COMMENT ON TABLE campaign_contacts IS
  'One ordered audience row. May become at most one Call, and may legitimately reach a terminal status having become none.';
COMMENT ON COLUMN campaign_contacts.position IS
  'Immutable audience/upload order, and therefore dial order. Never recomputed; it is the stable way to refer to a row once statuses change.';
COMMENT ON COLUMN campaign_contacts.call_id IS
  'The single Call this contact produced, if any. UNIQUE, so one Call can never back two campaign contacts.';
COMMENT ON COLUMN campaign_contacts.predial_attempt_id IS
  'Stable identity for the blocking pre-dial request, sent as an idempotency header. A crash retries with THIS id rather than a fresh one, so a retry is the same request instead of a second side effect.';

-- ---------------------------------------------------------------------------
-- Immutability, enforced where it cannot be bypassed
-- ---------------------------------------------------------------------------
--
-- "Configuration is fixed after creation" is the central promise of the resource. A service
-- guard alone leaves it true only for callers who went through the service; this leaves it
-- true for everyone, including a well-meaning fix-up script.
--
-- Lifecycle columns are excluded because moving through the lifecycle is the one thing a
-- launched campaign is supposed to do.

CREATE FUNCTION campaigns_reject_config_update() RETURNS trigger AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.name IS DISTINCT FROM OLD.name
     OR NEW.target_kind IS DISTINCT FROM OLD.target_kind
     OR NEW.assistant_id IS DISTINCT FROM OLD.assistant_id
     OR NEW.squad_id IS DISTINCT FROM OLD.squad_id
     OR NEW.phone_number_mode IS DISTINCT FROM OLD.phone_number_mode
     OR NEW.phone_number_id IS DISTINCT FROM OLD.phone_number_id
     OR NEW.schedule_earliest_at IS DISTINCT FROM OLD.schedule_earliest_at
     OR NEW.schedule_latest_at IS DISTINCT FROM OLD.schedule_latest_at
     OR NEW.schedule_timezone IS DISTINCT FROM OLD.schedule_timezone
     OR NEW.max_concurrency IS DISTINCT FROM OLD.max_concurrency
     OR NEW.assistant_overrides IS DISTINCT FROM OLD.assistant_overrides
     OR NEW.squad_overrides IS DISTINCT FROM OLD.squad_overrides
     OR NEW.server IS DISTINCT FROM OLD.server
     OR NEW.server_credential_id IS DISTINCT FROM OLD.server_credential_id
     OR NEW.server_messages IS DISTINCT FROM OLD.server_messages
     OR NEW.server_messages_selected IS DISTINCT FROM OLD.server_messages_selected
     OR NEW.predial_configured IS DISTINCT FROM OLD.predial_configured
     OR NEW.predial_enabled IS DISTINCT FROM OLD.predial_enabled
     -- Provenance is immutable in one direction only. `campaigns_duplicated_from_org_fk` is
     -- ON DELETE SET NULL, and that action runs as an UPDATE through this very trigger, so
     -- refusing every change would make deleting a source campaign impossible. Losing the
     -- pointer when its target is gone is the one legitimate change; setting or re-pointing
     -- it afterwards is still refused.
     OR (NEW.duplicated_from_campaign_id IS DISTINCT FROM OLD.duplicated_from_campaign_id
         AND NEW.duplicated_from_campaign_id IS NOT NULL)
     OR NEW.created_by_actor_type IS DISTINCT FROM OLD.created_by_actor_type
     OR NEW.created_by_actor_id IS DISTINCT FROM OLD.created_by_actor_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'campaign configuration is immutable after creation (campaign %)', OLD.id
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'campaigns_configuration_immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER campaigns_configuration_immutable
  BEFORE UPDATE ON campaigns
  FOR EACH ROW EXECUTE FUNCTION campaigns_reject_config_update();

-- ---------------------------------------------------------------------------
-- Monotonic lifecycles
-- ---------------------------------------------------------------------------
--
-- Terminality must be one-way. Without this, a late reconciliation or a replayed worker
-- message could walk a completed contact back to pending and dial somebody a second time --
-- the single worst failure this domain has.

CREATE FUNCTION campaign_contacts_enforce_monotonic() RETURNS trigger AS $$
BEGIN
  IF OLD.status IN ('contact.completed', 'contact.failed', 'contact.skipped', 'contact.predial-failed')
     AND NEW.status IS DISTINCT FROM OLD.status
  THEN
    RAISE EXCEPTION 'campaign contact % is already terminal (%) and cannot become %', OLD.id, OLD.status, NEW.status
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'campaign_contacts_terminal_is_final';
  END IF;

  -- A Call link is a fact about something that happened. Re-pointing it would silently
  -- transfer an outcome between two real phone calls.
  IF OLD.call_id IS NOT NULL AND NEW.call_id IS DISTINCT FROM OLD.call_id THEN
    RAISE EXCEPTION 'campaign contact % is already linked to call %', OLD.id, OLD.call_id
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'campaign_contacts_call_link_is_final';
  END IF;

  IF NEW.campaign_id IS DISTINCT FROM OLD.campaign_id
     OR NEW.position IS DISTINCT FROM OLD.position
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
  THEN
    RAISE EXCEPTION 'campaign contact identity is immutable (contact %)', OLD.id
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'campaign_contacts_identity_immutable';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER campaign_contacts_monotonic
  BEFORE UPDATE ON campaign_contacts
  FOR EACH ROW EXECUTE FUNCTION campaign_contacts_enforce_monotonic();

-- A campaign that has ended, been cancelled or been archived never goes back to running.
-- Archive is the one terminal state that accepts an inbound edge from the others.
CREATE FUNCTION campaigns_enforce_monotonic() RETURNS trigger AS $$
BEGIN
  IF OLD.status = NEW.status THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'archived' THEN
    RAISE EXCEPTION 'campaign % is archived and cannot change status', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'campaigns_archived_is_final';
  END IF;
  IF OLD.status IN ('ended', 'cancelled') AND NEW.status <> 'archived' THEN
    RAISE EXCEPTION 'campaign % is % and may only be archived', OLD.id, OLD.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'campaigns_terminal_is_final';
  END IF;
  IF OLD.status = 'in-progress' AND NEW.status = 'scheduled' THEN
    RAISE EXCEPTION 'campaign % cannot return to scheduled', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'campaigns_no_restart';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER campaigns_monotonic
  BEFORE UPDATE ON campaigns
  FOR EACH ROW EXECUTE FUNCTION campaigns_enforce_monotonic();
