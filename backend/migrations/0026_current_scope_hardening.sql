-- Current-scope production hardening. This migration intentionally adds no new product domain.
-- It moves invariants of already-implemented auth/API-key/idempotency/outbox/durable-job
-- capabilities into PostgreSQL so they cannot be bypassed by a stale worker or future caller.


-- Soft-delete relationship checks must also serialize against deletion. The
-- original functions validated existence but did not lock the referenced row,
-- allowing a classic check-then-delete race under READ COMMITTED.
CREATE OR REPLACE FUNCTION enforce_assistant_folder_org() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE folder_org text;
BEGIN
  IF NEW.folder_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT org_id INTO folder_org
  FROM assistant_folders
  WHERE id = NEW.folder_id AND deleted_at IS NULL
  FOR SHARE;
  IF folder_org IS NULL OR folder_org <> NEW.org_id THEN
    RAISE EXCEPTION 'assistant folder must belong to the same organization' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION enforce_assistant_child_org() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_org text;
BEGIN
  SELECT org_id INTO parent_org
  FROM assistants
  WHERE id = NEW.assistant_id AND deleted_at IS NULL
  FOR SHARE;
  IF parent_org IS NULL OR parent_org <> NEW.org_id THEN
    RAISE EXCEPTION 'assistant child row must belong to the assistant organization' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

-- The same locking rule applies to every already-implemented child relation that
-- validates a soft-deletable parent. These definitions preserve the original
-- tenant/identity semantics while making the validation atomic with parent deletion.
CREATE OR REPLACE FUNCTION enforce_assistant_version_org() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_org text;
BEGIN
  SELECT org_id INTO parent_org
  FROM assistants
  WHERE id = NEW.assistant_id AND deleted_at IS NULL
  FOR SHARE;
  IF parent_org IS NULL OR parent_org <> NEW.org_id THEN
    RAISE EXCEPTION 'assistant version must belong to the assistant organization' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION enforce_tool_credential_org() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE credential_org text;
BEGIN
  IF NEW.credential_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT org_id INTO credential_org
  FROM organization_credentials
  WHERE id = NEW.credential_id AND deleted_at IS NULL
  FOR SHARE;
  IF credential_org IS NULL OR credential_org <> NEW.org_id THEN
    RAISE EXCEPTION 'tool credential must be active and belong to the same organization' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION enforce_tool_http_header_org() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_org text;
BEGIN
  SELECT org_id INTO parent_org
  FROM tools
  WHERE id = NEW.tool_id AND deleted_at IS NULL
  FOR SHARE;
  IF parent_org IS NULL OR parent_org <> NEW.org_id THEN
    RAISE EXCEPTION 'tool HTTP header must belong to the tool organization' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION enforce_tool_version_org() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_org text;
BEGIN
  SELECT org_id INTO parent_org
  FROM tools
  WHERE id = NEW.tool_id AND deleted_at IS NULL
  FOR SHARE;
  IF parent_org IS NULL OR parent_org <> NEW.org_id THEN
    RAISE EXCEPTION 'tool version must belong to the tool organization' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION enforce_tool_draft_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_org text;
DECLARE version_org text;
DECLARE version_tool text;
DECLARE credential_org text;
DECLARE membership_exists boolean;
BEGIN
  SELECT org_id INTO parent_org
  FROM tools
  WHERE id = NEW.tool_id AND deleted_at IS NULL
  FOR SHARE;
  IF parent_org IS NULL OR parent_org <> NEW.org_id THEN
    RAISE EXCEPTION 'tool draft must belong to the active tool organization' USING ERRCODE = '23514';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM organization_memberships
    WHERE org_id = NEW.org_id AND user_id = NEW.user_id
  ) INTO membership_exists;
  IF NOT membership_exists THEN
    RAISE EXCEPTION 'tool draft user must be an organization member' USING ERRCODE = '23514';
  END IF;

  IF NEW.based_on_version_id IS NOT NULL THEN
    SELECT org_id, tool_id INTO version_org, version_tool
    FROM tool_versions WHERE id = NEW.based_on_version_id;
    IF version_org IS NULL OR version_org <> NEW.org_id OR version_tool <> NEW.tool_id THEN
      RAISE EXCEPTION 'tool draft base version must belong to the same tool and organization' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.credential_id IS NOT NULL THEN
    SELECT org_id INTO credential_org
    FROM organization_credentials
    WHERE id = NEW.credential_id AND deleted_at IS NULL
    FOR SHARE;
    IF credential_org IS NULL OR credential_org <> NEW.org_id THEN
      RAISE EXCEPTION 'tool draft credential must be active and belong to the same organization' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END $$;

