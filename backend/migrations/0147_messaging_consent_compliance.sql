-- SMS phase 2: the consent and suppression ledger (2A), and the compliance and registration
-- foundations (2B).
--
-- Additive. Nothing is dropped. `sms_recipient_consents` stays: it becomes the current-state
-- projection of the ledger's all-purpose events, written by trigger from the ledger and checked
-- against it on every write, so the two cannot disagree whichever code path writes.

-- --------------------------------------------------------------------------------------------
-- The consent ledger
-- --------------------------------------------------------------------------------------------
--
-- Append-only facts per organization and recipient: never per provider, account or sender, so no
-- change of provider, account or sender can reach someone who said STOP. A row is never updated
-- or deleted (except by the organization's own deletion); a correction is a new `superseded` row,
-- and a recipient's own revocation can never be superseded.
--
-- `endpoint_id`, `source_message_id` and `campaign_id` are references without foreign keys on
-- purpose: consent history must outlive the sender, message or campaign it mentions.
--
-- No message text is stored here, ever.
CREATE TABLE messaging_consent_events (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  recipient text NOT NULL CHECK (recipient ~ '^\+[1-9][0-9]{6,14}$'),
  channel text NOT NULL DEFAULT 'sms' CHECK (channel IN ('sms')),
  purpose text CHECK (purpose IS NULL OR purpose IN (
    'conversational', 'customer_support', 'transactional', 'service', 'security', 'otp', 'marketing', 'promotional'
  )),
  kind text NOT NULL CHECK (kind IN ('granted', 'imported', 'revoked', 'resubscribed', 'expired', 'superseded')),
  source text NOT NULL CHECK (source IN (
    'inbound_keyword', 'inbound_free_text', 'web_form', 'api', 'dashboard', 'provider', 'crm_import', 'checkout',
    'account_signup', 'system', 'other'
  )),
  actor_type text NOT NULL CHECK (actor_type IN ('recipient', 'organization_user', 'organization_api_key', 'system', 'provider')),
  actor_id text CHECK (actor_id IS NULL OR char_length(actor_id) BETWEEN 1 AND 100),
  endpoint_id text CHECK (endpoint_id IS NULL OR char_length(endpoint_id) BETWEEN 1 AND 100),
  campaign_id text CHECK (campaign_id IS NULL OR char_length(campaign_id) BETWEEN 1 AND 100),
  source_message_id text CHECK (source_message_id IS NULL OR char_length(source_message_id) BETWEEN 1 AND 100),
  keyword text CHECK (keyword IS NULL OR keyword ~ '^[A-Z]{2,16}$'),
  evidence_type text CHECK (evidence_type IS NULL OR evidence_type ~ '^[a-z][a-z0-9_]{0,63}$'),
  evidence_reference text CHECK (evidence_reference IS NULL OR char_length(evidence_reference) BETWEEN 1 AND 512),
  disclosure_version text CHECK (disclosure_version IS NULL OR char_length(disclosure_version) BETWEEN 1 AND 128),
  supersedes_event_id text,
  dedupe_key text CHECK (dedupe_key IS NULL OR char_length(dedupe_key) BETWEEN 1 AND 200),
  -- Filled from the database clock by the insert trigger when not given.
  occurred_at timestamptz NOT NULL,
  effective_at timestamptz NOT NULL,
  expires_at timestamptz,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(metadata) = 'object' AND pg_column_size(metadata) <= 4096),
  CONSTRAINT messaging_consent_events_superseded_chk CHECK ((kind = 'superseded') = (supersedes_event_id IS NOT NULL)),
  -- START is the recipient asking for texts again: transport, never a purpose's consent.
  CONSTRAINT messaging_consent_events_resubscribed_chk CHECK (kind <> 'resubscribed' OR purpose IS NULL),
  -- Who can have said it. What the platform observes is the recipient's or their carrier's word;
  -- an organization can never record an event as if the recipient had sent it.
  CONSTRAINT messaging_consent_events_actor_chk CHECK (
    (source IN ('inbound_keyword', 'inbound_free_text') AND actor_type = 'recipient')
    OR (source = 'provider' AND actor_type = 'provider')
    OR (source = 'system' AND actor_type = 'system')
    OR (source NOT IN ('inbound_keyword', 'inbound_free_text', 'provider', 'system')
        AND actor_type IN ('organization_user', 'organization_api_key', 'system'))
  ),
  -- An organization's grant names what backs it; Acalys never records a bare claim of consent.
  CONSTRAINT messaging_consent_events_evidence_chk CHECK (
    kind NOT IN ('granted', 'imported') OR actor_type NOT IN ('organization_user', 'organization_api_key')
    OR (evidence_type IS NOT NULL AND evidence_reference IS NOT NULL)
  ),
  CONSTRAINT messaging_consent_events_expiry_chk CHECK (
    expires_at IS NULL OR (kind IN ('granted', 'imported') AND expires_at > effective_at)
  ),
  CONSTRAINT messaging_consent_events_order_chk CHECK (
    effective_at >= occurred_at AND occurred_at <= recorded_at + interval '5 minutes'
  ),
  -- All-purpose facts take effect when recorded or earlier, so the projection reflects them at once.
  CONSTRAINT messaging_consent_events_global_effective_chk CHECK (purpose IS NOT NULL OR effective_at <= recorded_at)
);

