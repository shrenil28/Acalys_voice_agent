-- Round 4D.1, part 1: the Squad generation stamp on durable artifact messages.
--
-- A single scalar sequence cutoff cannot say which member's segment a message belongs to. The
-- outgoing member's farewell line is committed AFTER its handoff's context projection has
-- already run, so "sequence > boundary" would attribute that farewell to the ARRIVING member,
-- which never heard it. The generation is stamped at commit time instead, from the session's
-- own handoff counter, so every message carries the segment it was actually spoken in.

ALTER TABLE call_artifact_messages
  ADD COLUMN handoff_generation integer NOT NULL DEFAULT 0;

ALTER TABLE call_artifact_messages
  ADD CONSTRAINT call_artifact_messages_generation_chk
    CHECK (handoff_generation BETWEEN 0 AND 1000);

CREATE INDEX call_artifact_messages_generation_idx
  ON call_artifact_messages (org_id, call_id, handoff_generation, sequence);

-- The composite-FK target that the context-membership table needs.
--
-- `UNIQUE (org_id, id)` already exists, but a referencing row keyed only on the organization
-- could name a message from a DIFFERENT Call in the same organization and still satisfy every
-- constraint. Adding the Call to the tuple is what makes cross-Call context membership
-- unrepresentable rather than merely rejected by application code.
ALTER TABLE call_artifact_messages
  ADD CONSTRAINT call_artifact_messages_org_call_id_uidx UNIQUE (org_id, call_id, id);

COMMENT ON COLUMN call_artifact_messages.handoff_generation IS
  'Which Squad member segment committed this message. 0 before any handoff; incremented at each applied transfer. Historical rows default to 0, which is correct: they predate Squad handoffs in this substrate.';
