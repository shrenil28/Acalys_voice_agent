-- Phase 1B.1: minimal persisted Squad identity required for historical Call ownership/filtering.
-- This deliberately does not implement Squad orchestration/runtime. A saved Squad points at the
-- authoritative entry Assistant that the existing Call runtime materializes into calls.assistant_id.

CREATE UNIQUE INDEX IF NOT EXISTS assistants_org_id_id_uidx
  ON assistants (org_id, id);

CREATE TABLE IF NOT EXISTS squads (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  entry_assistant_id text NOT NULL,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT squads_name_length_chk CHECK (char_length(trim(name)) BETWEEN 1 AND 120),
  CONSTRAINT squads_entry_assistant_org_fk
    FOREIGN KEY (org_id, entry_assistant_id)
    REFERENCES assistants(org_id, id)
    ON UPDATE RESTRICT
    ON DELETE RESTRICT,
  CONSTRAINT squads_org_id_id_entry_uidx UNIQUE (org_id, id, entry_assistant_id)
);

CREATE INDEX IF NOT EXISTS squads_org_created_idx
  ON squads (org_id, created_at);
CREATE INDEX IF NOT EXISTS squads_org_entry_assistant_idx
  ON squads (org_id, entry_assistant_id);
CREATE INDEX IF NOT EXISTS squads_org_active_name_idx
  ON squads (org_id, name)
  WHERE deleted_at IS NULL;

ALTER TABLE calls
  ADD COLUMN IF NOT EXISTS target_kind text NOT NULL DEFAULT 'assistant',
  ADD COLUMN IF NOT EXISTS squad_id text;

ALTER TABLE calls
  DROP CONSTRAINT IF EXISTS calls_target_identity_chk;
ALTER TABLE calls
  ADD CONSTRAINT calls_target_identity_chk CHECK (
    (target_kind = 'assistant' AND squad_id IS NULL)
    OR
    (target_kind = 'squad' AND squad_id IS NOT NULL)
  );

ALTER TABLE calls
  DROP CONSTRAINT IF EXISTS calls_squad_entry_identity_fk;
ALTER TABLE calls
  ADD CONSTRAINT calls_squad_entry_identity_fk
    FOREIGN KEY (org_id, squad_id, assistant_id)
    REFERENCES squads(org_id, id, entry_assistant_id)
    ON UPDATE RESTRICT
    ON DELETE RESTRICT;

-- 0011 made the original request fields immutable before Squad targeting existed. These two
-- columns are equally part of the historical request identity. Keep this as an AFTER trigger so
-- malformed writes still surface their native CHECK/FK diagnostics first; a structurally valid
-- reassignment is then rejected and the statement is rolled back.
CREATE OR REPLACE FUNCTION enforce_call_target_identity_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.target_kind IS DISTINCT FROM OLD.target_kind
    OR NEW.squad_id IS DISTINCT FROM OLD.squad_id
  THEN
    RAISE EXCEPTION 'call request identity is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS calls_target_identity_immutable_trigger ON calls;
CREATE TRIGGER calls_target_identity_immutable_trigger
AFTER UPDATE OF target_kind, squad_id ON calls
FOR EACH ROW EXECUTE FUNCTION enforce_call_target_identity_immutable();

CREATE INDEX IF NOT EXISTS calls_org_squad_created_idx
  ON calls (org_id, squad_id, created_at)
  WHERE squad_id IS NOT NULL;

COMMENT ON COLUMN calls.target_kind IS
  'Authoritative primary target kind. assistant means assistant_id is the target; squad means squad_id is the target and assistant_id is its materialized entry Assistant.';
COMMENT ON COLUMN calls.squad_id IS
  'Historical saved Squad identity for Squad-targeted Calls. Preserved across soft deletion.';
