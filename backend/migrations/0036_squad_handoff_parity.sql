-- Phase 3B.2: the full handoff configuration surface.
--
-- Everything here is a capability the editor can already describe but the control plane could
-- not store, so a Squad author could configure something that was silently dropped on save.
-- Forward-only: existing rows keep working, because every column added is either nullable or
-- carries a default that means exactly what the old behaviour meant.

-- ---------------------------------------------------------------------------
-- Destinations
-- ---------------------------------------------------------------------------

ALTER TABLE squad_handoff_destinations
  -- Layered configuration. Precedence is most-specific-wins: destination over member over
  -- Squad. The same member reached from "billing escalation" and from "general enquiry" can
  -- legitimately need different settings, which a member-level override cannot express.
  ADD COLUMN assistant_overrides jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN squad_overrides jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- A Squad defined inline, with no saved identity.
  ADD COLUMN transient_squad jsonb,
  -- Extra arguments a dynamic destination's routing server receives, so it can decide what
  -- the Squad author could not enumerate in advance.
  ADD COLUMN parameters jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE squad_handoff_destinations
  ADD CONSTRAINT squad_handoff_destinations_assistant_overrides_chk
    CHECK (jsonb_typeof(assistant_overrides) = 'object'),
  ADD CONSTRAINT squad_handoff_destinations_squad_overrides_chk
    CHECK (jsonb_typeof(squad_overrides) = 'object'),
  ADD CONSTRAINT squad_handoff_destinations_parameters_chk
    CHECK (jsonb_typeof(parameters) = 'object'),
  ADD CONSTRAINT squad_handoff_destinations_transient_squad_chk
    CHECK (transient_squad IS NULL OR jsonb_typeof(transient_squad) = 'object');

-- The shape constraint is replaced rather than extended: it enumerates every kind, so a new
-- kind has to be stated here or the ELSE branch refuses it. That is the property worth
-- keeping -- a destination whose columns contradict its kind must be unstorable.
ALTER TABLE squad_handoff_destinations
  DROP CONSTRAINT squad_handoff_destinations_shape_chk;

ALTER TABLE squad_handoff_destinations
  ADD CONSTRAINT squad_handoff_destinations_shape_chk CHECK (
    CASE destination_kind
      WHEN 'member' THEN
        to_member_name IS NOT NULL AND to_squad_id IS NULL AND entry_member_name IS NULL
        AND server IS NULL AND transient_squad IS NULL
      WHEN 'dynamic' THEN
        server IS NOT NULL AND jsonb_typeof(server) = 'object'
        AND to_member_name IS NULL AND to_assistant_id IS NULL
        AND to_squad_id IS NULL AND entry_member_name IS NULL AND transient_squad IS NULL
      -- entry_member_name is now OPTIONAL: omitted, the caller lands on the target Squad's own
      -- entry member, which is what that Squad's author already decided.
      WHEN 'squad' THEN
        to_squad_id IS NOT NULL
        AND to_member_name IS NULL AND to_assistant_id IS NULL AND server IS NULL
        AND transient_squad IS NULL
      WHEN 'transient-squad' THEN
        transient_squad IS NOT NULL AND jsonb_typeof(transient_squad) = 'object'
        AND to_squad_id IS NULL AND to_member_name IS NULL AND to_assistant_id IS NULL
        AND server IS NULL
      ELSE false
    END
  );

-- ---------------------------------------------------------------------------
-- Handoff tools
-- ---------------------------------------------------------------------------

ALTER TABLE squad_handoff_tools
  -- Derived variables: a name and an expression evaluated against what the call already holds.
  -- Stored as JSON because they have no identity of their own and no relationships to enforce.
  ADD COLUMN variable_aliases jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE squad_handoff_tools
  ADD CONSTRAINT squad_handoff_tools_variable_aliases_chk
    CHECK (jsonb_typeof(variable_aliases) = 'array');
