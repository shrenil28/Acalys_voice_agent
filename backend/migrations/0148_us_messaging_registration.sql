-- SMS phase 3A: United States messaging registration -- typed records behind the generic
-- lifecycle, sender assignment, the external-operation journal, and the endpoints that existed
-- before US enforcement.
--
-- Additive. The generic `messaging_registrations` row stays the lifecycle every policy reads; each
-- US kind gets a typed row beside it (one to one, same organization, same kind, by foreign key) for
-- what that kind is. Nothing country-specific goes into generic metadata.

-- --------------------------------------------------------------------------------------------
-- The business profile becomes a registration kind of its own
-- --------------------------------------------------------------------------------------------
ALTER TABLE messaging_registrations DROP CONSTRAINT messaging_registrations_registration_type_check;
ALTER TABLE messaging_registrations ADD CONSTRAINT messaging_registrations_registration_type_check CHECK (registration_type IN (
  'us_business_profile', 'us_a2p_brand', 'us_a2p_campaign', 'us_toll_free', 'us_short_code',
  'india_principal_entity', 'india_header', 'india_content_template', 'india_consent_template', 'india_telemarketer_chain'
));

-- Reconciliation reads these: pending records first, never more often than due.
ALTER TABLE messaging_registrations
  ADD COLUMN provider_status text CHECK (provider_status IS NULL OR char_length(provider_status) BETWEEN 1 AND 64),
  ADD COLUMN provider_error_codes text[] NOT NULL DEFAULT '{}' CHECK (cardinality(provider_error_codes) <= 16),
  ADD COLUMN last_reconciled_at timestamptz,
  ADD COLUMN next_reconcile_at timestamptz;
CREATE INDEX messaging_registrations_reconcile_idx ON messaging_registrations (next_reconcile_at)
  WHERE next_reconcile_at IS NOT NULL;

-- A typed row is tied to its generic row by organization, id and kind.
-- (messaging_registrations_org_id_type_idx from 0147 is the key.)

-- --------------------------------------------------------------------------------------------
-- Business profiles (Trust Hub customer profiles), discovered from the provider
-- --------------------------------------------------------------------------------------------
--
-- Acalys stores the profile's identity and status only: the business's identity documents live in
-- the provider's record, entered by the business in the provider's console. Nothing sensitive here.
CREATE TABLE us_messaging_business_profiles (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  registration_id text NOT NULL UNIQUE,
  registration_type text NOT NULL DEFAULT 'us_business_profile' CHECK (registration_type = 'us_business_profile'),
  provider text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9-]{1,31}$'),
  telephony_provider_account_id text NOT NULL,
  provider_account_ref text NOT NULL CHECK (char_length(provider_account_ref) BETWEEN 1 AND 64),
  customer_profile_sid text NOT NULL CHECK (char_length(customer_profile_sid) BETWEEN 1 AND 64),
  friendly_name text CHECK (friendly_name IS NULL OR char_length(friendly_name) <= 200),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT us_messaging_business_profiles_registration_fk FOREIGN KEY (org_id, registration_id, registration_type)
    REFERENCES messaging_registrations (org_id, id, registration_type) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT us_messaging_business_profiles_account_fk FOREIGN KEY (org_id, telephony_provider_account_id, provider)
    REFERENCES telephony_provider_accounts (org_id, id, provider_key) ON UPDATE RESTRICT ON DELETE NO ACTION
);
CREATE UNIQUE INDEX us_messaging_business_profiles_org_id_idx ON us_messaging_business_profiles (org_id, id);
CREATE UNIQUE INDEX us_messaging_business_profiles_external_idx
  ON us_messaging_business_profiles (org_id, telephony_provider_account_id, customer_profile_sid);

