-- SMS phase 3B: a second provider (Telnyx) through the same messaging architecture.
--
-- Additive except for two constraints that named one provider's shape: a campaign known to the
-- provider no longer has to live in a messaging service (a Telnyx campaign has no container), and a
-- brand drafted in Acalys has no provider id until it is submitted. Nothing here names Telnyx: the
-- binding, the inbound-route state and the webhook receipts are generic, and what a provider needs
-- of them is its adapter's to say.

-- --------------------------------------------------------------------------------------------
-- Provider bindings: an object Acalys owns in a provider account for messaging
-- --------------------------------------------------------------------------------------------
--
-- Some providers deliver a number's inbound texts to a URL configured on the NUMBER (Twilio's
-- SmsUrl, kept on phone_numbers). Others deliver them to a container the number is assigned to (a
-- Telnyx messaging profile). For those, Acalys owns one such container per provider account,
-- converged like a carrier application: found again by its owned name after a lost create, never
-- duplicated, and `ready` only on a read-back that matches what Acalys requires. Its id is in the
-- webhook path, so a webhook names the binding -- and through it the account whose key must sign it.
CREATE TABLE messaging_provider_bindings (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9-]{1,31}$'),
  telephony_provider_account_id text NOT NULL,
  binding_type text NOT NULL CHECK (binding_type IN ('messaging_profile')),
  remote_id text CHECK (remote_id IS NULL OR char_length(remote_id) BETWEEN 1 AND 128),
  desired_revision text NOT NULL CHECK (char_length(desired_revision) BETWEEN 1 AND 128),
  observed_revision text CHECK (observed_revision IS NULL OR char_length(observed_revision) BETWEEN 1 AND 128),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN (
    'pending', 'provisioning', 'ready', 'degraded', 'failed', 'deprovisioning', 'deleted'
  )),
  failure_code text CHECK (failure_code IS NULL OR failure_code ~ '^[a-z][a-z0-9_:]{0,63}$'),
  last_reconciled_at timestamptz,
  deprovision_requested_at timestamptz,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Ready rests on a remote object Acalys has read back.
  CONSTRAINT messaging_provider_bindings_ready_chk CHECK (status <> 'ready' OR (remote_id IS NOT NULL AND observed_revision IS NOT NULL)),
  CONSTRAINT messaging_provider_bindings_deleted_chk CHECK ((status = 'deleted') = (deleted_at IS NOT NULL)),
  -- NO ACTION, not RESTRICT: checked at the end of the statement, so deleting an organization
  -- (which cascades to both) is not blocked by the order of the cascades.
  CONSTRAINT messaging_provider_bindings_account_fk FOREIGN KEY (org_id, telephony_provider_account_id, provider)
    REFERENCES telephony_provider_accounts (org_id, id, provider_key) ON UPDATE RESTRICT ON DELETE NO ACTION
);
CREATE UNIQUE INDEX messaging_provider_bindings_org_id_idx ON messaging_provider_bindings (org_id, id);
-- One live binding of a kind per account.
CREATE UNIQUE INDEX messaging_provider_bindings_live_idx ON messaging_provider_bindings (telephony_provider_account_id, binding_type)
  WHERE deleted_at IS NULL AND deprovision_requested_at IS NULL;
CREATE INDEX messaging_provider_bindings_reconcile_idx ON messaging_provider_bindings (last_reconciled_at NULLS FIRST)
  WHERE deleted_at IS NULL;

COMMENT ON TABLE messaging_provider_bindings IS
  'An object Acalys owns in a provider account for messaging (a messaging profile): converged by name, ready only on read-back.';

