-- Phase 3B.1: Squad composition as durable truth.
--
-- `squads` has existed since Phase 1B.1 with an identity, a name and an entry Assistant. What a
-- Squad IS -- its members, how they hand off to each other, its overrides and variables, and the
-- canvas arrangement -- lived only in `localStorage`. The dashboard's Save button cleared a
-- dirty flag and wrote nothing, so a customer's graph was lost on reload.
--
-- Composition is relational rather than a blob because it is made of RELATIONSHIPS: a member
-- names an Assistant, and a handoff names another Assistant. Those must be org-scoped by the
-- database so a cross-organization Squad cannot be assembled even through direct SQL. Overrides
-- and variables carry no relationships and stay as validated JSON, matching how Assistants
-- already store their model/voice/transcriber blocks.

-- ---------------------------------------------------------------------------
-- Squad-level configuration
-- ---------------------------------------------------------------------------

ALTER TABLE squads
  -- Provider configuration applied to every member unless the member overrides it. Same shape
  -- and same reasoning as `assistants.model` / `.voice` / `.transcriber`: a fixed set of
  -- provider-specific fields with no relationships to enforce.
  ADD COLUMN overrides jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Ordered name/value pairs. No identity beyond the Squad and no foreign keys, so normalising
  -- them into a table would buy nothing the JSON does not already give.
  ADD COLUMN variables jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- Optimistic concurrency, matching Assistants. Two people editing one canvas is the ordinary
  -- case for a Squad, so a stale editor must conflict rather than silently overwrite.
  ADD COLUMN revision integer NOT NULL DEFAULT 1;

ALTER TABLE squads
  ADD CONSTRAINT squads_overrides_object_chk CHECK (jsonb_typeof(overrides) = 'object'),
  ADD CONSTRAINT squads_variables_array_chk CHECK (jsonb_typeof(variables) = 'array'),
  ADD CONSTRAINT squads_revision_positive_chk CHECK (revision >= 1);

-- Children reference their parent by (org_id, id) so a child can never be re-parented into
-- another organization's Squad.
ALTER TABLE squads
  ADD CONSTRAINT squads_org_id_uidx UNIQUE (org_id, id);

-- ---------------------------------------------------------------------------
-- Members
-- ---------------------------------------------------------------------------

CREATE TABLE squad_members (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  squad_id text NOT NULL,
  -- A member is EITHER a saved Assistant or a transient one defined inline. Nullable so the
  -- transient case is representable; the composite foreign key below is MATCH SIMPLE, so it
  -- is enforced exactly when the reference is present and skipped when it is not.
  assistant_id text,
  -- An inline Assistant definition, used only by a transient member. Validated as an object
  -- so a scalar cannot sit where a configuration belongs.
  transient_assistant jsonb,
  /**
   * How this member is addressed by a handoff.
   *
   * A saved member can be named by its Assistant, but a transient member has no Assistant row
   * to name, so handoffs need a stable label that belongs to the MEMBERSHIP rather than to
   * the Assistant. Unique within a Squad for that reason.
   */
  member_name text NOT NULL,
  -- Applied to this member only, leaving the saved Assistant untouched. Distinct from the
  -- Squad-wide overrides: this is how one member gets a different voice without editing the
  -- Assistant every other Squad also uses.
  assistant_overrides jsonb NOT NULL DEFAULT '{}'::jsonb,
  description text NOT NULL DEFAULT '',
  -- Display order within the Squad.
  position integer NOT NULL DEFAULT 0,
  -- The canvas arrangement. Stored because it is the customer's work: the graph must reopen as
  -- they left it, and this is precisely what was being discarded.
  canvas_x double precision NOT NULL DEFAULT 0,
  canvas_y double precision NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  -- Composite so the member, its Squad and its Assistant are provably the same organization's.
  CONSTRAINT squad_members_squad_org_fk
    FOREIGN KEY (org_id, squad_id) REFERENCES squads(org_id, id) ON DELETE CASCADE,
  CONSTRAINT squad_members_assistant_org_fk
    FOREIGN KEY (org_id, assistant_id) REFERENCES assistants(org_id, id) ON DELETE RESTRICT,

  -- An Assistant appears at most once in a Squad. Twice would make a handoff target ambiguous.
  CONSTRAINT squad_members_squad_assistant_uidx UNIQUE (squad_id, assistant_id),
  -- Referenced by handoff tools, org-scoped for the same reason as above.
  CONSTRAINT squad_members_org_id_uidx UNIQUE (org_id, id),
  CONSTRAINT squad_members_position_chk CHECK (position >= 0),
  CONSTRAINT squad_members_description_length_chk CHECK (char_length(description) <= 4000),
  -- Exactly one kind of member. Both would make it ambiguous which definition runs; neither
  -- would be a member with no Assistant at all.
  CONSTRAINT squad_members_saved_or_transient_chk CHECK (
    (assistant_id IS NOT NULL AND transient_assistant IS NULL)
    OR (assistant_id IS NULL AND transient_assistant IS NOT NULL)
  ),
  CONSTRAINT squad_members_transient_object_chk
    CHECK (transient_assistant IS NULL OR jsonb_typeof(transient_assistant) = 'object'),
  CONSTRAINT squad_members_overrides_object_chk CHECK (jsonb_typeof(assistant_overrides) = 'object'),
  CONSTRAINT squad_members_name_length_chk CHECK (char_length(btrim(member_name)) BETWEEN 1 AND 120),
  -- Handoffs address members by name, so two members sharing one would make a destination
  -- ambiguous in exactly the way the assistant uniqueness rule already prevents for saved ones.
  CONSTRAINT squad_members_squad_name_uidx UNIQUE (squad_id, member_name)
);