-- 0010 is the effective assistant-draft contract. Preserve its creator/base-version
-- rules exactly and add only the shared lock on the active Assistant parent.
CREATE OR REPLACE FUNCTION enforce_assistant_draft_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_org text;
DECLARE version_org text;
DECLARE version_assistant text;
DECLARE version_label text;
DECLARE version_published_at timestamptz;
DECLARE membership_exists boolean;
DECLARE current_email text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
      OR NEW.org_id IS DISTINCT FROM OLD.org_id
      OR NEW.assistant_id IS DISTINCT FROM OLD.assistant_id
      OR NEW.actor_key IS DISTINCT FROM OLD.actor_key
      OR NEW.user_id IS DISTINCT FROM OLD.user_id
      OR NEW.created_by IS DISTINCT FROM OLD.created_by
      OR NEW.created_at IS DISTINCT FROM OLD.created_at
    THEN
      RAISE EXCEPTION 'assistant draft identity and creator metadata are immutable' USING ERRCODE = '23514';
    END IF;

    IF OLD.based_on_version_id IS NOT NULL OR OLD.base_version_label IS NOT NULL THEN
      IF NEW.based_on_version_id IS DISTINCT FROM OLD.based_on_version_id
        OR NEW.base_version_label IS DISTINCT FROM OLD.base_version_label
      THEN
        RAISE EXCEPTION 'assistant draft baseVersion is immutable' USING ERRCODE = '23514';
      END IF;
    ELSIF (NEW.based_on_version_id IS NULL) <> (NEW.base_version_label IS NULL) THEN
      RAISE EXCEPTION 'assistant draft base version id and label must be set together' USING ERRCODE = '23514';
    END IF;
  END IF;

  SELECT org_id INTO parent_org
  FROM assistants
  WHERE id = NEW.assistant_id AND deleted_at IS NULL
  FOR SHARE;
  IF parent_org IS NULL OR parent_org <> NEW.org_id THEN
    RAISE EXCEPTION 'assistant draft must belong to the active assistant organization' USING ERRCODE = '23514';
  END IF;

  IF NEW.user_id IS NOT NULL THEN
    IF NEW.actor_key IS NULL THEN
      NEW.actor_key := 'user:' || NEW.user_id;
    END IF;
    IF NEW.actor_key <> 'user:' || NEW.user_id THEN
      RAISE EXCEPTION 'assistant draft user actor key does not match user identity' USING ERRCODE = '23514';
    END IF;

    SELECT EXISTS (
      SELECT 1 FROM organization_memberships
      WHERE org_id = NEW.org_id AND user_id = NEW.user_id
    ) INTO membership_exists;
    IF NOT membership_exists THEN
      RAISE EXCEPTION 'assistant draft user must be an organization member' USING ERRCODE = '23514';
    END IF;

    IF TG_OP = 'INSERT' THEN
      SELECT email INTO current_email FROM users WHERE id = NEW.user_id;
      IF current_email IS NULL THEN
        RAISE EXCEPTION 'assistant draft user does not exist' USING ERRCODE = '23514';
      END IF;
      IF NEW.created_by IS NOT NULL AND NEW.created_by <> current_email THEN
        RAISE EXCEPTION 'assistant draft createdBy must match the authenticated user email' USING ERRCODE = '23514';
      END IF;
      NEW.created_by := current_email;
    END IF;
  ELSE
    IF NEW.actor_key IS NULL OR NEW.actor_key !~ '^api:.+' THEN
      RAISE EXCEPTION 'assistant API draft requires a stable api actor key' USING ERRCODE = '23514';
    END IF;
    IF NEW.created_by IS NOT NULL THEN
      RAISE EXCEPTION 'assistant API draft createdBy must be null' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.based_on_version_id IS NOT NULL THEN
    SELECT org_id, assistant_id, label, published_at
      INTO version_org, version_assistant, version_label, version_published_at
    FROM assistant_versions
    WHERE id = NEW.based_on_version_id;

    IF version_org IS NULL OR version_org <> NEW.org_id OR version_assistant <> NEW.assistant_id THEN
      RAISE EXCEPTION 'assistant draft base version must belong to the same assistant and organization' USING ERRCODE = '23514';
    END IF;
    IF version_published_at IS NULL THEN
      RAISE EXCEPTION 'assistant draft baseVersion must reference a published assistant version' USING ERRCODE = '23514';
    END IF;
    IF NEW.base_version_label IS NULL THEN
      NEW.base_version_label := version_label;
    ELSIF NEW.base_version_label <> version_label THEN
      RAISE EXCEPTION 'assistant draft base version label does not match its version row' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.base_version_label IS NOT NULL THEN
    RAISE EXCEPTION 'assistant draft base version id and label must be set together' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION enforce_assistant_tool_binding_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE assistant_org text;
