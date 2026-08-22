CREATE TYPE org_role AS ENUM ('owner', 'admin', 'editor', 'viewer', 'billing');
CREATE TYPE session_state AS ENUM ('active', 'revoked');
CREATE TYPE outbox_state AS ENUM ('pending', 'processing', 'published', 'failed');

CREATE TABLE users (
  id text PRIMARY KEY,
  email text NOT NULL,
  email_normalized text NOT NULL,
  password_hash text NOT NULL,
  first_name text NOT NULL DEFAULT '',
  last_name text NOT NULL DEFAULT '',
  email_verified_at timestamptz,
  disabled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_normalized_uidx ON users(email_normalized);

CREATE TABLE organizations (
  id text PRIMARY KEY,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  slug text NOT NULL,
  billing_customer_id text,
  default_server_url text NOT NULL DEFAULT '',
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX organizations_slug_uidx ON organizations(slug);

CREATE TABLE organization_memberships (
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role org_role NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT organization_memberships_pk PRIMARY KEY (org_id, user_id)
);
CREATE INDEX organization_memberships_user_idx ON organization_memberships(user_id);

CREATE TABLE auth_sessions (
  id text PRIMARY KEY,
  token_hash text NOT NULL,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  state session_state NOT NULL DEFAULT 'active',
  ip_hash text,
  user_agent text,
  expires_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX auth_sessions_token_hash_uidx ON auth_sessions(token_hash);
CREATE INDEX auth_sessions_user_idx ON auth_sessions(user_id);
CREATE INDEX auth_sessions_org_idx ON auth_sessions(org_id);
CREATE INDEX auth_sessions_expiry_idx ON auth_sessions(expires_at);

CREATE TABLE api_keys (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  name text NOT NULL,
  prefix text NOT NULL,
  secret_hash text NOT NULL,
  scopes jsonb NOT NULL DEFAULT '[]'::jsonb,
  allowed_origins jsonb NOT NULL DEFAULT '[]'::jsonb,
  allowed_assistants jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_used_at timestamptz,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX api_keys_prefix_uidx ON api_keys(prefix);
CREATE INDEX api_keys_org_idx ON api_keys(org_id);

CREATE TABLE assistant_folders (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  normalized_name text NOT NULL,
  position integer NOT NULL DEFAULT 0 CHECK (position >= 0),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX assistant_folders_org_name_uidx
  ON assistant_folders(org_id, normalized_name)
  WHERE deleted_at IS NULL;
CREATE INDEX assistant_folders_org_position_idx ON assistant_folders(org_id, position);

CREATE TABLE assistants (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  folder_id text REFERENCES assistant_folders(id) ON DELETE SET NULL,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  version text NOT NULL DEFAULT 'v1',
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  position integer NOT NULL DEFAULT 0 CHECK (position >= 0),
  transcriber jsonb NOT NULL,
  model jsonb NOT NULL,
  voice jsonb NOT NULL,
  analysis jsonb NOT NULL,
  advanced jsonb NOT NULL,
  deleted_at timestamptz,
  deleted_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT assistants_folder_same_org_guard CHECK (folder_id IS NULL OR char_length(folder_id) > 0)
);
CREATE INDEX assistants_org_created_idx ON assistants(org_id, created_at DESC);
CREATE INDEX assistants_org_folder_position_idx ON assistants(org_id, folder_id, position);
CREATE INDEX assistants_org_name_idx ON assistants(org_id, lower(name));

CREATE TABLE assistant_inline_tools (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  assistant_id text NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
  type text NOT NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  enabled boolean NOT NULL DEFAULT true,
  function_name text,
  dest_number text,
  parameters jsonb,
  position integer NOT NULL DEFAULT 0 CHECK (position >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX assistant_inline_tools_assistant_idx ON assistant_inline_tools(org_id, assistant_id, position);

CREATE TABLE assistant_secrets (
  assistant_id text PRIMARY KEY REFERENCES assistants(id) ON DELETE CASCADE,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  server_url_secret_ciphertext text,
  server_url_secret_iv text,
  server_url_secret_tag text,
  key_version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX assistant_secrets_org_idx ON assistant_secrets(org_id);

CREATE TABLE assistant_file_bindings (
  assistant_id text NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
  file_id text NOT NULL,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name_snapshot text NOT NULL,
  size_snapshot text NOT NULL,
  position integer NOT NULL DEFAULT 0 CHECK (position >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT assistant_file_bindings_pk PRIMARY KEY (assistant_id, file_id)
);
CREATE INDEX assistant_file_bindings_org_idx ON assistant_file_bindings(org_id);

CREATE TABLE audit_events (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  actor_type text NOT NULL,
  actor_id text,
  action text NOT NULL,
  resource_type text NOT NULL,
  resource_id text,
  request_id text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_events_org_created_idx ON audit_events(org_id, created_at DESC);

CREATE TABLE outbox_events (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  event_type text NOT NULL,
  aggregate_type text NOT NULL,
  aggregate_id text NOT NULL,
  payload jsonb NOT NULL,
  state outbox_state NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbox_events_pending_idx ON outbox_events(state, available_at);

CREATE TABLE idempotency_keys (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  key text NOT NULL,
  route text NOT NULL,
  request_hash text NOT NULL,
  resource_type text,
  resource_id text,
  response_status integer,
  response_body jsonb,
  locked_until timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX idempotency_keys_scope_uidx ON idempotency_keys(org_id, route, key);
CREATE INDEX idempotency_keys_expiry_idx ON idempotency_keys(expires_at);

-- Ensure a folder assigned to an assistant belongs to the same organization.
CREATE OR REPLACE FUNCTION enforce_assistant_folder_org() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE folder_org text;
BEGIN
  IF NEW.folder_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT org_id INTO folder_org
  FROM assistant_folders
  WHERE id = NEW.folder_id AND deleted_at IS NULL;
  IF folder_org IS NULL OR folder_org <> NEW.org_id THEN
    RAISE EXCEPTION 'assistant folder must belong to the same organization' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER assistants_folder_org_trigger
BEFORE INSERT OR UPDATE OF folder_id, org_id ON assistants
FOR EACH ROW EXECUTE FUNCTION enforce_assistant_folder_org();

-- Enforce org consistency for normalized child rows too.
CREATE OR REPLACE FUNCTION enforce_assistant_child_org() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_org text;
BEGIN
  SELECT org_id INTO parent_org FROM assistants WHERE id = NEW.assistant_id AND deleted_at IS NULL;
  IF parent_org IS NULL OR parent_org <> NEW.org_id THEN
    RAISE EXCEPTION 'assistant child row must belong to the assistant organization' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER assistant_inline_tools_org_trigger
BEFORE INSERT OR UPDATE OF assistant_id, org_id ON assistant_inline_tools
FOR EACH ROW EXECUTE FUNCTION enforce_assistant_child_org();

CREATE TRIGGER assistant_secrets_org_trigger
BEFORE INSERT OR UPDATE OF assistant_id, org_id ON assistant_secrets
FOR EACH ROW EXECUTE FUNCTION enforce_assistant_child_org();

CREATE TRIGGER assistant_file_bindings_org_trigger
BEFORE INSERT OR UPDATE OF assistant_id, org_id ON assistant_file_bindings
FOR EACH ROW EXECUTE FUNCTION enforce_assistant_child_org();