-- --------------------------------------------------------------------------------------------
-- Endpoints: is the sender's inbound route Acalys'
-- --------------------------------------------------------------------------------------------
--
-- For a provider that routes inbound texts through a binding, a sender can send only while it is
-- provably assigned to Acalys' binding: otherwise a STOP sent to it would go somewhere else and
-- never reach the consent ledger. `confirmed` is written only after a read-back. Providers that
-- route by the number's own webhook never read this column; `unverified` is simply "not examined".
ALTER TABLE messaging_endpoints
  ADD COLUMN provider_binding_id text,
  ADD COLUMN inbound_route_status text NOT NULL DEFAULT 'unverified' CHECK (inbound_route_status IN (
    'unverified', 'pending', 'confirmed', 'failed', 'removed'
  )),
  ADD COLUMN inbound_route_resource_id text CHECK (inbound_route_resource_id IS NULL OR char_length(inbound_route_resource_id) BETWEEN 1 AND 128),
  ADD COLUMN inbound_route_failure_code text CHECK (inbound_route_failure_code IS NULL OR inbound_route_failure_code ~ '^[a-z][a-z0-9_:]{0,63}$'),
  ADD COLUMN inbound_route_checked_at timestamptz,
  ADD CONSTRAINT messaging_endpoints_binding_fk FOREIGN KEY (org_id, provider_binding_id)
    REFERENCES messaging_provider_bindings (org_id, id) ON UPDATE RESTRICT ON DELETE SET NULL (provider_binding_id),
  ADD CONSTRAINT messaging_endpoints_inbound_route_chk CHECK (inbound_route_status <> 'confirmed' OR provider_binding_id IS NOT NULL);
CREATE INDEX messaging_endpoints_inbound_route_idx ON messaging_endpoints (inbound_route_checked_at NULLS FIRST)
  WHERE active;

-- The projection from phone_numbers, again (0146), with two corrections now that a number's
-- endpoint can change provider or account:
--   * a changed provider, account or address is a different sender: whatever was confirmed about
--     its inbound route is about the old one, so it starts over (`pending`, no binding);
--   * likewise its pre-enforcement standing (0148): a sender moved onto another provider or account
--     after enforcement began is a new sender there, never grandfathered by the old one's history.
-- A sender turned back on starts over too: its route may have been changed while it was off.
CREATE OR REPLACE FUNCTION project_phone_number_messaging_endpoint() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.number IS NULL OR NEW.number !~ '^\+[1-9][0-9]{6,14}$' THEN
    RETURN NULL;
  END IF;
  IF NEW.sms_enabled AND NEW.deleted_at IS NULL THEN
    INSERT INTO messaging_endpoints (id, org_id, kind, address, provider, telephony_provider_account_id,
                                     phone_number_id, sender_class, active)
    VALUES ('msep_' || replace(gen_random_uuid()::text, '-', ''), NEW.org_id, 'e164', NEW.number, NEW.provider,
            NEW.telephony_provider_account_id, NEW.id,
            CASE WHEN NEW.number ~ '^\+18(00|33|44|55|66|77|88)[0-9]{7}$' THEN 'toll_free' ELSE 'long_code' END,
            true)
    ON CONFLICT (phone_number_id) WHERE phone_number_id IS NOT NULL DO UPDATE SET
      active = true,
      address = EXCLUDED.address,
      provider = EXCLUDED.provider,
      telephony_provider_account_id = EXCLUDED.telephony_provider_account_id,
      sender_class = EXCLUDED.sender_class,
      compliance_grandfathered_at = CASE
        WHEN messaging_endpoints.provider IS DISTINCT FROM EXCLUDED.provider
          OR messaging_endpoints.telephony_provider_account_id IS DISTINCT FROM EXCLUDED.telephony_provider_account_id
          OR messaging_endpoints.address IS DISTINCT FROM EXCLUDED.address
        THEN NULL ELSE messaging_endpoints.compliance_grandfathered_at END,
      provider_binding_id = CASE
        WHEN messaging_endpoints.active
          AND messaging_endpoints.provider IS NOT DISTINCT FROM EXCLUDED.provider
          AND messaging_endpoints.telephony_provider_account_id IS NOT DISTINCT FROM EXCLUDED.telephony_provider_account_id
          AND messaging_endpoints.address IS NOT DISTINCT FROM EXCLUDED.address
        THEN messaging_endpoints.provider_binding_id ELSE NULL END,
      inbound_route_status = CASE
        WHEN messaging_endpoints.active
          AND messaging_endpoints.provider IS NOT DISTINCT FROM EXCLUDED.provider
          AND messaging_endpoints.telephony_provider_account_id IS NOT DISTINCT FROM EXCLUDED.telephony_provider_account_id
          AND messaging_endpoints.address IS NOT DISTINCT FROM EXCLUDED.address
        THEN messaging_endpoints.inbound_route_status ELSE 'pending' END,
      inbound_route_resource_id = CASE
        WHEN messaging_endpoints.active
          AND messaging_endpoints.provider IS NOT DISTINCT FROM EXCLUDED.provider
          AND messaging_endpoints.telephony_provider_account_id IS NOT DISTINCT FROM EXCLUDED.telephony_provider_account_id
          AND messaging_endpoints.address IS NOT DISTINCT FROM EXCLUDED.address
        THEN messaging_endpoints.inbound_route_resource_id ELSE NULL END,
      updated_at = clock_timestamp();
  ELSE
    UPDATE messaging_endpoints SET active = false, updated_at = clock_timestamp()
     WHERE phone_number_id = NEW.id AND active;
  END IF;
  RETURN NULL;