-- --------------------------------------------------------------------------------------------
-- A2P 10DLC brands
-- --------------------------------------------------------------------------------------------
CREATE TABLE us_a2p_brands (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  registration_id text NOT NULL UNIQUE,
  registration_type text NOT NULL DEFAULT 'us_a2p_brand' CHECK (registration_type = 'us_a2p_brand'),
  provider text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9-]{1,31}$'),
  telephony_provider_account_id text NOT NULL,
  provider_account_ref text NOT NULL CHECK (char_length(provider_account_ref) BETWEEN 1 AND 64),
  business_profile_id text,
  brand_registration_sid text NOT NULL CHECK (char_length(brand_registration_sid) BETWEEN 1 AND 64),
  customer_profile_sid text CHECK (customer_profile_sid IS NULL OR char_length(customer_profile_sid) <= 64),
  trust_product_sid text CHECK (trust_product_sid IS NULL OR char_length(trust_product_sid) <= 64),
  brand_type text CHECK (brand_type IS NULL OR char_length(brand_type) <= 32),
  identity_status text CHECK (identity_status IS NULL OR char_length(identity_status) <= 32),
  tcr_brand_id text CHECK (tcr_brand_id IS NULL OR char_length(tcr_brand_id) <= 64),
  brand_score integer,
  origin text NOT NULL CHECK (origin IN ('discovered', 'acalys')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT us_a2p_brands_registration_fk FOREIGN KEY (org_id, registration_id, registration_type)
    REFERENCES messaging_registrations (org_id, id, registration_type) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT us_a2p_brands_account_fk FOREIGN KEY (org_id, telephony_provider_account_id, provider)
    REFERENCES telephony_provider_accounts (org_id, id, provider_key) ON UPDATE RESTRICT ON DELETE NO ACTION,
  CONSTRAINT us_a2p_brands_profile_fk FOREIGN KEY (org_id, business_profile_id)
    REFERENCES us_messaging_business_profiles (org_id, id) ON UPDATE RESTRICT ON DELETE SET NULL (business_profile_id)
);
CREATE UNIQUE INDEX us_a2p_brands_org_id_idx ON us_a2p_brands (org_id, id);
-- The account is part of the key, so the brand an organization uses is the one on its own account.
CREATE UNIQUE INDEX us_a2p_brands_org_account_id_idx ON us_a2p_brands (org_id, telephony_provider_account_id, id);
CREATE UNIQUE INDEX us_a2p_brands_external_idx ON us_a2p_brands (org_id, telephony_provider_account_id, brand_registration_sid);

-- --------------------------------------------------------------------------------------------
-- A2P 10DLC campaigns: one use case, on one brand, through one messaging service
-- --------------------------------------------------------------------------------------------
--
-- A campaign's brand is on the SAME provider account (composite key), so a campaign can never ride
-- on another account's brand. Sample messages are registration artifacts, not conversation history
-- and never consent; the platform does not write them.
CREATE TABLE us_a2p_campaigns (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  registration_id text NOT NULL UNIQUE,
  registration_type text NOT NULL DEFAULT 'us_a2p_campaign' CHECK (registration_type = 'us_a2p_campaign'),
  provider text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9-]{1,31}$'),
  telephony_provider_account_id text NOT NULL,
  provider_account_ref text CHECK (provider_account_ref IS NULL OR char_length(provider_account_ref) BETWEEN 1 AND 64),
  brand_id text NOT NULL,
  messaging_service_sid text CHECK (messaging_service_sid IS NULL OR char_length(messaging_service_sid) BETWEEN 1 AND 64),
  service_uses_sender_webhook boolean,
  campaign_sid text CHECK (campaign_sid IS NULL OR char_length(campaign_sid) BETWEEN 1 AND 64),
  tcr_campaign_id text CHECK (tcr_campaign_id IS NULL OR char_length(tcr_campaign_id) <= 64),
  use_case text NOT NULL CHECK (use_case ~ '^[A-Z0-9_]{2,64}$'),
  description text CHECK (description IS NULL OR char_length(description) <= 4096),
  message_flow text CHECK (message_flow IS NULL OR char_length(message_flow) <= 2048),
  message_samples text[] NOT NULL DEFAULT '{}' CHECK (cardinality(message_samples) <= 5),
  opt_in_message text CHECK (opt_in_message IS NULL OR char_length(opt_in_message) <= 320),
  opt_out_message text CHECK (opt_out_message IS NULL OR char_length(opt_out_message) <= 320),
  help_message text CHECK (help_message IS NULL OR char_length(help_message) <= 320),
  opt_in_keywords text[] NOT NULL DEFAULT '{}' CHECK (cardinality(opt_in_keywords) <= 20),
  opt_out_keywords text[] NOT NULL DEFAULT '{}' CHECK (cardinality(opt_out_keywords) <= 20),
  help_keywords text[] NOT NULL DEFAULT '{}' CHECK (cardinality(help_keywords) <= 20),
  has_embedded_links boolean,
  has_embedded_phone boolean,
  subscriber_opt_in boolean,
  age_gated boolean NOT NULL DEFAULT false,
  direct_lending boolean NOT NULL DEFAULT false,
  privacy_policy_url text CHECK (privacy_policy_url IS NULL OR (char_length(privacy_policy_url) <= 2048 AND privacy_policy_url ~ '^https://')),
  terms_and_conditions_url text CHECK (terms_and_conditions_url IS NULL OR (char_length(terms_and_conditions_url) <= 2048 AND terms_and_conditions_url ~ '^https://')),
  origin text NOT NULL CHECK (origin IN ('discovered', 'acalys')),
  submitted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT us_a2p_campaigns_registration_fk FOREIGN KEY (org_id, registration_id, registration_type)
    REFERENCES messaging_registrations (org_id, id, registration_type) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT us_a2p_campaigns_account_fk FOREIGN KEY (org_id, telephony_provider_account_id, provider)
    REFERENCES telephony_provider_accounts (org_id, id, provider_key) ON UPDATE RESTRICT ON DELETE NO ACTION,
  CONSTRAINT us_a2p_campaigns_brand_fk FOREIGN KEY (org_id, telephony_provider_account_id, brand_id)
    REFERENCES us_a2p_brands (org_id, telephony_provider_account_id, id) ON UPDATE RESTRICT ON DELETE NO ACTION,
  -- A campaign known to the provider names where it lives.
  CONSTRAINT us_a2p_campaigns_submitted_chk CHECK (campaign_sid IS NULL OR messaging_service_sid IS NOT NULL)
);
CREATE UNIQUE INDEX us_a2p_campaigns_org_id_idx ON us_a2p_campaigns (org_id, id);
CREATE UNIQUE INDEX us_a2p_campaigns_external_idx ON us_a2p_campaigns (org_id, telephony_provider_account_id, campaign_sid)
  WHERE campaign_sid IS NOT NULL;
