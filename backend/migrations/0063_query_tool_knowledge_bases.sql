-- Query Tool -> Knowledge Base references.
--
-- This is the edge that connects the two domains, and it is deliberately NOT
-- Assistant -> Knowledge Base. Acalys already models "an Assistant can use this capability"
-- exactly once, as `assistant_tool_bindings`, and that binding is already versioned,
-- snapshotted and frozen for Call reproducibility. A second Assistant-level binding for
-- Knowledge Bases would be a parallel model of the same idea with none of that machinery,
-- and every future question -- how a version pins it, how a replay resolves it, how a draft
-- carries it -- would have to be answered twice. So the chain is:
--
--     File --> Knowledge Base --> Query Tool --> Assistant
--
-- and only the first two arrows are new.
--
-- The `tools.configuration` document carries the tool-facing presentation of each reference
-- (the name and description the model sees when choosing the tool). THIS table carries the
-- referential truth: which durable Knowledge Base rows a Query Tool actually reads, in the
-- same organization, enforced by the database rather than by whichever service last wrote
-- the JSON.

-- `tools` is keyed on `id` alone, so a reference to it cannot currently carry the
-- organization. Adding the composite is what lets the FK below prove same-organization
-- ownership instead of leaving it to a WHERE clause. Uniqueness already holds -- `id` is the
-- primary key -- so this admits every existing row unchanged.
ALTER TABLE tools ADD CONSTRAINT tools_org_id_uidx UNIQUE (org_id, id);

CREATE TABLE query_tool_knowledge_bases (
  org_id text NOT NULL,
  tool_id text NOT NULL,
  knowledge_base_id text NOT NULL,
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),

  PRIMARY KEY (tool_id, knowledge_base_id),
  CONSTRAINT query_tool_knowledge_bases_org_tool_fkey FOREIGN KEY (org_id, tool_id)
    REFERENCES tools (org_id, id) ON DELETE CASCADE,
  -- RESTRICT, not CASCADE. A Knowledge Base silently vanishing from a Query Tool would
  -- leave an Assistant with a tool that answers from nothing and no signal that anything
  -- changed; deletion has to be refused while a Tool still reads it.
  CONSTRAINT query_tool_knowledge_bases_org_kb_fkey FOREIGN KEY (org_id, knowledge_base_id)
    REFERENCES knowledge_bases (org_id, id) ON DELETE RESTRICT,

  CONSTRAINT query_tool_knowledge_bases_position_chk CHECK (position >= 0 AND position < 50)
);

CREATE UNIQUE INDEX query_tool_knowledge_bases_position_uidx
  ON query_tool_knowledge_bases (tool_id, position);
-- The lookup Knowledge Base deletion performs to report which Tools still reference it.
CREATE INDEX query_tool_knowledge_bases_org_kb_idx
  ON query_tool_knowledge_bases (org_id, knowledge_base_id, tool_id);
