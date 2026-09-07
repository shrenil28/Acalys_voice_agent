-- Assistant -> Knowledge Base bindings (control plane only).
--
-- This is CURRENT Assistant configuration. It is deliberately not written into
-- `assistant_versions` snapshots by this slice: a snapshot that stored only a Knowledge
-- Base id would be a mutable reference wearing an immutable snapshot's clothes, and
-- replaying a Call through it would retrieve against whatever the Knowledge Base contains
-- later rather than what it contained then. The later runtime-retrieval slice must freeze
-- the resolved retrieval identity -- (knowledge_base_id, revision, model_key, index_version,
-- and each member file's processing_version) -- into its own Call-scoped snapshot, exactly
-- as the frozen Squad universe does. See docs/FILES_KB_IMPLEMENTATION_LEDGER.md.

CREATE TABLE assistant_knowledge_bases (
  org_id text NOT NULL,
  assistant_id text NOT NULL,
  knowledge_base_id text NOT NULL,
  position integer NOT NULL DEFAULT 0,
  created_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),

  PRIMARY KEY (assistant_id, knowledge_base_id),
  -- Both composite. An Assistant cannot be bound to another organization's Knowledge Base
  -- even by direct SQL, and ON DELETE CASCADE keeps a deleted Knowledge Base from leaving
  -- an Assistant pointing at nothing.
  FOREIGN KEY (org_id, assistant_id) REFERENCES assistants (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, knowledge_base_id) REFERENCES knowledge_bases (org_id, id) ON DELETE CASCADE,

  CONSTRAINT assistant_knowledge_bases_position_chk CHECK (position >= 0 AND position < 100)
);

CREATE UNIQUE INDEX assistant_knowledge_bases_position_uidx
  ON assistant_knowledge_bases (assistant_id, position);
CREATE INDEX assistant_knowledge_bases_org_kb_idx
  ON assistant_knowledge_bases (org_id, knowledge_base_id, assistant_id);