-- One campaign per messaging service: the provider registers a service for one use case.
CREATE UNIQUE INDEX us_a2p_campaigns_service_idx ON us_a2p_campaigns (org_id, telephony_provider_account_id, messaging_service_sid)
  WHERE messaging_service_sid IS NOT NULL;

-- --------------------------------------------------------------------------------------------
-- Toll-free verifications: one per toll-free sender
-- --------------------------------------------------------------------------------------------
--
-- The business registration number and the notification e-mail are kept encrypted (AAD binds them
-- to the organization and row); everything else is what the business submits for review. Contact
-- names and addresses are not collected: the provider takes them from the business profile.
CREATE TABLE us_toll_free_verifications (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  registration_id text NOT NULL UNIQUE,
  registration_type text NOT NULL DEFAULT 'us_toll_free' CHECK (registration_type = 'us_toll_free'),
  provider text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9-]{1,31}$'),
  telephony_provider_account_id text NOT NULL,
  provider_account_ref text CHECK (provider_account_ref IS NULL OR char_length(provider_account_ref) BETWEEN 1 AND 64),
  endpoint_id text NOT NULL,
  tollfree_number text NOT NULL CHECK (tollfree_number ~ '^\+18(00|33|44|55|66|77|88)[0-9]{7}$'),
  sender_resource_id text CHECK (sender_resource_id IS NULL OR char_length(sender_resource_id) <= 64),
  verification_sid text CHECK (verification_sid IS NULL OR char_length(verification_sid) BETWEEN 1 AND 64),
  customer_profile_sid text CHECK (customer_profile_sid IS NULL OR char_length(customer_profile_sid) <= 64),
  business_name text CHECK (business_name IS NULL OR char_length(business_name) <= 200),
  business_website text CHECK (business_website IS NULL OR (char_length(business_website) <= 2048 AND business_website ~ '^https?://')),
  business_type text CHECK (business_type IS NULL OR business_type IN ('PRIVATE_PROFIT', 'PUBLIC_PROFIT', 'SOLE_PROPRIETOR', 'NON_PROFIT', 'GOVERNMENT')),
  business_registration_authority text CHECK (business_registration_authority IS NULL OR char_length(business_registration_authority) <= 32),
  business_registration_country text CHECK (business_registration_country IS NULL OR business_registration_country ~ '^[A-Z]{2}$'),
  doing_business_as text CHECK (doing_business_as IS NULL OR char_length(doing_business_as) <= 200),
  use_case_categories text[] NOT NULL DEFAULT '{}' CHECK (cardinality(use_case_categories) <= 14),
  use_case_summary text CHECK (use_case_summary IS NULL OR char_length(use_case_summary) <= 2048),
  production_message_sample text CHECK (production_message_sample IS NULL OR char_length(production_message_sample) <= 1024),
  opt_in_type text CHECK (opt_in_type IS NULL OR opt_in_type IN ('VERBAL', 'WEB_FORM', 'PAPER_FORM', 'VIA_TEXT', 'MOBILE_QR_CODE', 'IMPORT', 'IMPORT_PLEASE_REPLACE')),
  opt_in_image_urls text[] NOT NULL DEFAULT '{}' CHECK (cardinality(opt_in_image_urls) <= 10),
  message_volume text CHECK (message_volume IS NULL OR message_volume ~ '^[0-9][0-9,]{0,15}\+?$'),
  opt_in_confirmation_message text CHECK (opt_in_confirmation_message IS NULL OR char_length(opt_in_confirmation_message) <= 1024),
  help_message_sample text CHECK (help_message_sample IS NULL OR char_length(help_message_sample) <= 1024),
  opt_in_keywords text[] NOT NULL DEFAULT '{}' CHECK (cardinality(opt_in_keywords) <= 20),
  age_gated_content boolean NOT NULL DEFAULT false,
  additional_information text CHECK (additional_information IS NULL OR char_length(additional_information) <= 2048),
  privacy_policy_url text CHECK (privacy_policy_url IS NULL OR (char_length(privacy_policy_url) <= 2048 AND privacy_policy_url ~ '^https://')),
  terms_and_conditions_url text CHECK (terms_and_conditions_url IS NULL OR (char_length(terms_and_conditions_url) <= 2048 AND terms_and_conditions_url ~ '^https://')),
  sensitive_ciphertext text,
  sensitive_iv text,
  sensitive_tag text,
  sensitive_key_version integer,
  edit_allowed boolean,
  edit_expiration timestamptz,
  origin text NOT NULL CHECK (origin IN ('discovered', 'acalys')),
  submitted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT us_toll_free_verifications_registration_fk FOREIGN KEY (org_id, registration_id, registration_type)
    REFERENCES messaging_registrations (org_id, id, registration_type) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT us_toll_free_verifications_account_fk FOREIGN KEY (org_id, telephony_provider_account_id, provider)
    REFERENCES telephony_provider_accounts (org_id, id, provider_key) ON UPDATE RESTRICT ON DELETE NO ACTION,
  CONSTRAINT us_toll_free_verifications_endpoint_fk FOREIGN KEY (org_id, endpoint_id)
    REFERENCES messaging_endpoints (org_id, id) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT us_toll_free_verifications_sensitive_chk CHECK (
    (sensitive_ciphertext IS NULL) = (sensitive_iv IS NULL) AND (sensitive_iv IS NULL) = (sensitive_tag IS NULL)
    AND (sensitive_tag IS NULL) = (sensitive_key_version IS NULL)
  )
);
CREATE UNIQUE INDEX us_toll_free_verifications_org_id_idx ON us_toll_free_verifications (org_id, id);
CREATE UNIQUE INDEX us_toll_free_verifications_external_idx
  ON us_toll_free_verifications (org_id, telephony_provider_account_id, verification_sid) WHERE verification_sid IS NOT NULL;