CREATE UNIQUE INDEX messaging_consent_events_org_id_idx ON messaging_consent_events (org_id, id);
-- Replays (the same inbound message, the same provider refusal, the same API key) record once.
CREATE UNIQUE INDEX messaging_consent_events_dedupe_idx ON messaging_consent_events (org_id, dedupe_key)
  WHERE dedupe_key IS NOT NULL;
-- The read path: one recipient's facts in effective order (current state and history).
CREATE INDEX messaging_consent_events_recipient_idx
  ON messaging_consent_events (org_id, recipient, effective_at DESC, recorded_at DESC, id DESC);
CREATE INDEX messaging_consent_events_supersedes_idx ON messaging_consent_events (org_id, supersedes_event_id)
  WHERE supersedes_event_id IS NOT NULL;

ALTER TABLE messaging_consent_events ADD CONSTRAINT messaging_consent_events_supersedes_fk
  FOREIGN KEY (org_id, supersedes_event_id) REFERENCES messaging_consent_events (org_id, id);

-- Every write about one recipient is serialized on this key; a send takes it shared, so a STOP
-- either commits before the send reads consent or waits for the send's admission to commit.
CREATE FUNCTION messaging_consent_lock_key(p_org_id text, p_recipient text) RETURNS bigint
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT hashtextextended('acalys:messaging-consent:' || p_org_id || ':' || p_recipient, 0)
$$;

CREATE FUNCTION prepare_messaging_consent_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  target messaging_consent_events%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(messaging_consent_lock_key(NEW.org_id, NEW.recipient));
  NEW.recorded_at := clock_timestamp();
  NEW.occurred_at := COALESCE(NEW.occurred_at, NEW.recorded_at);
  NEW.effective_at := COALESCE(NEW.effective_at, NEW.occurred_at);
  IF NEW.kind = 'superseded' THEN
    SELECT * INTO target FROM messaging_consent_events
     WHERE org_id = NEW.org_id AND id = NEW.supersedes_event_id;
    IF NOT FOUND OR target.recipient <> NEW.recipient OR target.kind = 'superseded' THEN
      RAISE EXCEPTION 'a correction must name an earlier event of the same recipient' USING ERRCODE = '23514';
    END IF;
    IF target.actor_type IN ('recipient', 'provider') THEN
      RAISE EXCEPTION 'a recipient''s own consent event can never be superseded' USING ERRCODE = '23514';
    END IF;
    NEW.purpose := target.purpose;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER messaging_consent_events_prepare BEFORE INSERT ON messaging_consent_events
  FOR EACH ROW EXECUTE FUNCTION prepare_messaging_consent_event();

-- History is never rewritten. Deleting the organization deletes its ledger (the cascade runs after
-- the organization row is gone, which is the only time a delete is allowed).
CREATE FUNCTION guard_messaging_consent_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM organizations WHERE id = OLD.org_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'consent events are append-only' USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER messaging_consent_events_history_guard BEFORE UPDATE OR DELETE ON messaging_consent_events
  FOR EACH ROW EXECUTE FUNCTION guard_messaging_consent_history();