DECLARE tool_org text;
DECLARE current_tool_version text;
DECLARE version_org text;
DECLARE version_tool text;
BEGIN
  SELECT org_id INTO assistant_org FROM assistants
  WHERE id = NEW.assistant_id AND deleted_at IS NULL
  FOR SHARE;
  IF assistant_org IS NULL OR assistant_org <> NEW.org_id THEN
    RAISE EXCEPTION 'assistant tool binding must belong to the active assistant organization' USING ERRCODE = '23514';
  END IF;

  SELECT org_id, published_version_id INTO tool_org, current_tool_version FROM tools
  WHERE id = NEW.tool_id AND deleted_at IS NULL
  FOR SHARE;
  IF tool_org IS NULL OR tool_org <> NEW.org_id THEN
    RAISE EXCEPTION 'assistant tool binding must reference an active same-organization tool' USING ERRCODE = '23514';
  END IF;
  IF current_tool_version IS NULL THEN
    RAISE EXCEPTION 'assistant tool binding requires a published tool' USING ERRCODE = '23514';
  END IF;

  IF NEW.version_mode = 'pinned' THEN
    SELECT org_id, tool_id INTO version_org, version_tool
    FROM tool_versions WHERE id = NEW.tool_version_id;
    IF version_org IS NULL OR version_org <> NEW.org_id OR version_tool <> NEW.tool_id THEN
      RAISE EXCEPTION 'pinned tool version must belong to the bound tool and organization' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION enforce_assistant_draft_tool_binding_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE draft_org text;
DECLARE draft_assistant text;
DECLARE tool_org text;
DECLARE current_tool_version text;
DECLARE version_org text;
DECLARE version_tool text;
BEGIN
  SELECT org_id, assistant_id INTO draft_org, draft_assistant
  FROM assistant_drafts WHERE id = NEW.draft_id;
  IF draft_org IS NULL OR draft_org <> NEW.org_id OR draft_assistant <> NEW.assistant_id THEN
    RAISE EXCEPTION 'assistant draft tool binding must belong to the same draft/assistant/organization' USING ERRCODE = '23514';
  END IF;

  SELECT org_id, published_version_id INTO tool_org, current_tool_version FROM tools
  WHERE id = NEW.tool_id AND deleted_at IS NULL
  FOR SHARE;
  IF tool_org IS NULL OR tool_org <> NEW.org_id THEN
    RAISE EXCEPTION 'assistant draft tool binding must reference an active same-organization tool' USING ERRCODE = '23514';
  END IF;
  IF current_tool_version IS NULL THEN
    RAISE EXCEPTION 'assistant draft tool binding requires a published tool' USING ERRCODE = '23514';
  END IF;

  IF NEW.version_mode = 'pinned' THEN
    SELECT org_id, tool_id INTO version_org, version_tool
    FROM tool_versions WHERE id = NEW.tool_version_id;
    IF version_org IS NULL OR version_org <> NEW.org_id OR version_tool <> NEW.tool_id THEN
      RAISE EXCEPTION 'pinned draft tool version must belong to the bound tool and organization' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------------
