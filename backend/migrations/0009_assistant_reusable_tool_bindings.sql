-- Reusable global Tool attachments for Assistants.
-- Inline assistant tools remain a distinct legacy/editor configuration surface. These bindings
-- reference first-class Tool resources and either follow the Tool's latest published version or
-- pin one immutable numbered Tool version.

CREATE TABLE assistant_tool_bindings (
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  assistant_id text NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
  tool_id text NOT NULL REFERENCES tools(id) ON DELETE RESTRICT,
  version_mode text NOT NULL CHECK (version_mode IN ('latest', 'pinned')),
  tool_version_id text REFERENCES tool_versions(id) ON DELETE RESTRICT,
  position integer NOT NULL CHECK (position >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT assistant_tool_bindings_pk PRIMARY KEY (assistant_id, tool_id),
  CONSTRAINT assistant_tool_bindings_assistant_position_uidx UNIQUE (assistant_id, position),
  CONSTRAINT assistant_tool_bindings_version_mode_chk CHECK (
    (version_mode = 'latest' AND tool_version_id IS NULL)
    OR (version_mode = 'pinned' AND tool_version_id IS NOT NULL)
  )
);

CREATE INDEX assistant_tool_bindings_org_tool_idx
  ON assistant_tool_bindings(org_id, tool_id, assistant_id);

-- Drafts created before this migration inherit shared bindings until the user first edits the
-- binding set. New drafts initialize this flag and snapshot shared bindings immediately.
ALTER TABLE assistant_drafts
  ADD COLUMN tool_bindings_initialized boolean NOT NULL DEFAULT false;

CREATE TABLE assistant_draft_tool_bindings (
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  assistant_id text NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
  draft_id text NOT NULL REFERENCES assistant_drafts(id) ON DELETE CASCADE,
  tool_id text NOT NULL REFERENCES tools(id) ON DELETE RESTRICT,
  version_mode text NOT NULL CHECK (version_mode IN ('latest', 'pinned')),
  tool_version_id text REFERENCES tool_versions(id) ON DELETE RESTRICT,
  position integer NOT NULL CHECK (position >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT assistant_draft_tool_bindings_pk PRIMARY KEY (draft_id, tool_id),
  CONSTRAINT assistant_draft_tool_bindings_draft_position_uidx UNIQUE (draft_id, position),
  CONSTRAINT assistant_draft_tool_bindings_version_mode_chk CHECK (
    (version_mode = 'latest' AND tool_version_id IS NULL)
    OR (version_mode = 'pinned' AND tool_version_id IS NOT NULL)
  )
);

CREATE INDEX assistant_draft_tool_bindings_org_tool_idx
  ON assistant_draft_tool_bindings(org_id, tool_id, assistant_id, draft_id);

CREATE OR REPLACE FUNCTION enforce_assistant_tool_binding_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE assistant_org text;
DECLARE tool_org text;
DECLARE current_tool_version text;
DECLARE version_org text;
DECLARE version_tool text;
BEGIN
  SELECT org_id INTO assistant_org FROM assistants
  WHERE id = NEW.assistant_id AND deleted_at IS NULL;
  IF assistant_org IS NULL OR assistant_org <> NEW.org_id THEN
    RAISE EXCEPTION 'assistant tool binding must belong to the active assistant organization' USING ERRCODE = '23514';
  END IF;

  SELECT org_id, published_version_id INTO tool_org, current_tool_version FROM tools
  WHERE id = NEW.tool_id AND deleted_at IS NULL;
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

CREATE TRIGGER assistant_tool_bindings_identity_trigger
BEFORE INSERT OR UPDATE OF org_id, assistant_id, tool_id, version_mode, tool_version_id ON assistant_tool_bindings
FOR EACH ROW EXECUTE FUNCTION enforce_assistant_tool_binding_identity();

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
  WHERE id = NEW.tool_id AND deleted_at IS NULL;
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

CREATE TRIGGER assistant_draft_tool_bindings_identity_trigger
BEFORE INSERT OR UPDATE OF org_id, assistant_id, draft_id, tool_id, version_mode, tool_version_id ON assistant_draft_tool_bindings
FOR EACH ROW EXECUTE FUNCTION enforce_assistant_draft_tool_binding_identity();