-- --------------------------------------------------------------------------------------------
-- sms_recipient_consents: the projection of the ledger's all-purpose events
-- --------------------------------------------------------------------------------------------
--
-- Kept for compatibility (phase 1's send path, and anything reading it); removed in a later phase
-- once nothing does. The latest effective, unsuperseded all-purpose grant, revocation or
-- resubscription decides the row: revoked is `opted_out`, anything else `opted_in`; no such fact,
-- no row. The same rule as `deriveConsentState` in the application.
ALTER TABLE sms_recipient_consents
  ADD COLUMN last_event_id text,
  ALTER COLUMN keyword DROP NOT NULL,
  DROP CONSTRAINT sms_recipient_consents_source_check,
  ADD CONSTRAINT sms_recipient_consents_source_check CHECK (source IN (
    'inbound_keyword', 'carrier_refusal', 'inbound_free_text', 'web_form', 'api', 'dashboard', 'crm_import', 'checkout',
    'account_signup', 'system', 'other'
  )),
  ADD CONSTRAINT sms_recipient_consents_last_event_fk
    FOREIGN KEY (org_id, last_event_id) REFERENCES messaging_consent_events (org_id, id);

CREATE FUNCTION project_messaging_consent(p_org_id text, p_recipient text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  latest messaging_consent_events%ROWTYPE;
BEGIN
  SELECT e.* INTO latest FROM messaging_consent_events e
   WHERE e.org_id = p_org_id AND e.recipient = p_recipient AND e.purpose IS NULL
     AND e.kind IN ('granted', 'imported', 'revoked', 'resubscribed')
     AND e.effective_at <= clock_timestamp()
     AND NOT EXISTS (SELECT 1 FROM messaging_consent_events s
                      WHERE s.org_id = e.org_id AND s.supersedes_event_id = e.id)
   ORDER BY e.effective_at DESC, e.recorded_at DESC, e.id COLLATE "C" DESC
   LIMIT 1;
  IF NOT FOUND THEN
    DELETE FROM sms_recipient_consents WHERE org_id = p_org_id AND recipient = p_recipient;
    RETURN;
  END IF;
  INSERT INTO sms_recipient_consents (org_id, recipient, status, keyword, source, source_message_id, changed_at, last_event_id)
  VALUES (p_org_id, p_recipient,
          CASE latest.kind WHEN 'revoked' THEN 'opted_out' ELSE 'opted_in' END,
          latest.keyword,
          CASE latest.source WHEN 'provider' THEN 'carrier_refusal' ELSE latest.source END,
          latest.source_message_id, latest.effective_at, latest.id)
  ON CONFLICT (org_id, recipient) DO UPDATE SET
    status = EXCLUDED.status,
    keyword = EXCLUDED.keyword,
    source = EXCLUDED.source,
    source_message_id = EXCLUDED.source_message_id,
    changed_at = EXCLUDED.changed_at,
    last_event_id = EXCLUDED.last_event_id
  WHERE sms_recipient_consents.last_event_id IS DISTINCT FROM EXCLUDED.last_event_id;
END;
$$;

CREATE FUNCTION project_messaging_consent_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.purpose IS NULL OR NEW.kind = 'superseded' THEN
    PERFORM project_messaging_consent(NEW.org_id, NEW.recipient);
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER messaging_consent_events_projection AFTER INSERT ON messaging_consent_events
  FOR EACH ROW EXECUTE FUNCTION project_messaging_consent_event();

-- Backfill: every existing projection row becomes the ledger fact it records, with its own time.
-- A STOP/START was the recipient's word; an unsubscribed refusal was their carrier's.
INSERT INTO messaging_consent_events (id, org_id, recipient, kind, source, actor_type, keyword, source_message_id,
                                      occurred_at, effective_at, dedupe_key, metadata)
SELECT 'mcev_' || replace(gen_random_uuid()::text, '-', ''), c.org_id, c.recipient,
       CASE c.status WHEN 'opted_out' THEN 'revoked' ELSE 'resubscribed' END,
       CASE c.source WHEN 'carrier_refusal' THEN 'provider' ELSE 'inbound_keyword' END,
       CASE c.source WHEN 'carrier_refusal' THEN 'provider' ELSE 'recipient' END,
       c.keyword, c.source_message_id, c.changed_at, c.changed_at,
       'backfill:0147', jsonb_build_object('backfilledFrom', 'sms_recipient_consents')
  FROM sms_recipient_consents c
 WHERE c.last_event_id IS NULL;

ALTER TABLE sms_recipient_consents ALTER COLUMN last_event_id SET NOT NULL;

-- Only the ledger writes the projection: a row must name the fact it shows, and a change must be a
-- new fact. A writer that bypasses the ledger fails here instead of drifting from it.
CREATE FUNCTION guard_sms_recipient_consent_projection() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  fact messaging_consent_events%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.last_event_id IS NOT DISTINCT FROM OLD.last_event_id THEN
    RAISE EXCEPTION 'sms_recipient_consents is projected from messaging_consent_events' USING ERRCODE = '23514';
  END IF;
  SELECT * INTO fact FROM messaging_consent_events WHERE org_id = NEW.org_id AND id = NEW.last_event_id;
  IF NOT FOUND OR fact.recipient <> NEW.recipient OR fact.purpose IS NOT NULL
     OR NEW.status <> (CASE fact.kind WHEN 'revoked' THEN 'opted_out' ELSE 'opted_in' END) THEN
    RAISE EXCEPTION 'sms_recipient_consents is projected from messaging_consent_events' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER sms_recipient_consents_projection_guard BEFORE INSERT OR UPDATE ON sms_recipient_consents
  FOR EACH ROW EXECUTE FUNCTION guard_sms_recipient_consent_projection();

COMMENT ON TABLE messaging_consent_events IS
  'Append-only SMS consent and revocation facts per organization and recipient (phase 2A). Provider-independent; never holds message text.';
COMMENT ON TABLE sms_recipient_consents IS
  'Current all-purpose suppression per organization and recipient, projected by trigger from messaging_consent_events. Checked before every send.';

-- --------------------------------------------------------------------------------------------
-- Sender registrations: a generic lifecycle
-- --------------------------------------------------------------------------------------------
--
-- A record of what is known about a registration and where that knowledge came from. Acalys
-- submits nothing yet. `approved` needs a verified source (a provider integration, or an Acalys
-- operator who checked the regulator's record); a customer's own account of approval is never
-- enough, and the database refuses it. Country-specific details belong in typed tables later.
CREATE TABLE messaging_registrations (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  registration_type text NOT NULL CHECK (registration_type IN (
    'us_a2p_brand', 'us_a2p_campaign', 'us_toll_free', 'us_short_code',
    'india_principal_entity', 'india_header', 'india_content_template', 'india_consent_template', 'india_telemarketer_chain'
  )),
  jurisdiction text NOT NULL CHECK (jurisdiction ~ '^[A-Z]{2}$'),
  label text NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 120),
  provider text CHECK (provider IS NULL OR provider ~ '^[a-z][a-z0-9-]{1,31}$'),
  telephony_provider_account_id text,
  external_registration_id text CHECK (
    external_registration_id IS NULL OR external_registration_id ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$'
  ),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN (
    'draft', 'action_required', 'submitted', 'pending', 'approved', 'rejected', 'suspended', 'expired', 'cancelled'
  )),
  status_reason_code text CHECK (status_reason_code IS NULL OR status_reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  source text NOT NULL CHECK (source IN ('provider_api', 'external_portal', 'manual_verified', 'imported', 'system')),
  submitted_at timestamptz,
  approved_at timestamptz,
  rejected_at timestamptz,
  suspended_at timestamptz,
  cancelled_at timestamptz,
  expires_at timestamptz,
  evidence_reference text CHECK (evidence_reference IS NULL OR char_length(evidence_reference) BETWEEN 1 AND 512),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(metadata) = 'object' AND pg_column_size(metadata) <= 8192),
  created_by text NOT NULL CHECK (char_length(created_by) BETWEEN 1 AND 100),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT messaging_registrations_jurisdiction_chk CHECK (
    (registration_type LIKE 'us\_%' AND jurisdiction = 'US') OR (registration_type LIKE 'india\_%' AND jurisdiction = 'IN')
  ),
  CONSTRAINT messaging_registrations_approved_chk CHECK (
    status <> 'approved' OR (source IN ('provider_api', 'manual_verified', 'system') AND approved_at IS NOT NULL)
  ),
  CONSTRAINT messaging_registrations_account_chk CHECK (telephony_provider_account_id IS NULL OR provider IS NOT NULL),
  CONSTRAINT messaging_registrations_provider_account_fk FOREIGN KEY (org_id, telephony_provider_account_id, provider)
    REFERENCES telephony_provider_accounts (org_id, id, provider_key) ON UPDATE RESTRICT ON DELETE NO ACTION
);

CREATE UNIQUE INDEX messaging_registrations_org_id_idx ON messaging_registrations (org_id, id);
-- The endpoint link carries the kind, held to the registration's own by this key.
CREATE UNIQUE INDEX messaging_registrations_org_id_type_idx ON messaging_registrations (org_id, id, registration_type);
CREATE INDEX messaging_registrations_org_type_status_idx ON messaging_registrations (org_id, registration_type, status);
CREATE UNIQUE INDEX messaging_registrations_external_id_idx
  ON messaging_registrations (org_id, registration_type, external_registration_id)
  WHERE external_registration_id IS NOT NULL AND status <> 'cancelled';

-- The lifecycle, held by the database too: no generic write can move expired to approved. The
-- same table as REGISTRATION_TRANSITIONS in the application. Identity is fixed, and an external id
-- once learned is kept.
CREATE FUNCTION enforce_messaging_registration_lifecycle() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  allowed jsonb := '{
    "draft": ["action_required", "submitted", "cancelled"],
    "action_required": ["draft", "submitted", "cancelled"],
    "submitted": ["pending", "approved", "rejected", "action_required", "cancelled"],
    "pending": ["approved", "rejected", "action_required", "cancelled"],
    "approved": ["suspended", "expired", "cancelled"],
    "suspended": ["approved", "expired", "cancelled"],
    "rejected": ["draft", "submitted", "cancelled"],
    "expired": [],
    "cancelled": []
  }'::jsonb;
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.registration_type IS DISTINCT FROM OLD.registration_type OR NEW.jurisdiction IS DISTINCT FROM OLD.jurisdiction
     OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR (OLD.external_registration_id IS NOT NULL AND NEW.external_registration_id IS DISTINCT FROM OLD.external_registration_id) THEN
    RAISE EXCEPTION 'a messaging registration''s identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (allowed -> OLD.status) ? NEW.status THEN
    RAISE EXCEPTION 'a messaging registration cannot move from % to %', OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;