-- Browser-session authority: identity and absolute lifetime are immutable,
-- activity is monotonic, and revocation is terminal.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION enforce_auth_session_lifecycle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.id IS DISTINCT FROM NEW.id
    OR OLD.token_hash IS DISTINCT FROM NEW.token_hash
    OR OLD.user_id IS DISTINCT FROM NEW.user_id
    OR OLD.org_id IS DISTINCT FROM NEW.org_id
    OR OLD.created_at IS DISTINCT FROM NEW.created_at
    OR OLD.expires_at IS DISTINCT FROM NEW.expires_at
  THEN
    RAISE EXCEPTION 'auth session identity and absolute lifetime are immutable' USING ERRCODE = '23514';
  END IF;

  IF NEW.last_seen_at < OLD.last_seen_at THEN
    RAISE EXCEPTION 'auth session activity cannot move backwards' USING ERRCODE = '23514';
  END IF;

  IF OLD.state = 'revoked' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'revoked auth sessions are immutable' USING ERRCODE = '23514';
  END IF;

  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'auth session revocation timestamp is immutable once set' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER auth_sessions_lifecycle_trigger
BEFORE UPDATE ON auth_sessions
FOR EACH ROW EXECUTE FUNCTION enforce_auth_session_lifecycle();

-- ---------------------------------------------------------------------------
-- API-key policy/lifecycle authority. Malformed JSON policy must fail closed at
-- storage time; key identity is immutable and revocation is terminal.
-- ---------------------------------------------------------------------------
ALTER TABLE api_keys
  ADD CONSTRAINT api_keys_scopes_array_chk CHECK (jsonb_typeof(scopes) = 'array'),
  ADD CONSTRAINT api_keys_allowed_origins_array_chk CHECK (jsonb_typeof(allowed_origins) = 'array'),
  ADD CONSTRAINT api_keys_allowed_assistants_array_chk CHECK (jsonb_typeof(allowed_assistants) = 'array');

CREATE OR REPLACE FUNCTION enforce_api_key_lifecycle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.id IS DISTINCT FROM NEW.id
    OR OLD.org_id IS DISTINCT FROM NEW.org_id
    OR OLD.prefix IS DISTINCT FROM NEW.prefix
    OR OLD.secret_hash IS DISTINCT FROM NEW.secret_hash
    OR OLD.created_at IS DISTINCT FROM NEW.created_at
  THEN
    RAISE EXCEPTION 'api key identity and secret material are immutable' USING ERRCODE = '23514';
  END IF;

  IF OLD.revoked_at IS NOT NULL AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'revoked api keys are immutable' USING ERRCODE = '23514';
  END IF;

  IF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL AND NEW.revoked_at < OLD.created_at THEN
    RAISE EXCEPTION 'api key revocation cannot predate creation' USING ERRCODE = '23514';
  END IF;

  IF OLD.last_used_at IS NOT NULL AND NEW.last_used_at IS NOT NULL AND NEW.last_used_at < OLD.last_used_at THEN
    RAISE EXCEPTION 'api key last_used_at cannot move backwards' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER api_keys_lifecycle_trigger
BEFORE UPDATE ON api_keys
FOR EACH ROW EXECUTE FUNCTION enforce_api_key_lifecycle();

-- ---------------------------------------------------------------------------
-- Idempotency reservation identity is immutable. Completion may be filled in
-- once but may never be rewritten to a different response/resource afterward.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION enforce_idempotency_key_lifecycle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.id IS DISTINCT FROM NEW.id
    OR OLD.org_id IS DISTINCT FROM NEW.org_id
    OR OLD.key IS DISTINCT FROM NEW.key
    OR OLD.route IS DISTINCT FROM NEW.route
    OR OLD.request_hash IS DISTINCT FROM NEW.request_hash
    OR OLD.expires_at IS DISTINCT FROM NEW.expires_at
    OR OLD.created_at IS DISTINCT FROM NEW.created_at
  THEN
    RAISE EXCEPTION 'idempotency reservation identity is immutable' USING ERRCODE = '23514';
  END IF;

  IF OLD.resource_type IS NOT NULL AND NEW.resource_type IS DISTINCT FROM OLD.resource_type THEN
    RAISE EXCEPTION 'idempotency resource type is write-once' USING ERRCODE = '23514';
  END IF;
  IF OLD.resource_id IS NOT NULL AND NEW.resource_id IS DISTINCT FROM OLD.resource_id THEN
    RAISE EXCEPTION 'idempotency resource id is write-once' USING ERRCODE = '23514';
  END IF;
  IF OLD.response_status IS NOT NULL AND NEW.response_status IS DISTINCT FROM OLD.response_status THEN
    RAISE EXCEPTION 'idempotency response status is write-once' USING ERRCODE = '23514';
  END IF;
  IF OLD.response_body IS NOT NULL AND NEW.response_body IS DISTINCT FROM OLD.response_body THEN
    RAISE EXCEPTION 'idempotency response body is write-once' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER idempotency_keys_lifecycle_trigger
