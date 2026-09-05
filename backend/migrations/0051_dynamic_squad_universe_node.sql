-- Round C.4D, Task 4: a dynamically resolved Squad becomes a Call-owned universe node.
--
-- C.4 froze every Squad a Call could reach, which is every Squad that was KNOWABLE at admission.
-- A routing server's answer is not: it does not exist until the call is already running. So a
-- dynamic response naming a Squad had no frozen node and `resolveFrozenSquad` refused it -- the
-- gap C.4 recorded as deferred.
--
-- This is deliberately NOT a return to live reads. The distinction that matters:
--
--   knowable at admission      -> resolved and frozen at admission
--   unknowable until runtime   -> resolved ONCE, under live execution authority,
--                                 frozen BEFORE the transfer, and never reread
--
-- A future reader seeing a runtime resolution here should not "fix" it: it is the first and only
-- resolution of information that did not exist earlier, not a fallback to mutable state.
ALTER TABLE call_runtime_squad_graphs DROP CONSTRAINT call_runtime_squad_graphs_origin_chk;

ALTER TABLE call_runtime_squad_graphs
  ADD CONSTRAINT call_runtime_squad_graphs_origin_chk
  CHECK (origin IN ('admitted', 'reachable', 'transient', 'dynamic'));

-- A dynamic node names a real saved Squad, so it keeps the same identity and coherence token a
-- reachable node has: squad_id set, transient_digest null, and the revision it was read at.
ALTER TABLE call_runtime_squad_graphs DROP CONSTRAINT call_runtime_squad_graphs_identity_chk;

ALTER TABLE call_runtime_squad_graphs
  ADD CONSTRAINT call_runtime_squad_graphs_identity_chk CHECK (
    (origin = 'transient' AND transient_digest IS NOT NULL AND squad_id IS NULL)
    OR (origin <> 'transient' AND squad_id IS NOT NULL AND transient_digest IS NULL)
  );
