-- Structured Outputs: the definitions, their immutable revisions, and Assistant attachment.
--
-- A Structured Output is an account-level extraction definition. It is referenced BY Assistants
-- (through the artifact plan) and it produces results ON Calls, so three separate concerns live
-- here and are deliberately kept apart:
--
--   structured_outputs                        the mutable, current definition a customer edits
--   structured_output_revisions               immutable executable snapshots of that definition
--   assistant_structured_output_bindings      which Assistants run it (shared/live and per-draft)
--
-- ## Why revisions exist
--
-- A Call can begin under definition X and end after an operator has edited it to Y. Reading the
-- current definition at Call end would then explain the Call with configuration it never ran.
-- Every write that changes the EXECUTABLE definition mints an immutable revision, and a Call
-- pins the revision it was admitted against (migration 0087). This is the same reasoning
-- `assistant_versions` already applies to Assistants, and the same "Latest is resolved at
-- admission, never later" rule `assistant_tool_bindings` applies to Tools.
--
-- Revisions are deduplicated by content hash, so renaming an output twice back to where it
-- started does not mint a third identical revision.
--
-- ## Why deletion is soft
--
-- Deleting a definition must never make a historical Call's result unreadable or leave a
-- dangling reference in an Assistant version snapshot. The row stays, `deleted_at` is set, and
-- every read path filters it. Results keep resolving their frozen name through the revision.
--
-- ## workflowIds
--
-- Current Vapi accepts `workflowIds` on this resource. Acalys has no Workflow execution domain,
-- so there is deliberately NO COLUMN for it: a column that could only ever hold an empty array
-- is a promise the runtime cannot keep. The API refuses the field with an explicit
-- cross-domain-dependency error rather than accepting and ignoring it.

CREATE TABLE structured_outputs (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  deleted_by_user_id text REFERENCES users(id) ON DELETE SET NULL,

  -- 40 characters is Vapi's documented ceiling, enforced here so no client can bypass it.
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 4000),
  type text NOT NULL DEFAULT 'ai' CHECK (type IN ('ai', 'regex')),

  -- The JSON Schema the extracted value must validate against. Structurally bounded by the
  -- application (depth, property count, bytes); the database guarantees only that it is an
  -- object, because "is this a legal JSON Schema" is not a question SQL should be answering.
  schema jsonb NOT NULL CHECK (jsonb_typeof(schema) = 'object'),

  -- RE2 pattern. 1000 characters is Vapi's documented ceiling.
  regex text CHECK (regex IS NULL OR char_length(regex) BETWEEN 1 AND 1000),

  -- NULL means "the Acalys managed default extraction model", which is deployment
  -- configuration rather than a literal frozen into every row. Never contains secret material:
  -- a model configuration names a provider and a model, and the credential is resolved at
  -- execution time from the organization's own accounts.
  model jsonb CHECK (model IS NULL OR jsonb_typeof(model) = 'object'),

  compliance_plan jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(compliance_plan) = 'object'),

  -- Vapi: omitted or [] means no user-defined gate, and null CLEARS a previously saved gate.
  -- All three therefore converge on the same stored value, and the column is NOT NULL so no
  -- reader has to decide what a NULL gate would have meant.
  conditions jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(conditions) = 'array'),

  current_revision_id text,
  -- Optimistic concurrency, exactly as assistants.revision works. Advances on every write.
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),

  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,

  -- A regex output with no pattern can never run, and an AI output with one would silently
  -- ignore it. Both are refused at the only layer that cannot be bypassed.
  CONSTRAINT structured_outputs_regex_shape_chk CHECK (
    (type = 'regex' AND regex IS NOT NULL) OR (type = 'ai' AND regex IS NULL)
  ),
  -- Regex extraction makes no model call, so a model configuration on a regex output is
  -- configuration the worker would ignore. Refused rather than stored.
  CONSTRAINT structured_outputs_model_shape_chk CHECK (type = 'ai' OR model IS NULL),
  CONSTRAINT structured_outputs_deletion_attribution_chk CHECK (
    deleted_at IS NOT NULL OR deleted_by_user_id IS NULL
  )
);

-- The composite target every cross-tenant foreign key below points at: a child row naming this
-- output must name this organization too, or the reference does not resolve at all.
CREATE UNIQUE INDEX structured_outputs_org_id_uidx ON structured_outputs(org_id, id);
-- The tiebreaker runs in the SAME direction as the sort key, which is what the list actually
-- asks for: `created_at DESC, id DESC` descending, and `created_at ASC, id ASC` ascending. An
-- index whose tiebreaker is fixed ASC serves NEITHER of those -- Postgres can read a composite
-- index forwards or backwards, but not with one column's direction flipped -- and the list
-- falls back to sorting the whole organization's definitions on every page.
CREATE INDEX structured_outputs_org_created_idx ON structured_outputs(org_id, created_at DESC, id DESC)
  WHERE deleted_at IS NULL;
