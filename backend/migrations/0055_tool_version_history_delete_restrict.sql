-- Version history must survive an attempt to hard-delete its parent Tool.
--
-- `tool_versions.tool_id` and `tool_version_http_headers.tool_id` were ON DELETE CASCADE. No
-- application path can fire that cascade -- `ToolService.remove` only sets `deleted_at`, and it
-- refuses outright while any Assistant or draft still binds the Tool -- but a `DELETE FROM tools`
-- typed at a psql prompt would silently take the entire immutable history with it.
--
-- That history is not the Tool's own bookkeeping. It is audit and runtime provenance:
-- `call_runtime_resolutions` names the exact `toolVersionId` that executed for a Call, and
-- Assistant version snapshots pin specific version ids. Cascading it away would leave those
-- records pointing at nothing, and the question "which configuration actually ran on that call"
-- would become permanently unanswerable. A destructive operator action should fail loudly
-- instead.
--
-- RESTRICT rather than NO ACTION so the check cannot be deferred to end-of-transaction and
-- accidentally interleave with other work; the delete is refused at the statement.
--
-- Deliberately NOT changed: `tool_http_headers` (live materialized configuration),
-- `tool_drafts` and `tool_draft_http_headers` (per-user working copies). Those are current
-- state rather than history, they are replaced wholesale on publish, and they SHOULD disappear
-- with a Tool that is genuinely being removed.
--
-- A Tool that was never published has no version rows, so this does not make an unpublished
-- Tool undeletable: there is simply no history to protect.
--
-- Constraint names are looked up rather than assumed. These were created inline, so PostgreSQL
-- generated them, and hardcoding a generated name is how a migration passes locally and fails
-- against a database built by a different path.

DO $$
DECLARE
  target record;
BEGIN
  FOR target IN
    SELECT c.conname, c.conrelid::regclass::text AS child_table
    FROM pg_constraint c
    WHERE c.contype = 'f'
      AND c.confrelid = 'tools'::regclass
      AND c.conrelid IN ('tool_versions'::regclass, 'tool_version_http_headers'::regclass)
      AND c.confdeltype = 'c'   -- 'c' = CASCADE; already-RESTRICT constraints are left alone
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', target.child_table, target.conname);
    EXECUTE format(
      'ALTER TABLE %s ADD CONSTRAINT %I FOREIGN KEY (tool_id) REFERENCES tools(id) ON DELETE RESTRICT',
      target.child_table, target.conname);
  END LOOP;
END $$;

-- Fail the migration rather than report success if either constraint is not now RESTRICT.
-- A silently-skipped loop would leave history cascadable while the ledger claims otherwise.
DO $$
DECLARE
  unprotected text;
BEGIN
  SELECT string_agg(format('%s.%s', c.conrelid::regclass::text, c.conname), ', ')
    INTO unprotected
  FROM pg_constraint c
  WHERE c.contype = 'f'
    AND c.confrelid = 'tools'::regclass
    AND c.conrelid IN ('tool_versions'::regclass, 'tool_version_http_headers'::regclass)
    AND c.confdeltype <> 'r';   -- 'r' = RESTRICT

  IF unprotected IS NOT NULL THEN
    RAISE EXCEPTION 'tool version history is still deletable through: %', unprotected;
  END IF;
END $$;