CREATE INDEX squad_members_org_squad_position_idx
  ON squad_members (org_id, squad_id, position);
-- Answers "which Squads use this Assistant?" without scanning, which deletion has to ask.
CREATE INDEX squad_members_org_assistant_idx
  ON squad_members (org_id, assistant_id);

-- ---------------------------------------------------------------------------
-- Handoff tools and their destinations
-- ---------------------------------------------------------------------------

CREATE TABLE squad_handoff_tools (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  squad_member_id text NOT NULL,
  name text NOT NULL,
  /**
   * What the caller hears at each phase of a handoff.
   *
   * Four phases -- start, complete, failed, and a delayed-response message with its own
   * timing. Stored as validated JSON because it is presentation configuration with no
   * relationships to enforce, and normalising four optional strings into a table would buy
   * nothing the JSON does not already give.
   */
  messages jsonb NOT NULL DEFAULT '[]'::jsonb,
  /** Conditions under which the handoff is refused rather than performed. */
  rejection_plan jsonb NOT NULL DEFAULT '{}'::jsonb,
  /**
   * How much conversation history moves with the caller.
   *
   * The whole point of a Squad is that context survives a handoff, so how much of it survives
   * is a first-class setting rather than an implementation detail.
   */
  context_engineering_plan jsonb NOT NULL DEFAULT '{}'::jsonb,
  /** Structured data pulled out of the conversation and carried across the handoff. */
  variable_extraction_plan jsonb NOT NULL DEFAULT '{}'::jsonb,
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT squad_handoff_tools_member_org_fk
    FOREIGN KEY (org_id, squad_member_id) REFERENCES squad_members(org_id, id) ON DELETE CASCADE,
  CONSTRAINT squad_handoff_tools_org_id_uidx UNIQUE (org_id, id),
  CONSTRAINT squad_handoff_tools_name_length_chk
    CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  CONSTRAINT squad_handoff_tools_position_chk CHECK (position >= 0),
  CONSTRAINT squad_handoff_tools_messages_array_chk CHECK (jsonb_typeof(messages) = 'array'),
  CONSTRAINT squad_handoff_tools_rejection_object_chk CHECK (jsonb_typeof(rejection_plan) = 'object'),
  CONSTRAINT squad_handoff_tools_context_object_chk CHECK (jsonb_typeof(context_engineering_plan) = 'object'),
  CONSTRAINT squad_handoff_tools_variables_object_chk CHECK (jsonb_typeof(variable_extraction_plan) = 'object')
);