BEFORE UPDATE ON idempotency_keys
FOR EACH ROW EXECUTE FUNCTION enforce_idempotency_key_lifecycle();

-- ---------------------------------------------------------------------------
-- Outbox ownership fencing. Attempts now mean durable ownership generations:
-- every claim consumes exactly one attempt before any external side effect.
-- This bounds crash ambiguity and lets stale workers be fenced by generation.
-- ---------------------------------------------------------------------------
ALTER TABLE outbox_events ADD COLUMN claim_generation bigint NOT NULL DEFAULT 0;

-- Normalize historical attempts from both the old mutable counter and append-only
-- delivery history. Under the old publisher, a processing row represented attempt
-- (attempts + 1); if its delivery-history insert committed before a worker crash, that
-- same attempt is already present in webhook_deliveries and must not be double-counted.
WITH normalized AS (
  SELECT
    o.id,
    GREATEST(
      o.attempts + CASE WHEN o.state = 'processing' THEN 1 ELSE 0 END,
      COALESCE(max(d.attempt), 0)
    )::integer AS consumed_attempts
  FROM outbox_events o
  LEFT JOIN webhook_deliveries d ON d.outbox_event_id = o.id
  GROUP BY o.id, o.attempts, o.state
)
UPDATE outbox_events o
SET attempts = n.consumed_attempts,
    claim_generation = n.consumed_attempts
FROM normalized n
WHERE n.id = o.id;

ALTER TABLE outbox_events
  ADD CONSTRAINT outbox_events_attempt_generation_chk CHECK (attempts >= 0 AND claim_generation = attempts),
  ADD CONSTRAINT outbox_events_published_shape_chk CHECK ((state = 'published') = (published_at IS NOT NULL)),
  ADD CONSTRAINT outbox_events_payload_object_chk CHECK (jsonb_typeof(payload) = 'object'),
  ADD CONSTRAINT outbox_events_last_error_length_chk CHECK (last_error IS NULL OR char_length(last_error) <= 1000);

CREATE OR REPLACE FUNCTION enforce_outbox_event_lifecycle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.id IS DISTINCT FROM NEW.id
    OR OLD.org_id IS DISTINCT FROM NEW.org_id
    OR OLD.event_type IS DISTINCT FROM NEW.event_type
    OR OLD.aggregate_type IS DISTINCT FROM NEW.aggregate_type
    OR OLD.aggregate_id IS DISTINCT FROM NEW.aggregate_id
    OR OLD.payload IS DISTINCT FROM NEW.payload
    OR OLD.created_at IS DISTINCT FROM NEW.created_at
  THEN
    RAISE EXCEPTION 'outbox event identity and payload are immutable' USING ERRCODE = '23514';
  END IF;

  IF OLD.state IN ('published', 'failed') AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'terminal outbox events are immutable' USING ERRCODE = '23514';
  END IF;

  IF NEW.state IS DISTINCT FROM OLD.state AND NOT (
    (OLD.state = 'pending' AND NEW.state IN ('processing', 'failed'))
    OR (OLD.state = 'processing' AND NEW.state IN ('pending', 'published', 'failed'))
  ) THEN
    RAISE EXCEPTION 'invalid outbox state transition % -> %', OLD.state, NEW.state USING ERRCODE = '23514';
  END IF;

  IF OLD.state <> 'processing' AND NEW.state = 'processing' THEN
    IF NEW.worker_id IS NULL OR NEW.lease_expires_at IS NULL OR NEW.lease_expires_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'outbox claim must acquire a live lease'
        USING ERRCODE = '23514', CONSTRAINT = 'outbox_events_initial_lease_future_chk';
    END IF;
    NEW.attempts := OLD.attempts + 1;
    NEW.claim_generation := OLD.claim_generation + 1;
  ELSE
    IF NEW.attempts IS DISTINCT FROM OLD.attempts OR NEW.claim_generation IS DISTINCT FROM OLD.claim_generation THEN
      RAISE EXCEPTION 'outbox attempts/generation may change only when a claim is acquired' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF OLD.state = 'processing' AND NEW.state = 'processing' AND (
    OLD.worker_id IS DISTINCT FROM NEW.worker_id
    OR OLD.claim_generation IS DISTINCT FROM NEW.claim_generation
  ) THEN
    RAISE EXCEPTION 'outbox ownership identity is immutable while processing' USING ERRCODE = '23514';
  END IF;

  IF OLD.state = 'processing' AND NEW.state = 'processing' THEN
    IF OLD.lease_expires_at <= clock_timestamp() AND NEW.lease_expires_at IS DISTINCT FROM OLD.lease_expires_at THEN
      RAISE EXCEPTION 'an expired outbox lease cannot be renewed' USING ERRCODE = '23514';
    END IF;
    IF NEW.lease_expires_at < OLD.lease_expires_at THEN
      RAISE EXCEPTION 'an outbox lease cannot be shortened' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER outbox_events_lifecycle_trigger
