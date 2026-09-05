-- Round C.4D, Task 3B.1: a transient Squad becomes an ordinary frozen universe node.
--
-- Until now an inline Squad definition was parsed at HANDOFF time, which made it the one piece of
-- runtime configuration still read and interpreted live. C.4's rule is that the runtime resolves
-- only from frozen state, and an inline definition is knowable at admission like any other
-- statically configured destination -- so it is frozen there, and the runtime reads it back the
-- same way it reads a saved Squad.
--
-- The node key is the canonical digest of the declared definition (C.4D 3A). Two definitions that
-- differ in any semantic way are different nodes; the same definition encountered twice in one
-- admission is one node.
--
-- That key is a UNIVERSE NODE identity, never a handoff identity. Which invocation entered it is
-- the arrival's operation id, and conflating the two would make repeated visits to one transient
-- Squad indistinguishable -- exactly the ambiguity this round removes.
ALTER TABLE call_runtime_squad_graphs DROP CONSTRAINT call_runtime_squad_graphs_origin_chk;

ALTER TABLE call_runtime_squad_graphs
  ADD CONSTRAINT call_runtime_squad_graphs_origin_chk
  CHECK (origin IN ('admitted', 'reachable', 'transient'));

-- A transient node has no `squads` row to reference, and the composite foreign key on
-- (org_id, squad_id) is what would otherwise reject it. Dropping that key to make room would
-- weaken the guarantee for every SAVED node, so the key column is split instead:
--
--   saved / reachable   squad_id set, transient_digest null  -- foreign key applies
--   transient           squad_id null, transient_digest set  -- nothing to reference
--
-- MATCH SIMPLE means a null squad_id satisfies the composite key without checking it, so saved
-- nodes keep exactly the integrity they had.
ALTER TABLE call_runtime_squad_graphs ALTER COLUMN squad_id DROP NOT NULL;
ALTER TABLE call_runtime_squad_graphs ADD COLUMN transient_digest text;

-- Exactly one identity, and it must agree with the origin. Without this a row could claim to be
-- transient while pointing at a saved Squad, and the universe would describe two different things
-- depending on which column a reader trusted.
ALTER TABLE call_runtime_squad_graphs
  ADD CONSTRAINT call_runtime_squad_graphs_identity_chk CHECK (
    (origin = 'transient' AND transient_digest IS NOT NULL AND squad_id IS NULL)
    OR (origin <> 'transient' AND squad_id IS NOT NULL AND transient_digest IS NULL)
  );

-- One frozen node per declared definition per Call, the same guarantee squad_id already has.
CREATE UNIQUE INDEX call_runtime_squad_graphs_transient_uidx
  ON call_runtime_squad_graphs (call_id, transient_digest) WHERE transient_digest IS NOT NULL;

-- `squad_revision` is the coherence token proving a saved Squad had not changed between being
-- read and being frozen. A transient node has no control-plane row to be a revision OF, so the
-- column is null for one -- which is a truthful absence rather than a placeholder like 0 that
-- would look like a real revision to any later reader.
ALTER TABLE call_runtime_squad_graphs ALTER COLUMN squad_revision DROP NOT NULL;

ALTER TABLE call_runtime_squad_graphs DROP CONSTRAINT call_runtime_squad_graphs_revision_chk;

ALTER TABLE call_runtime_squad_graphs
  ADD CONSTRAINT call_runtime_squad_graphs_revision_chk CHECK (
    (origin = 'transient' AND squad_revision IS NULL)
    OR (origin <> 'transient' AND squad_revision >= 1)
  );
