-- Phase 3B.2: freeze the whole Squad a Call was admitted with, not just its entry member.
--
-- A Squad Call already froze the entry Assistant's version. The rest of the graph was left to
-- be read later, which means a Squad edited mid-call could change who the caller is routed to
-- halfway through -- and a historical Call could never be explained, because the members it
-- actually used were no longer recoverable.
--
-- These columns are written once, inside the same insert as the rest of the resolution. The
-- table's existing immutability trigger already refuses UPDATE, so what is recorded here is
-- what the Call ran, permanently.

ALTER TABLE call_runtime_resolutions
  -- Null for an Assistant Call. Set for a Squad Call, alongside the entry member that answered.
  ADD COLUMN squad_id text,
  ADD COLUMN squad_entry_member_name text,
  -- Every admitted member: its name, its Assistant, and the exact published version frozen for
  -- it. Stored as JSON rather than a child table because it is immutable history with no
  -- identity of its own and nothing to enforce beyond what admission already proved.
  ADD COLUMN squad_members jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE call_runtime_resolutions
  ADD CONSTRAINT call_runtime_resolutions_squad_members_chk
    CHECK (jsonb_typeof(squad_members) = 'array'),
  -- A Squad resolution is all three fields or none of them. Half of one would describe a Call
  -- whose routing cannot be reconstructed, which is the failure this column set exists to stop.
  ADD CONSTRAINT call_runtime_resolutions_squad_shape_chk CHECK (
    (squad_id IS NULL AND squad_entry_member_name IS NULL AND jsonb_array_length(squad_members) = 0)
    OR (squad_id IS NOT NULL AND squad_entry_member_name IS NOT NULL AND jsonb_array_length(squad_members) > 0)
  );

-- Org-scoped, so a resolution can never name another organization's Squad even through direct
-- SQL. RESTRICT rather than CASCADE: deleting a Squad must not erase the history of the Calls
-- that ran on it.
ALTER TABLE call_runtime_resolutions
  ADD CONSTRAINT call_runtime_resolutions_squad_org_fk
    FOREIGN KEY (org_id, squad_id) REFERENCES squads (org_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT;