CREATE INDEX structured_outputs_org_updated_idx ON structured_outputs(org_id, updated_at DESC, id DESC)
  WHERE deleted_at IS NULL;
-- Vapi's list API filters by exact name, so this is the index that filter reads.
CREATE INDEX structured_outputs_org_name_idx ON structured_outputs(org_id, name)
  WHERE deleted_at IS NULL;

CREATE TABLE structured_output_revisions (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- NULL for an INLINE definition: one that lives inside an Assistant version's artifact plan
  -- or a transient run request and was never a saved account-level resource. Recording it here
  -- gives inline definitions the same immutable identity saved ones have, WITHOUT inventing a
  -- saved resource the customer never created.
  structured_output_id text REFERENCES structured_outputs(id) ON DELETE CASCADE,

  -- The complete executable definition, canonicalised. This is what a run actually executes.
  definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
  -- sha256 over the canonical JSON of `definition`. Identity, and the deduplication key.
  definition_hash text NOT NULL CHECK (definition_hash ~ '^[0-9a-f]{64}$'),

  -- Frozen presentation identity, so a result can name the output it came from even after the
  -- definition is renamed or deleted. Duplicated from `definition` on purpose: a reader
  -- rendering a Call log must not have to parse an executable definition to get a label.
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  type text NOT NULL CHECK (type IN ('ai', 'regex')),

  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT structured_output_revisions_org_fk FOREIGN KEY (org_id, structured_output_id)
    REFERENCES structured_outputs(org_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX structured_output_revisions_org_id_uidx
  ON structured_output_revisions(org_id, id);
-- One revision per distinct definition of a saved output. Editing a name back to a previous
-- value reuses the earlier revision instead of minting an identical one.
CREATE UNIQUE INDEX structured_output_revisions_saved_hash_uidx
  ON structured_output_revisions(structured_output_id, definition_hash)
  WHERE structured_output_id IS NOT NULL;
-- Inline definitions are deduplicated per organization: the same inline output published on
-- fifty Assistants is one revision, not fifty.
CREATE UNIQUE INDEX structured_output_revisions_inline_hash_uidx
  ON structured_output_revisions(org_id, definition_hash)
  WHERE structured_output_id IS NULL;

ALTER TABLE structured_outputs
  ADD CONSTRAINT structured_outputs_current_revision_fk
  FOREIGN KEY (org_id, current_revision_id)
  REFERENCES structured_output_revisions(org_id, id) ON DELETE RESTRICT;

-- A revision is the record of what something MEANT at a point in time. Nothing may edit one.
CREATE OR REPLACE FUNCTION enforce_structured_output_revision_immutability() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'structured output revisions are immutable' USING ERRCODE = '23514';
END $$;

CREATE TRIGGER structured_output_revisions_immutable_trigger
BEFORE UPDATE ON structured_output_revisions
FOR EACH ROW EXECUTE FUNCTION enforce_structured_output_revision_immutability();

-- A revision must describe the output it claims to belong to. Without this, a row could name
-- output A while carrying B's definition, and every historical explanation built on it would
-- be wrong in a way nothing would ever detect.
CREATE OR REPLACE FUNCTION enforce_structured_output_revision_identity() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE owner_org text;
BEGIN
  IF NEW.structured_output_id IS NOT NULL THEN
    SELECT org_id INTO owner_org FROM structured_outputs WHERE id = NEW.structured_output_id;
    IF owner_org IS NULL OR owner_org <> NEW.org_id THEN
      RAISE EXCEPTION 'a structured output revision must belong to its output''s organization'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER structured_output_revisions_identity_trigger
BEFORE INSERT ON structured_output_revisions
FOR EACH ROW EXECUTE FUNCTION enforce_structured_output_revision_identity();

-- ---------------------------------------------------------------------------------------
-- Assistant attachment
--
-- Two API views of ONE relationship: `structuredOutput.assistantIds` and
-- `assistant.artifactPlan.structuredOutputIds`. They read and write these same rows, so they
-- cannot drift. Shape mirrors `assistant_tool_bindings` exactly -- shared live rows plus a
-- per-draft overlay -- because it is the same problem: an account-level resource referenced by
-- a versioned Assistant.
-- ---------------------------------------------------------------------------------------

CREATE TABLE assistant_structured_output_bindings (
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  assistant_id text NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
  -- RESTRICT, not CASCADE: deleting a Structured Output that an Assistant still runs must be a
  -- decision, not a side effect. The service detaches first, inside the delete transaction.
  structured_output_id text NOT NULL REFERENCES structured_outputs(id) ON DELETE RESTRICT,
  position integer NOT NULL CHECK (position >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT assistant_structured_output_bindings_pk
    PRIMARY KEY (assistant_id, structured_output_id),
  CONSTRAINT assistant_structured_output_bindings_position_uidx
    UNIQUE (assistant_id, position)
);

-- The reverse lookup `structuredOutput.assistantIds` reads, and the only query that runs per
-- row in a list response. Indexed so a thousand definitions do not become a thousand scans.
CREATE INDEX assistant_structured_output_bindings_org_output_idx
  ON assistant_structured_output_bindings(org_id, structured_output_id, assistant_id);

CREATE TABLE assistant_draft_structured_output_bindings (
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  assistant_id text NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
  draft_id text NOT NULL REFERENCES assistant_drafts(id) ON DELETE CASCADE,
  structured_output_id text NOT NULL REFERENCES structured_outputs(id) ON DELETE RESTRICT,
  position integer NOT NULL CHECK (position >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT assistant_draft_structured_output_bindings_pk
    PRIMARY KEY (draft_id, structured_output_id),
  CONSTRAINT assistant_draft_structured_output_bindings_position_uidx
    UNIQUE (draft_id, position)
);

CREATE INDEX assistant_draft_structured_output_bindings_org_output_idx
  ON assistant_draft_structured_output_bindings(org_id, structured_output_id, assistant_id, draft_id);

-- Drafts created before this migration inherit shared bindings until the user first edits the
-- binding set, exactly as `tool_bindings_initialized` works for Tools.
ALTER TABLE assistant_drafts
  ADD COLUMN structured_output_bindings_initialized boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION enforce_assistant_structured_output_binding_identity() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE assistant_org text;
DECLARE output_org text;
DECLARE output_deleted timestamptz;
BEGIN
  SELECT org_id INTO assistant_org FROM assistants
  WHERE id = NEW.assistant_id AND deleted_at IS NULL;
  IF assistant_org IS NULL OR assistant_org <> NEW.org_id THEN
    RAISE EXCEPTION 'an assistant structured output binding must belong to the active assistant organization'
      USING ERRCODE = '23514';
  END IF;

  SELECT org_id, deleted_at INTO output_org, output_deleted FROM structured_outputs
  WHERE id = NEW.structured_output_id;
  IF output_org IS NULL OR output_org <> NEW.org_id THEN
    RAISE EXCEPTION 'an assistant structured output binding must reference a same-organization structured output'
      USING ERRCODE = '23514';
  END IF;
  IF output_deleted IS NOT NULL THEN
    RAISE EXCEPTION 'a deleted structured output cannot be attached to an assistant'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER assistant_structured_output_bindings_identity_trigger
BEFORE INSERT OR UPDATE OF org_id, assistant_id, structured_output_id
ON assistant_structured_output_bindings
FOR EACH ROW EXECUTE FUNCTION enforce_assistant_structured_output_binding_identity();

CREATE OR REPLACE FUNCTION enforce_assistant_draft_structured_output_binding_identity() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE draft_org text;
DECLARE draft_assistant text;
DECLARE output_org text;
DECLARE output_deleted timestamptz;
BEGIN
  SELECT org_id, assistant_id INTO draft_org, draft_assistant
  FROM assistant_drafts WHERE id = NEW.draft_id;
  IF draft_org IS NULL OR draft_org <> NEW.org_id OR draft_assistant <> NEW.assistant_id THEN
    RAISE EXCEPTION 'a draft structured output binding must belong to the same draft, assistant and organization'
      USING ERRCODE = '23514';
  END IF;

  SELECT org_id, deleted_at INTO output_org, output_deleted FROM structured_outputs
  WHERE id = NEW.structured_output_id;
  IF output_org IS NULL OR output_org <> NEW.org_id THEN
    RAISE EXCEPTION 'a draft structured output binding must reference a same-organization structured output'
      USING ERRCODE = '23514';
  END IF;
  IF output_deleted IS NOT NULL THEN
    RAISE EXCEPTION 'a deleted structured output cannot be attached to an assistant draft'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER assistant_draft_structured_output_bindings_identity_trigger
BEFORE INSERT OR UPDATE OF org_id, assistant_id, draft_id, structured_output_id
ON assistant_draft_structured_output_bindings
FOR EACH ROW EXECUTE FUNCTION enforce_assistant_draft_structured_output_binding_identity();

-- ---------------------------------------------------------------------------------------
-- Inline (transient) structured outputs on the artifact plan
--
-- `artifactPlan.structuredOutputs` carries complete definitions inline instead of referencing
-- saved ones. They are Assistant CONFIGURATION, so they live on the Assistant and its drafts
-- and are frozen into the version snapshot at publish -- never promoted into account-level
-- saved resources the customer did not create.
-- ---------------------------------------------------------------------------------------

ALTER TABLE assistants
  ADD COLUMN artifact_plan_structured_outputs jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(artifact_plan_structured_outputs) = 'array'
           AND jsonb_array_length(artifact_plan_structured_outputs) <= 50);

ALTER TABLE assistant_drafts
  ADD COLUMN artifact_plan_structured_outputs jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(artifact_plan_structured_outputs) = 'array'
           AND jsonb_array_length(artifact_plan_structured_outputs) <= 50);