CREATE TRIGGER messaging_registrations_lifecycle BEFORE UPDATE ON messaging_registrations
  FOR EACH ROW EXECUTE FUNCTION enforce_messaging_registration_lifecycle();

-- Which registrations a sender relies on. One organization on both sides, by key: a sender can
-- never be linked to another organization's registration. One of each kind per sender, except
-- India's templates, of which a header has many.
CREATE TABLE messaging_endpoint_registrations (
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  endpoint_id text NOT NULL,
  registration_id text NOT NULL,
  registration_type text NOT NULL,
  created_by text NOT NULL CHECK (char_length(created_by) BETWEEN 1 AND 100),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (endpoint_id, registration_id),
  CONSTRAINT messaging_endpoint_registrations_endpoint_fk FOREIGN KEY (org_id, endpoint_id)
    REFERENCES messaging_endpoints (org_id, id) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT messaging_endpoint_registrations_registration_fk FOREIGN KEY (org_id, registration_id, registration_type)
    REFERENCES messaging_registrations (org_id, id, registration_type) ON UPDATE RESTRICT ON DELETE CASCADE
);

CREATE UNIQUE INDEX messaging_endpoint_registrations_kind_idx ON messaging_endpoint_registrations (endpoint_id, registration_type)
  WHERE registration_type NOT IN ('india_content_template', 'india_consent_template');