END;
$$;

-- --------------------------------------------------------------------------------------------
-- Webhook receipts: an event a provider signs with its own id is processed once
-- --------------------------------------------------------------------------------------------
--
-- A provider that signs an event id (inside the signed body, under a timestamp window) and
-- redelivers on failure. Every effect is idempotent on its own (an inbound text by its message id,
-- a delivery report only ever moves a message forward); the receipt, written once the effect has
-- committed, makes a replay inside the window or a redelivery after success a no-op before any of
-- that is read again. `scope_id` is what proved the sender (a binding or an endpoint id).
CREATE TABLE messaging_webhook_receipts (
  provider text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9-]{1,31}$'),
  scope_id text NOT NULL CHECK (char_length(scope_id) BETWEEN 1 AND 128),
  event_id text NOT NULL CHECK (char_length(event_id) BETWEEN 1 AND 128),
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (provider, scope_id, event_id)
);
CREATE INDEX messaging_webhook_receipts_received_idx ON messaging_webhook_receipts (received_at);

-- --------------------------------------------------------------------------------------------
-- Brands drafted in Acalys and submitted through the provider's API
-- --------------------------------------------------------------------------------------------
--
-- Where the provider takes a brand by API from the business's own account, the business drafts it
-- here and submits it explicitly. Contact, address and tax identifiers are personal or sensitive
-- for a sole proprietor and are kept encrypted (AAD binds them to the organization and row).
ALTER TABLE us_a2p_brands ALTER COLUMN brand_registration_sid DROP NOT NULL;
ALTER TABLE us_a2p_brands
  ADD COLUMN entity_type text CHECK (entity_type IS NULL OR entity_type IN (
    'PRIVATE_PROFIT', 'PUBLIC_PROFIT', 'NON_PROFIT', 'GOVERNMENT', 'SOLE_PROPRIETOR'
  )),
  ADD COLUMN display_name text CHECK (display_name IS NULL OR char_length(display_name) BETWEEN 1 AND 100),
  ADD COLUMN company_name text CHECK (company_name IS NULL OR char_length(company_name) BETWEEN 1 AND 100),
  ADD COLUMN vertical text CHECK (vertical IS NULL OR vertical ~ '^[A-Z_]{2,50}$'),
  ADD COLUMN website text CHECK (website IS NULL OR (char_length(website) <= 100 AND website ~ '^https://')),
  ADD COLUMN country text CHECK (country IS NULL OR country ~ '^[A-Z]{2}$'),
  ADD COLUMN stock_symbol text CHECK (stock_symbol IS NULL OR stock_symbol ~ '^[A-Z0-9.]{1,10}$'),
  ADD COLUMN stock_exchange text CHECK (stock_exchange IS NULL OR stock_exchange ~ '^[A-Z0-9]{2,10}$'),
  ADD COLUMN alt_business_id_type text CHECK (alt_business_id_type IS NULL OR alt_business_id_type IN ('NONE', 'DUNS', 'GIIN', 'LEI')),
  ADD COLUMN sensitive_ciphertext text,
  ADD COLUMN sensitive_iv text,
  ADD COLUMN sensitive_tag text,
  ADD COLUMN sensitive_key_version integer,
  -- Sole-proprietor identity: the provider texts a one-time PIN to the owner's mobile.
  ADD COLUMN otp_reference_id text CHECK (otp_reference_id IS NULL OR char_length(otp_reference_id) BETWEEN 1 AND 64),
  ADD COLUMN otp_requested_at timestamptz,
  ADD COLUMN otp_status text CHECK (otp_status IS NULL OR otp_status ~ '^[A-Z_]{2,32}$'),
  ADD COLUMN submitted_at timestamptz,
  ADD CONSTRAINT us_a2p_brands_sensitive_chk CHECK (
    (sensitive_ciphertext IS NULL) = (sensitive_iv IS NULL) AND (sensitive_iv IS NULL) = (sensitive_tag IS NULL)
    AND (sensitive_tag IS NULL) = (sensitive_key_version IS NULL)
  ),
  -- Only a brand Acalys drafted may lack the provider's id; a discovered one always has it.
  ADD CONSTRAINT us_a2p_brands_external_chk CHECK (origin = 'acalys' OR brand_registration_sid IS NOT NULL);

