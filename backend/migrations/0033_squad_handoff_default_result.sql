-- Phase 3B.1: what a handoff tool returns when the runtime supplies nothing of its own.
--
-- A column rather than another key inside one of the plan objects: it is a single scalar with
-- no structure, it is bounded, and folding it into `rejection_plan` or
-- `context_engineering_plan` would put it under a name that does not describe it -- which is
-- how a field ends up unfindable a year later.
--
-- Forward-only and safe on a populated table: NOT NULL is satisfied by the DEFAULT, so
-- existing tools take the empty string, which is exactly what "no override configured" has
-- always meant for them.
ALTER TABLE squad_handoff_tools
  ADD COLUMN default_result_message text NOT NULL DEFAULT '';

ALTER TABLE squad_handoff_tools
  ADD CONSTRAINT squad_handoff_tools_default_result_length_chk
  CHECK (char_length(default_result_message) <= 4000);