CREATE INDEX squad_handoff_tools_org_member_position_idx
  ON squad_handoff_tools (org_id, squad_member_id, position);

CREATE TABLE squad_handoff_destinations (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  handoff_tool_id text NOT NULL,
  /**
   * What kind of target this is.
   *
   *   member   another member of this Squad, named by `to_member_name`
   *   dynamic  resolved at call time by asking a server
   *   squad    the whole call moves to another Squad, entering at a named member
   *
   * Modelled explicitly rather than inferred from which column is populated, so a reader and a
   * CHECK can both answer "what does this destination do?" without reverse-engineering it.
   */
  destination_kind text NOT NULL DEFAULT 'member',
  /**
   * The member control moves to, addressed by MEMBER NAME rather than Assistant id.
   *
   * A transient member has no Assistant row to point at, so an assistant-id reference could
   * not express a handoff to one. The name is unique per Squad and the trigger below proves
   * it resolves.
   */
  to_member_name text,
  /**
   * Kept alongside the name for saved members: the name is how a handoff addresses a member,
   * but the id is what makes the cross-organization foreign key enforceable by the database.
   */
  to_assistant_id text,
  /** `squad` destinations: the Squad to move to, and the member it enters at. */
  to_squad_id text,
  entry_member_name text,
  /** `dynamic` destinations: where to ask, at call time, which member to hand off to. */
  server jsonb,
  condition text NOT NULL DEFAULT '',
  message text NOT NULL DEFAULT '',
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT squad_handoff_destinations_tool_org_fk
    FOREIGN KEY (org_id, handoff_tool_id) REFERENCES squad_handoff_tools(org_id, id) ON DELETE CASCADE,
  -- Org-scoped: a handoff into another organization's Assistant must be impossible to store,
  -- not merely rejected by a service that could be bypassed.
  CONSTRAINT squad_handoff_destinations_assistant_org_fk
    FOREIGN KEY (org_id, to_assistant_id) REFERENCES assistants(org_id, id) ON DELETE RESTRICT,
  CONSTRAINT squad_handoff_destinations_condition_length_chk CHECK (char_length(condition) <= 4000),
  CONSTRAINT squad_handoff_destinations_message_length_chk CHECK (char_length(message) <= 4000),
  CONSTRAINT squad_handoff_destinations_position_chk CHECK (position >= 0),
  CONSTRAINT squad_handoff_destinations_kind_chk
    CHECK (destination_kind IN ('member', 'dynamic', 'squad')),
  -- Each kind carries exactly the fields it needs and none of the others. Without this a
  -- destination could name a member AND a server AND a Squad, and nothing would say which one
  -- the runtime is meant to honour.
  CONSTRAINT squad_handoff_destinations_shape_chk CHECK (
    CASE destination_kind
      WHEN 'member' THEN
        to_member_name IS NOT NULL AND to_squad_id IS NULL AND entry_member_name IS NULL AND server IS NULL
      WHEN 'dynamic' THEN
        server IS NOT NULL AND jsonb_typeof(server) = 'object'
        AND to_member_name IS NULL AND to_assistant_id IS NULL
        AND to_squad_id IS NULL AND entry_member_name IS NULL
      WHEN 'squad' THEN
        to_squad_id IS NOT NULL AND entry_member_name IS NOT NULL
        AND to_member_name IS NULL AND to_assistant_id IS NULL AND server IS NULL
      ELSE false
    END
  ),
  -- A Squad destination is org-scoped like every other relationship here.
  CONSTRAINT squad_handoff_destinations_squad_org_fk
    FOREIGN KEY (org_id, to_squad_id) REFERENCES squads(org_id, id) ON DELETE RESTRICT
);

CREATE INDEX squad_handoff_destinations_org_tool_position_idx
  ON squad_handoff_destinations (org_id, handoff_tool_id, position);