-- --------------------------------------------------------------------------------------------
-- Sender assignment: is the sender actually where its registration says it is
-- --------------------------------------------------------------------------------------------
--
-- A 10DLC sender is registered only while it sits in its campaign's messaging service. The link
-- records that, as observed on the provider: `confirmed` after Acalys attached it and read it back,
-- or found it there; `removed` when reconciliation no longer finds it. Kinds that need no
-- assignment (a toll-free verification is for one number by construction) are `not_required`.
ALTER TABLE messaging_endpoint_registrations
  ADD COLUMN assignment_status text NOT NULL DEFAULT 'not_required' CHECK (assignment_status IN (
    'not_required', 'unverified', 'pending', 'confirmed', 'failed', 'removed'
  )),
  ADD COLUMN assignment_resource_id text CHECK (assignment_resource_id IS NULL OR char_length(assignment_resource_id) <= 64),
  ADD COLUMN assignment_failure_code text CHECK (assignment_failure_code IS NULL OR assignment_failure_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  ADD COLUMN assignment_checked_at timestamptz;
UPDATE messaging_endpoint_registrations SET assignment_status = 'unverified' WHERE registration_type = 'us_a2p_campaign';
ALTER TABLE messaging_endpoint_registrations ADD CONSTRAINT messaging_endpoint_registrations_assignment_chk CHECK (
  (registration_type = 'us_a2p_campaign') = (assignment_status <> 'not_required')
);

-- --------------------------------------------------------------------------------------------
-- The external-operation journal
-- --------------------------------------------------------------------------------------------
--
-- Every provider mutation (none of which takes an idempotency key) is committed here as `started`
-- before it is attempted. A lost answer is `outcome_unknown` and blocks another attempt until
-- reconciliation finds the resource (`succeeded`) or proves it absent (`verified_absent`). One
-- operation of a kind in flight per registration; a caller's Idempotency-Key replays.
CREATE TABLE messaging_registration_operations (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  registration_id text NOT NULL,
  endpoint_id text,
  provider text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9-]{1,31}$'),
  telephony_provider_account_id text NOT NULL,
  operation text NOT NULL CHECK (operation IN (
    'create_messaging_service', 'create_campaign', 'attach_sender', 'detach_sender',
    'create_toll_free_verification', 'update_toll_free_verification'
  )),
  idempotency_key_hash text CHECK (idempotency_key_hash IS NULL OR idempotency_key_hash ~ '^[0-9a-f]{64}$'),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  state text NOT NULL CHECK (state IN ('started', 'succeeded', 'refused', 'outcome_unknown', 'verified_absent')),
  provider_resource_id text CHECK (provider_resource_id IS NULL OR char_length(provider_resource_id) <= 64),
  failure_code text CHECK (failure_code IS NULL OR failure_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  attempt_count integer NOT NULL DEFAULT 1 CHECK (attempt_count BETWEEN 1 AND 100),
  actor_id text CHECK (actor_id IS NULL OR char_length(actor_id) <= 100),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at timestamptz,
  CONSTRAINT messaging_registration_operations_registration_fk FOREIGN KEY (org_id, registration_id)
    REFERENCES messaging_registrations (org_id, id) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT messaging_registration_operations_completion_chk CHECK ((state IN ('started', 'outcome_unknown')) = (completed_at IS NULL))
);
CREATE UNIQUE INDEX messaging_registration_operations_idempotency_idx ON messaging_registration_operations (org_id, idempotency_key_hash)
  WHERE idempotency_key_hash IS NOT NULL;
CREATE UNIQUE INDEX messaging_registration_operations_in_flight_idx
  ON messaging_registration_operations (registration_id, operation, coalesce(endpoint_id, ''))
  WHERE state IN ('started', 'outcome_unknown');
CREATE INDEX messaging_registration_operations_unknown_idx ON messaging_registration_operations (started_at)
  WHERE state IN ('started', 'outcome_unknown');

-- --------------------------------------------------------------------------------------------
-- Endpoints that existed before US enforcement
-- --------------------------------------------------------------------------------------------
--
-- US registration is enforced for every sender created from now on. A sender that already existed
-- is marked here and may keep sending, with every decision recording what it lacks, until the
-- operator's grace date (SMS_US_REGISTRATION_GRACE_UNTIL) -- after which it is enforced too.
ALTER TABLE messaging_endpoints ADD COLUMN compliance_grandfathered_at timestamptz;
UPDATE messaging_endpoints SET compliance_grandfathered_at = clock_timestamp();

COMMENT ON TABLE us_messaging_business_profiles IS
  'US messaging business profiles (provider customer profiles) discovered for an organization; identity and status only.';
COMMENT ON TABLE us_a2p_brands IS 'US A2P 10DLC brands, typed, beside their generic messaging_registrations row.';
COMMENT ON TABLE us_a2p_campaigns IS 'US A2P 10DLC campaigns: one use case on one brand through one messaging service, same provider account.';
COMMENT ON TABLE us_toll_free_verifications IS 'US toll-free verifications, one per toll-free sender; registration number and notification e-mail encrypted.';
COMMENT ON TABLE messaging_registration_operations IS
  'Journal of provider registration mutations: committed before attempted; a lost answer is reconciled, never repeated.';