BEFORE UPDATE ON outbox_events
FOR EACH ROW EXECUTE FUNCTION enforce_outbox_event_lifecycle();

-- Delivery history repeats tenant/event identity for queryability. Bind those
-- denormalized fields back to the parent outbox row and serialize inserts on the
-- parent so every new ownership generation has at most one durable history row.
-- Historical duplicates, if any, remain untouched as immutable audit evidence.
CREATE OR REPLACE FUNCTION enforce_webhook_delivery_parent_and_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  parent_org text;
  parent_event_type text;
  parent_attempt integer;
BEGIN
  SELECT org_id, event_type, attempts
  INTO parent_org, parent_event_type, parent_attempt
  FROM outbox_events
  WHERE id = NEW.outbox_event_id
  FOR UPDATE;

  IF parent_org IS NULL THEN
    RAISE EXCEPTION 'webhook delivery parent outbox event does not exist'
      USING ERRCODE = '23514', CONSTRAINT = 'webhook_deliveries_parent_chk';
  END IF;
  IF NEW.org_id <> parent_org OR NEW.event_type <> parent_event_type THEN
    RAISE EXCEPTION 'webhook delivery tenant/event identity must match its outbox parent'
      USING ERRCODE = '23514', CONSTRAINT = 'webhook_deliveries_parent_identity_chk';
  END IF;
  IF NEW.attempt <> parent_attempt THEN
    RAISE EXCEPTION 'webhook delivery attempt must equal the current outbox ownership generation'
      USING ERRCODE = '23514', CONSTRAINT = 'webhook_deliveries_attempt_generation_chk';
  END IF;
  IF EXISTS (
    SELECT 1 FROM webhook_deliveries
    WHERE outbox_event_id = NEW.outbox_event_id AND attempt = NEW.attempt
  ) THEN
    RAISE EXCEPTION 'webhook delivery history already exists for this ownership generation'
      USING ERRCODE = '23514', CONSTRAINT = 'webhook_deliveries_attempt_unique_chk';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER webhook_deliveries_parent_attempt_trigger
BEFORE INSERT ON webhook_deliveries
FOR EACH ROW EXECUTE FUNCTION enforce_webhook_delivery_parent_and_attempt();

-- Fresh terminal outbox transitions must be explainable by the append-only history
-- row for the exact ownership generation. Deferred execution lets publisher code
-- update the outbox row and insert history in either statement order inside one tx.
CREATE OR REPLACE FUNCTION enforce_outbox_terminal_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state IN ('published', 'failed') AND NOT EXISTS (
    SELECT 1 FROM webhook_deliveries
    WHERE outbox_event_id = NEW.id AND attempt = NEW.attempts
  ) THEN
    RAISE EXCEPTION 'terminal outbox state requires delivery history for the current ownership generation'
      USING ERRCODE = '23514', CONSTRAINT = 'outbox_events_terminal_history_chk';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER outbox_events_terminal_history_trigger
AFTER UPDATE OF state ON outbox_events
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
WHEN (NEW.state IN ('published', 'failed'))
EXECUTE FUNCTION enforce_outbox_terminal_history();


