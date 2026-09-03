-- Round C.4 -- the frozen Squad universe a Call may actually enter.
--
-- `call_runtime_resolutions` freezes the Squad a Call was ADMITTED to, and nothing else. A Call
-- that hands off into another Squad mid-conversation therefore resolved that Squad from LIVE
-- control-plane storage, which broke the one rule every other part of runtime resolution keeps:
-- a Call runs the configuration it was admitted with. Editing or deleting the destination Squad
-- mid-call changed what the caller was talking to, and after the Call ended nothing could
-- reconstruct what it had actually run -- which is why Round 4D.2 fails closed when a Call's
-- final member came from a Squad entered mid-call.
--
-- One row per (Call, Squad) rather than one growing JSON blob on the resolution: the closure is
-- a graph, org isolation is enforceable as a real foreign key, and a Squad entered later can be
-- inserted without rewriting frozen state.
--
-- What is frozen here is the RESOLUTION INPUT -- the layers and identities -- never a
-- pre-resolved effective member. Precedence lives in exactly one place (the canonical resolver),
-- and baking its output into immutable rows would turn every future precedence correction into a
-- historical-compatibility problem.
CREATE TABLE call_runtime_squad_graphs (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  call_id text NOT NULL REFERENCES calls (id) ON DELETE CASCADE,
  squad_id text NOT NULL,

  -- How this Squad became part of the Call's universe. `admitted` is the Squad the Call started
  -- in; `reachable` is one found by walking handoff destinations at admission.
  origin text NOT NULL,

  -- The frozen layers. `members` carries each member's base version identity and its own
  -- assistantOverrides; `members_overrides` is the Squad-wide layer. Both are inputs to the
  -- canonical resolver, not its output.
  entry_member_name text NOT NULL,
  members_overrides jsonb NOT NULL DEFAULT '{}'::jsonb,
  variables jsonb NOT NULL DEFAULT '[]'::jsonb,
  policy jsonb NOT NULL DEFAULT '{}'::jsonb,
  members jsonb NOT NULL DEFAULT '[]'::jsonb,

  -- The COHERENCE TOKEN, and the reason this universe can be trusted as one point in time.
  --
  -- The application runs at READ COMMITTED, so "inside one transaction" does NOT mean "one
  -- database snapshot": each statement sees a newer committed state, and a closure spanning
  -- several reads could otherwise commit Squad A as it was before an edit alongside Squad B as
  -- it was after one. Every Squad in the closure is therefore read FOR SHARE -- which blocks
  -- every writer, since all of them bump `squads.revision` under that same row lock -- and its
  -- revision is recorded here and re-verified before commit. A universe whose stored revisions
  -- match the live ones is, by construction, a real state the control plane actually had.
  squad_revision integer NOT NULL,

  frozen_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT call_runtime_squad_graphs_origin_chk CHECK (origin IN ('admitted', 'reachable')),
  CONSTRAINT call_runtime_squad_graphs_revision_chk CHECK (squad_revision >= 1),
  CONSTRAINT call_runtime_squad_graphs_overrides_object_chk CHECK (jsonb_typeof(members_overrides) = 'object'),
  CONSTRAINT call_runtime_squad_graphs_variables_array_chk CHECK (jsonb_typeof(variables) = 'array'),
  CONSTRAINT call_runtime_squad_graphs_policy_object_chk CHECK (jsonb_typeof(policy) = 'object'),
  -- A Squad in the universe with no members cannot answer a handoff, so an empty one is a
  -- half-written universe rather than a legal state.
  CONSTRAINT call_runtime_squad_graphs_members_chk CHECK (
    jsonb_typeof(members) = 'array' AND jsonb_array_length(members) > 0
  )
);

-- One frozen graph per Squad per Call. A second freeze of the same Squad is a bug, not an update.
CREATE UNIQUE INDEX call_runtime_squad_graphs_call_squad_uidx
  ON call_runtime_squad_graphs (call_id, squad_id);
CREATE INDEX call_runtime_squad_graphs_org_call_idx
  ON call_runtime_squad_graphs (org_id, call_id);

-- Org-scoped through the Squad itself, so a universe can never contain another organization's
-- Squad even through direct SQL. RESTRICT rather than CASCADE, matching
-- `call_runtime_resolutions`: deleting a Squad must not erase what a Call actually ran on.
ALTER TABLE call_runtime_squad_graphs
  ADD CONSTRAINT call_runtime_squad_graphs_squad_org_fk
    FOREIGN KEY (org_id, squad_id) REFERENCES squads (org_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT;

-- The Call must belong to the same organization as the graph row, so a cross-org pairing is
-- unrepresentable rather than merely unwritten by the current code.
ALTER TABLE call_runtime_squad_graphs
  ADD CONSTRAINT call_runtime_squad_graphs_call_org_fk
    FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id)
    ON UPDATE RESTRICT ON DELETE CASCADE;

-- Frozen means frozen. The whole value of this table is that a later edit cannot reach it, so
-- the only legal operations are INSERT and read.
CREATE OR REPLACE FUNCTION reject_call_runtime_squad_graph_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'a frozen Call Squad graph is immutable' USING ERRCODE = '23514';
END $$;

CREATE TRIGGER call_runtime_squad_graphs_no_update_trigger
BEFORE UPDATE ON call_runtime_squad_graphs
FOR EACH ROW EXECUTE FUNCTION reject_call_runtime_squad_graph_mutation();

CREATE TRIGGER call_runtime_squad_graphs_no_delete_trigger
BEFORE DELETE ON call_runtime_squad_graphs
FOR EACH ROW EXECUTE FUNCTION reject_call_dispatch_history_delete();
