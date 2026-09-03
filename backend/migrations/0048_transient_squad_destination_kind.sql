-- A transient-Squad handoff destination could never be stored.
--
-- Migration 0032 created `squad_handoff_destinations_kind_chk` allowing only 'member', 'dynamic'
-- and 'squad'. Migration 0036 then added the `transient_squad` column, its own type check, and a
-- `WHEN 'transient-squad'` branch inside `squad_handoff_destinations_shape_chk` -- but never
-- widened the kind check. Since 0036 the schema has carried a shape rule for a kind the kind
-- check forbids: a permanently dead branch.
--
-- Everything above the database advertises the capability. The public and dashboard schemas
-- accept `kind: "transient-squad"`, the Drizzle column type includes it, `HandoffPolicy` has an
-- `allowTransientSquads` flag, and the runtime implements `resolveTransientSquad` with its own
-- validation and nesting bounds. Only the write failed -- with an opaque 500, because a check
-- violation is not a validation error the API layer knows how to explain.
--
-- Found while investigating why a transient-Squad fixture could not be created for a Round C.4
-- artifact-history test. The fixture was correct; the capability was unreachable.
ALTER TABLE squad_handoff_destinations
  DROP CONSTRAINT IF EXISTS squad_handoff_destinations_kind_chk;

ALTER TABLE squad_handoff_destinations
  ADD CONSTRAINT squad_handoff_destinations_kind_chk
    CHECK (destination_kind IN ('member', 'dynamic', 'squad', 'transient-squad'));
