-- T2 outbound SIP control plane: durable outbound-trunk bindings.
--
-- One binding joins one tenant carrier account to one LiveKit project. It owns three remote
-- objects in two accounts Acalys does not control -- a carrier SIP trunk and credential list in
-- the customer's carrier account, and an outbound trunk in the LiveKit project -- plus the SIP
-- credential those two use to authenticate each other, which Acalys generates and never shows
-- anyone. This row records what Acalys INTENDS and what it has OBSERVED, exactly like the
-- inbound `livekit_sip_bindings`, so readiness is answered from PostgreSQL alone.
--
-- Unlike an inbound trunk, an outbound trunk is chosen explicitly per dial, so LiveKit places
-- no one-per-project limit on it: the binding is scoped to (carrier account, project).

CREATE TABLE telephony_outbound_trunk_bindings (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider_key text NOT NULL,
  telephony_provider_account_id text NOT NULL,

  -- The LiveKit project this binding provisions into, in the shape a runtime session freezes.
  project_source text NOT NULL,
  project_credential_id text,
  project_server_url text NOT NULL,

  -- Derived from the id; stored because it is globally unique at the carrier and must never be
  -- reused by another binding, which the unique index below makes structural.
  carrier_domain_name text NOT NULL,

  -- The SIP credential of the CURRENT generation. Superseded generations are not retained:
  -- until LiveKit moves onto the new one, LiveKit itself still holds the old password.
  sip_password_ciphertext text,
  sip_password_iv text,
  sip_password_tag text,
  sip_password_key_version integer,
  secret_generation integer NOT NULL DEFAULT 1,
  -- Write evidence per provider: the generation each side was last observed to accept.
  carrier_secret_generation integer,
  livekit_secret_generation integer,

  desired_revision text NOT NULL,
  observed_revision text,
  status text NOT NULL DEFAULT 'pending',
  failure_code text,

  carrier_trunk_sid text,
  carrier_credential_list_sid text,
  livekit_trunk_id text,

  last_reconciled_at timestamptz,
  deprovision_requested_at timestamptz,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT telephony_outbound_trunk_bindings_account_fk
    FOREIGN KEY (org_id, telephony_provider_account_id, provider_key)
    REFERENCES telephony_provider_accounts (org_id, id, provider_key)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT telephony_outbound_trunk_bindings_project_source_chk
    CHECK (project_source IN ('platform', 'organization')),
  CONSTRAINT telephony_outbound_trunk_bindings_project_identity_chk CHECK (
    (project_source = 'organization' AND project_credential_id IS NOT NULL)
    OR (project_source = 'platform' AND project_credential_id IS NULL)
  ),
  CONSTRAINT telephony_outbound_trunk_bindings_status_chk CHECK (
    status IN ('pending', 'provisioning', 'ready', 'degraded', 'failed', 'deprovisioning', 'deleted')
  ),
  CONSTRAINT telephony_outbound_trunk_bindings_domain_chk
    CHECK (carrier_domain_name ~ '^acalys-[0-9a-f]{24}\.pstn\.twilio\.com$'),
  CONSTRAINT telephony_outbound_trunk_bindings_generation_chk CHECK (
    secret_generation >= 1
    AND (carrier_secret_generation IS NULL OR carrier_secret_generation BETWEEN 1 AND secret_generation)
    AND (livekit_secret_generation IS NULL OR livekit_secret_generation BETWEEN 1 AND secret_generation)
  ),
  CONSTRAINT telephony_outbound_trunk_bindings_failure_code_chk CHECK (
    failure_code IS NULL OR failure_code ~ '^[a-z][a-z0-9_:]{0,127}$'
  ),
  -- Ready is a claim about the remote side, so it requires the evidence for it: the observed
  -- revision is the desired one and both providers were seen to accept the current credential.
  CONSTRAINT telephony_outbound_trunk_bindings_ready_evidence_chk CHECK (
    status <> 'ready' OR (
      observed_revision IS NOT NULL
      AND observed_revision = desired_revision
      -- IS NOT DISTINCT FROM, not `=`: a NULL comparison would satisfy a CHECK and let `ready`
      -- stand on evidence nobody recorded.
      AND carrier_secret_generation IS NOT DISTINCT FROM secret_generation
      AND livekit_secret_generation IS NOT DISTINCT FROM secret_generation
      AND carrier_trunk_sid IS NOT NULL
      AND carrier_credential_list_sid IS NOT NULL
      AND livekit_trunk_id IS NOT NULL
      AND failure_code IS NULL
      AND deprovision_requested_at IS NULL
    )
  ),
  -- A live binding always holds one complete credential; a deleted one holds none.
  CONSTRAINT telephony_outbound_trunk_bindings_secret_lifecycle_chk CHECK (
    (
      deleted_at IS NULL
      AND sip_password_ciphertext IS NOT NULL AND sip_password_iv IS NOT NULL
      AND sip_password_tag IS NOT NULL
      AND sip_password_key_version IS NOT NULL AND sip_password_key_version > 0
    )
    OR (
      deleted_at IS NOT NULL
      AND sip_password_ciphertext IS NULL AND sip_password_iv IS NULL
      AND sip_password_tag IS NULL AND sip_password_key_version IS NULL
    )
  ),
  CONSTRAINT telephony_outbound_trunk_bindings_deleted_chk CHECK (
    (status = 'deleted') = (deleted_at IS NOT NULL)
    AND (deleted_at IS NULL OR deprovision_requested_at IS NOT NULL)
    AND (status <> 'deprovisioning' OR deprovision_requested_at IS NOT NULL)
  )
);