-- --------------------------------------------------------------------------------------------
-- Campaigns: a container is one provider's shape, not the rule
-- --------------------------------------------------------------------------------------------
ALTER TABLE us_a2p_campaigns
  ADD COLUMN campaign_container text NOT NULL DEFAULT 'messaging_service' CHECK (campaign_container IN ('messaging_service', 'none'));
ALTER TABLE us_a2p_campaigns DROP CONSTRAINT us_a2p_campaigns_submitted_chk;
-- A campaign known to the provider names where it lives, when the provider has such a place.
ALTER TABLE us_a2p_campaigns ADD CONSTRAINT us_a2p_campaigns_submitted_chk CHECK (
  campaign_sid IS NULL OR campaign_container = 'none' OR messaging_service_sid IS NOT NULL
);
ALTER TABLE us_a2p_campaigns ADD CONSTRAINT us_a2p_campaigns_container_chk CHECK (
  campaign_container = 'messaging_service' OR messaging_service_sid IS NULL
);

-- --------------------------------------------------------------------------------------------
-- Toll-free verifications: what a provider without a business profile asks for directly
-- --------------------------------------------------------------------------------------------
--
-- The opt-in workflow as a description (some providers take that, not a type). Contact names, the
-- contact's e-mail and phone, and the business address go in the encrypted envelope beside the
-- registration number, never in plain columns.
ALTER TABLE us_toll_free_verifications
  ADD COLUMN opt_in_workflow text CHECK (opt_in_workflow IS NULL OR char_length(opt_in_workflow) <= 500);

-- --------------------------------------------------------------------------------------------
-- The operation journal learns the brand operations
-- --------------------------------------------------------------------------------------------
ALTER TABLE messaging_registration_operations DROP CONSTRAINT messaging_registration_operations_operation_check;
ALTER TABLE messaging_registration_operations ADD CONSTRAINT messaging_registration_operations_operation_check CHECK (operation IN (
  'create_messaging_service', 'create_campaign', 'attach_sender', 'detach_sender',
  'create_toll_free_verification', 'update_toll_free_verification',
  'create_brand', 'request_brand_otp', 'verify_brand_otp'
));