-- Every completed ownership generation must leave one append-only history row,
-- even when the outcome is retryable and the event returns to pending. This
-- closes the direct-SQL escape hatch where processing -> pending could consume
-- an attempt without any durable explanation.
CREATE OR REPLACE FUNCTION enforce_outbox_attempt_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM webhook_deliveries
    WHERE outbox_event_id = NEW.id AND attempt = NEW.attempts
  ) THEN
    RAISE EXCEPTION 'leaving outbox processing requires delivery history for the current ownership generation'
      USING ERRCODE = '23514', CONSTRAINT = 'outbox_events_attempt_history_chk';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER outbox_events_attempt_history_trigger
AFTER UPDATE OF state ON outbox_events
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
WHEN (OLD.state = 'processing' AND NEW.state <> 'processing')
EXECUTE FUNCTION enforce_outbox_attempt_history();

-- ---------------------------------------------------------------------------
-- Durable-job intent is immutable. Attempts are exactly claim generations, not
-- an arbitrary mutable counter. Result/error sizes are bounded at storage too.
-- ---------------------------------------------------------------------------
ALTER TABLE durable_jobs
  ADD CONSTRAINT durable_jobs_payload_object_chk CHECK (jsonb_typeof(payload) = 'object'),
  ADD CONSTRAINT durable_jobs_result_object_chk CHECK (result IS NULL OR jsonb_typeof(result) = 'object'),
  ADD CONSTRAINT durable_jobs_error_code_length_chk CHECK (last_error_code IS NULL OR char_length(last_error_code) <= 128),
  ADD CONSTRAINT durable_jobs_error_message_length_chk CHECK (last_error_message IS NULL OR char_length(last_error_message) <= 1000);

CREATE OR REPLACE FUNCTION enforce_durable_job_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.id IS DISTINCT FROM NEW.id
      OR OLD.org_id IS DISTINCT FROM NEW.org_id
      OR OLD.kind IS DISTINCT FROM NEW.kind
      OR OLD.payload IS DISTINCT FROM NEW.payload
      OR OLD.max_attempts IS DISTINCT FROM NEW.max_attempts
      OR OLD.created_at IS DISTINCT FROM NEW.created_at
    THEN
      RAISE EXCEPTION 'durable job identity and execution intent are immutable' USING ERRCODE = '23514';
    END IF;

    IF OLD.state IN ('succeeded', 'dead_letter', 'cancelled') AND NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'terminal durable jobs are immutable' USING ERRCODE = '23514';
    END IF;

    IF NEW.state IS DISTINCT FROM OLD.state AND NOT (
      (OLD.state = 'pending' AND NEW.state IN ('leased', 'cancelled', 'dead_letter'))
      OR (OLD.state = 'leased' AND NEW.state IN ('retry_wait', 'succeeded', 'dead_letter', 'cancelled'))
      OR (OLD.state = 'retry_wait' AND NEW.state IN ('leased', 'cancelled', 'dead_letter'))
    ) THEN
      RAISE EXCEPTION 'invalid durable job state transition % -> %', OLD.state, NEW.state USING ERRCODE = '23514';
    END IF;

    IF OLD.state <> 'leased' AND NEW.state = 'leased' THEN
      IF OLD.attempts >= OLD.max_attempts THEN
        RAISE EXCEPTION 'attempt-exhausted durable job cannot acquire a new lease'
          USING ERRCODE = '23514', CONSTRAINT = 'durable_jobs_claim_budget_chk';
      END IF;
      IF NEW.worker_id IS NULL OR NEW.lease_token_hash IS NULL OR NEW.lease_expires_at IS NULL OR NEW.lease_expires_at <= clock_timestamp() THEN
        RAISE EXCEPTION 'durable job claim must acquire a live lease'
          USING ERRCODE = '23514', CONSTRAINT = 'durable_jobs_initial_lease_future_chk';
      END IF;
      IF NEW.attempts <> OLD.attempts + 1 THEN
        RAISE EXCEPTION 'durable job claim must increment attempts exactly once' USING ERRCODE = '23514';
      END IF;
    ELSIF NEW.attempts <> OLD.attempts THEN
      RAISE EXCEPTION 'durable job attempts may change only when a lease is acquired' USING ERRCODE = '23514';
    END IF;

    IF OLD.state = 'leased' AND NEW.state = 'leased' AND (
      OLD.worker_id IS DISTINCT FROM NEW.worker_id
      OR OLD.lease_token_hash IS DISTINCT FROM NEW.lease_token_hash
    ) THEN
      RAISE EXCEPTION 'durable job lease ownership identity is immutable while leased' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