CREATE UNIQUE INDEX telephony_outbound_trunk_bindings_domain_uidx
  ON telephony_outbound_trunk_bindings (carrier_domain_name);

-- One live binding per carrier account and LiveKit project account.
CREATE UNIQUE INDEX telephony_outbound_trunk_bindings_live_uidx
  ON telephony_outbound_trunk_bindings (
    telephony_provider_account_id, project_source, COALESCE(project_credential_id, ''), project_server_url
  )
  WHERE deleted_at IS NULL;

CREATE INDEX telephony_outbound_trunk_bindings_org_idx
  ON telephony_outbound_trunk_bindings (org_id, created_at DESC);
CREATE INDEX telephony_outbound_trunk_bindings_reconcile_idx
  ON telephony_outbound_trunk_bindings (status, last_reconciled_at NULLS FIRST)
  WHERE deleted_at IS NULL;

CREATE OR REPLACE FUNCTION guard_telephony_outbound_trunk_binding() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.provider_key IS DISTINCT FROM OLD.provider_key
     OR NEW.telephony_provider_account_id IS DISTINCT FROM OLD.telephony_provider_account_id
     OR NEW.project_source IS DISTINCT FROM OLD.project_source
     OR NEW.project_credential_id IS DISTINCT FROM OLD.project_credential_id
     OR NEW.project_server_url IS DISTINCT FROM OLD.project_server_url
     OR NEW.carrier_domain_name IS DISTINCT FROM OLD.carrier_domain_name
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'outbound trunk binding identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'deleted outbound trunk binding is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.deprovision_requested_at IS NOT NULL
     AND NEW.deprovision_requested_at IS DISTINCT FROM OLD.deprovision_requested_at THEN
    RAISE EXCEPTION 'outbound trunk deprovision intent is irreversible' USING ERRCODE = '23514';
  END IF;
  -- Generations only move forward, one rotation at a time, and a new generation always comes
  -- with a new sealed password.
  IF NEW.secret_generation < OLD.secret_generation
     OR NEW.secret_generation > OLD.secret_generation + 1 THEN
    RAISE EXCEPTION 'outbound trunk secret generation must advance by exactly one' USING ERRCODE = '23514';
  END IF;
  IF NEW.secret_generation = OLD.secret_generation + 1
     AND NEW.sip_password_ciphertext IS NOT DISTINCT FROM OLD.sip_password_ciphertext THEN
    RAISE EXCEPTION 'outbound trunk rotation must replace the password' USING ERRCODE = '23514';
  END IF;
  IF (NEW.carrier_secret_generation IS NOT NULL AND OLD.carrier_secret_generation IS NOT NULL
        AND NEW.carrier_secret_generation < OLD.carrier_secret_generation)
     OR (NEW.livekit_secret_generation IS NOT NULL AND OLD.livekit_secret_generation IS NOT NULL
        AND NEW.livekit_secret_generation < OLD.livekit_secret_generation) THEN
    RAISE EXCEPTION 'outbound trunk applied generation evidence cannot regress' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER telephony_outbound_trunk_bindings_guard_trigger
BEFORE UPDATE ON telephony_outbound_trunk_bindings
FOR EACH ROW EXECUTE FUNCTION guard_telephony_outbound_trunk_binding();

-- The carrier account is the only authority able to remove the carrier half of a binding, so
-- it cannot be deleted (and its credentials erased) while a binding has not finished teardown.
CREATE OR REPLACE FUNCTION guard_telephony_provider_account_outbound_bindings() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM telephony_outbound_trunk_bindings
     WHERE telephony_provider_account_id = OLD.id AND deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'telephony provider account still owns an outbound trunk binding' USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER telephony_provider_accounts_outbound_binding_trigger
BEFORE UPDATE ON telephony_provider_accounts
FOR EACH ROW EXECUTE FUNCTION guard_telephony_provider_account_outbound_bindings();

COMMENT ON TABLE telephony_outbound_trunk_bindings IS
  'Carrier account x LiveKit project outbound SIP path: desired and observed state of the carrier trunk, credential list and LiveKit outbound trunk. The SIP password is generated by Acalys, encrypted, and never presented.';