-- ---------------------------------------------------------------------------
-- A handoff may only target a member of the same Squad
-- ---------------------------------------------------------------------------
--
-- Org scoping alone allows a handoff to an Assistant that is not in this Squad, which is not a
-- Squad any runtime could execute: control would move to an Assistant the Squad does not
-- contain. A CHECK cannot express it because the answer lives in two other tables, so it is a
-- trigger.

CREATE OR REPLACE FUNCTION acalys_squad_handoff_targets_member() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  target_squad text;
BEGIN
  SELECT m.squad_id INTO target_squad
  FROM squad_handoff_tools t
  JOIN squad_members m ON m.org_id = t.org_id AND m.id = t.squad_member_id
  WHERE t.org_id = NEW.org_id AND t.id = NEW.handoff_tool_id;

  IF target_squad IS NULL THEN
    RAISE EXCEPTION 'handoff tool % has no owning squad member', NEW.handoff_tool_id
      USING ERRCODE = '23514';
  END IF;

  -- Only a member destination names someone in THIS Squad. A dynamic destination is resolved
  -- at call time and a squad destination deliberately points elsewhere, so neither is checked
  -- against this Squad's membership.
  IF NEW.destination_kind <> 'member' THEN RETURN NEW; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM squad_members m
    WHERE m.org_id = NEW.org_id
      AND m.squad_id = target_squad
      AND m.member_name = NEW.to_member_name
  ) THEN
    RAISE EXCEPTION 'handoff destination % is not a member of squad %', NEW.to_member_name, target_squad
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION acalys_squad_handoff_targets_member() IS
  'A handoff destination must name an Assistant that is a member of the same Squad. Enforced by trigger because a CHECK may not query another table.';

CREATE TRIGGER squad_handoff_destinations_member_trigger
BEFORE INSERT OR UPDATE OF handoff_tool_id, to_member_name, destination_kind ON squad_handoff_destinations
FOR EACH ROW EXECUTE FUNCTION acalys_squad_handoff_targets_member();

-- ---------------------------------------------------------------------------
-- The entry Assistant must be a member
-- ---------------------------------------------------------------------------
--
-- A Squad whose entry Assistant is not one of its members has no valid starting point. The
-- column already carries an org-scoped foreign key to `assistants`; this adds the membership
-- half, which again spans tables and so cannot be a CHECK.
--
-- Deferred to the end of the transaction: a Squad and its first member are created together,
-- and an immediate check would fail on the INSERT of the Squad before the member exists.

CREATE OR REPLACE FUNCTION acalys_squad_entry_is_member() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.deleted_at IS NOT NULL THEN RETURN NEW; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM squad_members m
    WHERE m.org_id = NEW.org_id AND m.squad_id = NEW.id AND m.assistant_id = NEW.entry_assistant_id
  ) THEN
    RAISE EXCEPTION 'squad % entry assistant % is not one of its members', NEW.id, NEW.entry_assistant_id
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE CONSTRAINT TRIGGER squads_entry_is_member_trigger
AFTER INSERT OR UPDATE OF entry_assistant_id, deleted_at ON squads
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION acalys_squad_entry_is_member();

-- Existing Squads predate membership and have no members, so the deferred trigger would fire on
-- their next update and block it. They are given their entry Assistant as a first member, which
-- is what they already meant.
INSERT INTO squad_members (id, org_id, squad_id, assistant_id, member_name, position, created_at, updated_at)
SELECT
  'sqm_' || substr(md5(s.id || s.entry_assistant_id), 1, 24),
  s.org_id,
  s.id,
  s.entry_assistant_id,
  -- The Assistant's own name, which is how a handoff would address it. Taken from the
  -- Assistant row rather than invented, so nothing is inferred.
  a.name,
  0,
  now(),
  now()
FROM squads s
JOIN assistants a ON a.org_id = s.org_id AND a.id = s.entry_assistant_id
WHERE s.deleted_at IS NULL
ON CONFLICT (squad_id, assistant_id) DO NOTHING;
