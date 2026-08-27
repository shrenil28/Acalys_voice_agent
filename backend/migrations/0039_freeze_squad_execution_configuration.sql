-- Round 3 adversarial hardening: a Squad Call must never re-read mutable execution config.
--
-- 0038 froze identities, versions and handoff topology. Member/Squad overrides, inline member
-- definitions and policy were still read from the current Squad when a worker started. An edit
-- or soft-delete after admission could therefore alter or break the admitted Call.

ALTER TABLE call_runtime_resolutions
  ADD COLUMN squad_overrides jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN squad_policy jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE call_runtime_resolutions
  ADD CONSTRAINT call_runtime_resolutions_squad_overrides_object_chk
    CHECK (jsonb_typeof(squad_overrides) = 'object'),
  ADD CONSTRAINT call_runtime_resolutions_squad_policy_object_chk
    CHECK (jsonb_typeof(squad_policy) = 'object');

COMMENT ON COLUMN call_runtime_resolutions.squad_members IS
  'Immutable admitted members including versions, topology, per-member overrides and transient definitions';
COMMENT ON COLUMN call_runtime_resolutions.squad_overrides IS
  'Immutable Squad-wide overrides captured at Call admission';
COMMENT ON COLUMN call_runtime_resolutions.squad_policy IS
  'Immutable Squad handoff policy captured at Call admission';

-- The original composite FK proved the entry identity at Call insertion, but continued to
-- reference the Squad's mutable entry forever. Once one historical Call existed, reordering a
-- Squad so a different member became first failed with ON UPDATE RESTRICT. Preserve the same
-- direct-SQL admission guarantee as a trigger without coupling history to future Squad edits.
ALTER TABLE calls DROP CONSTRAINT IF EXISTS calls_squad_entry_identity_fk;

CREATE OR REPLACE FUNCTION enforce_call_squad_entry_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.target_kind = 'squad' AND NOT EXISTS (
    SELECT 1 FROM squads s
    WHERE s.org_id = NEW.org_id
      AND s.id = NEW.squad_id
      AND s.entry_assistant_id = NEW.assistant_id
      AND s.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Call Squad target does not match an active organization-scoped entry Assistant'
      USING ERRCODE = '23503', CONSTRAINT = 'calls_squad_entry_identity_fk';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS calls_squad_entry_identity_guard_trigger ON calls;
CREATE TRIGGER calls_squad_entry_identity_guard_trigger
BEFORE INSERT ON calls
FOR EACH ROW EXECUTE FUNCTION enforce_call_squad_entry_identity();
