-- Phase 3A.1A: typed credential family / provider / kind.
--
-- `organization_credentials` supported exactly one shape -- OAuth2 client credentials -- with
-- no provider identity and no notion of what a credential is valid FOR. Any credential id was
-- therefore attachable anywhere a credential is accepted: an outbound Runtime Server request
-- and a future third-party provider key were indistinguishable to the database.
--
-- Two families now exist, and they must not be conflated:
--
--   server_auth   authenticates ACALYS -> the customer's server
--                 (Assistant Runtime Server, Tool HTTP requests)
--                 provider is always the reserved 'custom-http'
--
--   provider      authenticates ACALYS -> a third-party provider
--                 (a real provider_key from provider_catalog_entries)
--
-- Only server_auth is reachable today. The dashboard's Server Configuration dialog is the one
-- credential flow the product surface exposes, and it offers three authentication types:
-- OAuth 2.0, HMAC and Bearer Token. The provider family is modelled so it can be added
-- without another credential redesign, but nothing creates one yet.

-- ---------------------------------------------------------------------------
-- Classification
-- ---------------------------------------------------------------------------
--
-- Existing rows are all OAuth2 server-auth credentials: the only writer was the Server
-- Configuration flow, and the only readers are `tools.credential_id` and
-- `assistants.runtime_server_credential_id`. The defaults therefore describe the existing
-- population exactly, so the backfill is the DEFAULT itself -- no inference from names, URLs
-- or secret contents, and no row left needing repair.

ALTER TABLE organization_credentials
  ADD COLUMN family text NOT NULL DEFAULT 'server_auth',
  ADD COLUMN provider_key text NOT NULL DEFAULT 'custom-http',
  ADD COLUMN kind text NOT NULL DEFAULT 'oauth2',
  -- The Server Configuration dialog exposes an "Enable Encryption" toggle. Stored as
  -- observable non-secret configuration; it says nothing about how the secret itself is
  -- protected, which is always AES-GCM regardless.
  ADD COLUMN encryption_enabled boolean NOT NULL DEFAULT false;

ALTER TABLE organization_credentials
  ADD CONSTRAINT organization_credentials_family_chk
    CHECK (family IN ('server_auth', 'provider'));

ALTER TABLE organization_credentials
  ADD CONSTRAINT organization_credentials_kind_chk
    CHECK (kind IN ('oauth2', 'hmac', 'bearer'));

-- The server_auth family is reserved to the synthetic 'custom-http' provider, and no real
-- provider may claim it. Without this, a provider credential could be stored as server_auth
-- and would then pass the Runtime Server eligibility filter -- which is the precise confusion
-- this migration exists to make impossible.
ALTER TABLE organization_credentials
  ADD CONSTRAINT organization_credentials_family_provider_chk CHECK (
    (family = 'server_auth' AND provider_key = 'custom-http')
    OR (family = 'provider' AND provider_key <> 'custom-http')
  );

-- ---------------------------------------------------------------------------
-- Kind-shaped columns
-- ---------------------------------------------------------------------------
--
-- token_url / client_id / scope are OAuth2-only. They were NOT NULL because OAuth2 was the
-- only kind; an HMAC signing secret or a bearer token has no token endpoint and no client id.
-- Relaxing nullability alone would let an OAuth2 row be stored without the fields it needs,
-- so the requirement moves from the column to the kind.

ALTER TABLE organization_credentials
  ALTER COLUMN token_url DROP NOT NULL,
  ALTER COLUMN client_id DROP NOT NULL,
  ALTER COLUMN scope DROP NOT NULL;

-- scope carried DEFAULT ''. With the column now nullable that default is actively harmful:
-- omitting scope on an HMAC or Bearer row would store '' rather than NULL, and "absent"
-- would become indistinguishable from "configured as empty". Existing OAuth2 rows keep the
-- '' they were written with, which the OAuth2 branch below accepts.
ALTER TABLE organization_credentials
  ALTER COLUMN scope DROP DEFAULT;