CREATE INDEX messaging_endpoint_registrations_registration_idx ON messaging_endpoint_registrations (org_id, registration_id);

-- --------------------------------------------------------------------------------------------
-- Compliance decisions
-- --------------------------------------------------------------------------------------------
--
-- Every outbound decision, allowed or not, with the policy version that made it: why a text went
-- out (or did not) stays explainable after the rules change. References only: never the message
-- text, never a copy of the consent or registration rows. An allowed admission names its message;
-- a refused one names the request by its idempotency-key hash, because no message was recorded.
CREATE UNIQUE INDEX sms_messages_org_id_idx ON sms_messages (org_id, id);

CREATE TABLE messaging_compliance_decisions (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  stage text NOT NULL CHECK (stage IN ('admission', 'dispatch')),
  origin text NOT NULL CHECK (origin IN ('api', 'tool')),
  message_id text,
  request_key_hash text CHECK (request_key_hash IS NULL OR request_key_hash ~ '^[0-9a-f]{64}$'),
  endpoint_id text NOT NULL,
  recipient text NOT NULL CHECK (recipient ~ '^\+[1-9][0-9]{6,14}$'),
  purpose text NOT NULL CHECK (purpose IN (
    'conversational', 'customer_support', 'transactional', 'service', 'security', 'otp', 'marketing', 'promotional', 'unknown'
  )),
  jurisdiction text CHECK (jurisdiction IS NULL OR jurisdiction ~ '^([A-Z]{2}|\*)$'),
  policy_id text NOT NULL CHECK (policy_id ~ '^[a-z0-9][a-z0-9.-]{0,63}$'),
  policy_version text NOT NULL CHECK (char_length(policy_version) BETWEEN 1 AND 64),
  policies_evaluated text[] NOT NULL CHECK (cardinality(policies_evaluated) BETWEEN 1 AND 8),
  allowed boolean NOT NULL,
  decision_code text NOT NULL CHECK (decision_code IN (
    'ALLOW', 'RECIPIENT_SUPPRESSED', 'CONSENT_REQUIRED', 'CONSENT_UNKNOWN', 'REGISTRATION_REQUIRED', 'REGISTRATION_PENDING',
    'REGISTRATION_REJECTED', 'REGISTRATION_SUSPENDED', 'ENDPOINT_NOT_ELIGIBLE', 'DESTINATION_UNSUPPORTED', 'PURPOSE_UNSUPPORTED',
    'POLICY_ACTION_REQUIRED', 'POLICY_UNAVAILABLE'
  )),
  reason_codes text[] NOT NULL DEFAULT '{}' CHECK (cardinality(reason_codes) <= 16),
  consent_event_id text,
  consent_certainty text NOT NULL CHECK (consent_certainty IN ('known', 'unknown')),
  registration_ids text[] NOT NULL DEFAULT '{}' CHECK (cardinality(registration_ids) <= 32),
  evaluated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT messaging_compliance_decisions_allowed_chk CHECK (allowed = (decision_code = 'ALLOW')),
  CONSTRAINT messaging_compliance_decisions_message_chk CHECK (
    (stage = 'dispatch' AND message_id IS NOT NULL)
    OR (stage = 'admission' AND allowed AND message_id IS NOT NULL)
    OR (stage = 'admission' AND NOT allowed AND message_id IS NULL)
  ),
  CONSTRAINT messaging_compliance_decisions_message_fk FOREIGN KEY (org_id, message_id)
    REFERENCES sms_messages (org_id, id) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT messaging_compliance_decisions_endpoint_fk FOREIGN KEY (org_id, endpoint_id)
    REFERENCES messaging_endpoints (org_id, id) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT messaging_compliance_decisions_consent_fk FOREIGN KEY (org_id, consent_event_id)
    REFERENCES messaging_consent_events (org_id, id)
);

CREATE INDEX messaging_compliance_decisions_org_evaluated_idx ON messaging_compliance_decisions (org_id, evaluated_at DESC);
CREATE INDEX messaging_compliance_decisions_message_idx ON messaging_compliance_decisions (message_id)
  WHERE message_id IS NOT NULL;

CREATE FUNCTION guard_messaging_compliance_decision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'compliance decisions are immutable' USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER messaging_compliance_decisions_immutable BEFORE UPDATE ON messaging_compliance_decisions
  FOR EACH ROW EXECUTE FUNCTION guard_messaging_compliance_decision();

COMMENT ON TABLE messaging_registrations IS
  'Sender registrations (US A2P, toll-free, short code; India DLT) as a generic lifecycle with provenance. A record, never a legal certification.';
COMMENT ON TABLE messaging_endpoint_registrations IS
  'Which registrations a messaging endpoint relies on; both sides in one organization by foreign key.';
COMMENT ON TABLE messaging_compliance_decisions IS
  'Every outbound SMS compliance decision with its policy version and reason codes. References only; no message text.';
