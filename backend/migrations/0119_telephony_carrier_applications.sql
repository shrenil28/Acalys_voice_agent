-- T6 Telnyx: carrier call-control applications.
--
-- Telnyx delivers a number's calls to the application the number is assigned to, and the
-- application names the one URL all its events go to. Acalys owns one such application per
-- carrier account: it creates it in the customer's account, keeps its settings converged, and
-- removes it on teardown. This row records what Acalys INTENDS and what it has OBSERVED, like
-- the trunk bindings, so "is this account ready to receive calls" is answered from PostgreSQL.
--
-- The row id is the ownership claim twice over: the remote application is named after it
-- (found again by name when a create's response was lost), and the events URL names it (so an
-- event resolves to exactly one account before its signature is checked).

CREATE TABLE telephony_carrier_applications (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider_key text NOT NULL,
  telephony_provider_account_id text NOT NULL,

  desired_revision text NOT NULL,
  observed_revision text,
  status text NOT NULL DEFAULT 'pending',
  failure_code text,
  -- The carrier's id for the application, once created or adopted.
  remote_application_id text,

  last_reconciled_at timestamptz,
  deprovision_requested_at timestamptz,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT telephony_carrier_applications_account_fk
    FOREIGN KEY (org_id, telephony_provider_account_id, provider_key)
    REFERENCES telephony_provider_accounts (org_id, id, provider_key)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT telephony_carrier_applications_provider_chk CHECK (provider_key IN ('telnyx')),
  CONSTRAINT telephony_carrier_applications_status_chk CHECK (
    status IN ('pending', 'provisioning', 'ready', 'degraded', 'failed', 'deprovisioning', 'deleted')
  ),
  CONSTRAINT telephony_carrier_applications_failure_code_chk CHECK (
    failure_code IS NULL OR failure_code ~ '^[a-z][a-z0-9_:]{0,127}$'
  ),
  CONSTRAINT telephony_carrier_applications_remote_id_chk CHECK (
    remote_application_id IS NULL OR remote_application_id ~ '^[A-Za-z0-9_-]{1,128}$'
  ),
  -- Ready is a claim about the carrier, so it stands only on the evidence for it.
  CONSTRAINT telephony_carrier_applications_ready_evidence_chk CHECK (
    status <> 'ready' OR (
      observed_revision IS NOT NULL
      AND observed_revision = desired_revision
      AND remote_application_id IS NOT NULL
      AND failure_code IS NULL
      AND deprovision_requested_at IS NULL
    )
  ),
  CONSTRAINT telephony_carrier_applications_deleted_chk CHECK (
    (status = 'deleted') = (deleted_at IS NOT NULL)
    AND (deleted_at IS NULL OR deprovision_requested_at IS NOT NULL)
    AND (status <> 'deprovisioning' OR deprovision_requested_at IS NOT NULL)
  )
);

-- One live application per carrier account.
CREATE UNIQUE INDEX telephony_carrier_applications_live_uidx
  ON telephony_carrier_applications (telephony_provider_account_id)
  WHERE deleted_at IS NULL;

-- A carrier id is adopted by at most one live row, so two rows can never both claim it.
CREATE UNIQUE INDEX telephony_carrier_applications_remote_uidx
  ON telephony_carrier_applications (provider_key, remote_application_id)
  WHERE deleted_at IS NULL AND remote_application_id IS NOT NULL;

CREATE INDEX telephony_carrier_applications_reconcile_idx
  ON telephony_carrier_applications (status, last_reconciled_at NULLS FIRST)
  WHERE deleted_at IS NULL;

CREATE OR REPLACE FUNCTION guard_telephony_carrier_application() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.provider_key IS DISTINCT FROM OLD.provider_key
     OR NEW.telephony_provider_account_id IS DISTINCT FROM OLD.telephony_provider_account_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'carrier application identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'deleted carrier application is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.deprovision_requested_at IS NOT NULL
     AND NEW.deprovision_requested_at IS DISTINCT FROM OLD.deprovision_requested_at THEN
    RAISE EXCEPTION 'carrier application deprovision intent is irreversible' USING ERRCODE = '23514';
  END IF;
  -- Once adopted, the carrier id changes only by being lost (the application was deleted at
  -- the carrier and must be recreated), never by being swapped for another.
  IF OLD.remote_application_id IS NOT NULL AND NEW.remote_application_id IS NOT NULL
     AND NEW.remote_application_id IS DISTINCT FROM OLD.remote_application_id THEN
    RAISE EXCEPTION 'carrier application id cannot be swapped' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER telephony_carrier_applications_guard_trigger
BEFORE UPDATE ON telephony_carrier_applications
FOR EACH ROW EXECUTE FUNCTION guard_telephony_carrier_application();

-- The account's credentials are the only authority able to delete the remote application, so
-- the account cannot be deleted (and its credentials erased) while an application stands.
CREATE OR REPLACE FUNCTION guard_telephony_provider_account_carrier_applications() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM telephony_carrier_applications
     WHERE telephony_provider_account_id = OLD.id AND deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'telephony provider account still owns a carrier application' USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER telephony_provider_accounts_carrier_application_trigger
BEFORE UPDATE ON telephony_provider_accounts
FOR EACH ROW EXECUTE FUNCTION guard_telephony_provider_account_carrier_applications();

COMMENT ON TABLE telephony_carrier_applications IS
  'A carrier call-control application Acalys owns in a tenant carrier account (Telnyx Call Control): desired and observed settings, and the carrier id it was created or adopted as.';