ALTER TABLE organization_credentials
  ADD CONSTRAINT organization_credentials_kind_shape_chk CHECK (
    CASE kind
      -- Exactly the fields the Server Configuration dialog collects for OAuth 2.0.
      WHEN 'oauth2' THEN
        token_url IS NOT NULL AND char_length(btrim(token_url)) > 0
        AND client_id IS NOT NULL AND char_length(btrim(client_id)) > 0
        AND scope IS NOT NULL
      -- HMAC collects a signing secret only; Bearer collects a token only. Both are held in
      -- the encrypted secret columns, so the OAuth2-shaped fields must be absent rather than
      -- empty -- an empty string would read as "configured with nothing".
      WHEN 'hmac'   THEN token_url IS NULL AND client_id IS NULL AND scope IS NULL
      WHEN 'bearer' THEN token_url IS NULL AND client_id IS NULL AND scope IS NULL
      ELSE false
    END
  );

-- The pre-existing client_id length CHECK assumed NOT NULL. Under HMAC/Bearer client_id is
-- NULL, and `char_length(btrim(NULL)) >= 1` evaluates to NULL, which a CHECK treats as
-- satisfied -- so it happens not to reject those rows. It is restated explicitly rather than
-- left depending on three-valued logic that a later reader would have to re-derive.
ALTER TABLE organization_credentials
  DROP CONSTRAINT IF EXISTS organization_credentials_client_id_check;
ALTER TABLE organization_credentials
  ADD CONSTRAINT organization_credentials_client_id_chk CHECK (
    client_id IS NULL
    OR (char_length(btrim(client_id)) BETWEEN 1 AND 512)
  );

-- A provider credential must name a provider the catalogue actually knows. Enforced by
-- relation rather than by a duplicated literal list, so adding a provider to the catalogue
-- does not require a migration here. 'custom-http' is synthetic and deliberately NOT a
-- catalogue row, so the server_auth family is excluded from the check.
-- Parameters are deliberately NOT named `family`/`provider_key`: those are column names on
-- both this table and provider_catalog_entries, and plpgsql rejects the resulting reference
-- as ambiguous rather than guessing.
CREATE OR REPLACE FUNCTION acalys_credential_provider_is_known(in_family text, in_provider_key text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
AS $$
BEGIN
  IF in_family <> 'provider' THEN RETURN true; END IF;
  RETURN EXISTS (SELECT 1 FROM provider_catalog_entries p WHERE p.provider_key = in_provider_key);
END;
$$;

COMMENT ON FUNCTION acalys_credential_provider_is_known(text, text) IS
  'A provider-family credential must reference a provider_key present in provider_catalog_entries. Checked by relation so catalogue additions need no migration here.';

CREATE OR REPLACE FUNCTION acalys_enforce_credential_provider() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT acalys_credential_provider_is_known(NEW.family, NEW.provider_key) THEN
    RAISE EXCEPTION 'credential provider_key % is not a known provider', NEW.provider_key
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

-- A trigger rather than a CHECK: a CHECK may not query another table.
CREATE TRIGGER organization_credentials_provider_known_trigger
BEFORE INSERT OR UPDATE OF family, provider_key ON organization_credentials
FOR EACH ROW EXECUTE FUNCTION acalys_enforce_credential_provider();

-- ---------------------------------------------------------------------------
-- Eligibility queries
-- ---------------------------------------------------------------------------
--
-- Picker eligibility must be answerable without decrypting anything. family and kind are
-- both plain columns, so an index over them serves the "which credentials may authenticate
-- an outbound Runtime Server request?" query directly.
CREATE INDEX organization_credentials_org_family_kind_idx
  ON organization_credentials (org_id, family, kind)
  WHERE deleted_at IS NULL;

COMMENT ON COLUMN organization_credentials.family IS
  'server_auth authenticates Acalys to a customer server (Runtime Server, Tools); provider authenticates Acalys to a third party. Capabilities are derived from family+provider+kind by Acalys policy and are never accepted from a caller.';
COMMENT ON COLUMN organization_credentials.provider_key IS
  'Reserved synthetic value custom-http for the server_auth family; otherwise a provider_key from provider_catalog_entries.';
COMMENT ON COLUMN organization_credentials.kind IS
  'Authentication type. The Server Configuration dialog exposes oauth2, hmac and bearer.';
