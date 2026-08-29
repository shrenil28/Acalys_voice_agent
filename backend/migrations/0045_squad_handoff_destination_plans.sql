-- Per-destination context engineering and variable extraction.
--
-- Both plans already existed on the handoff TOOL, which is the right place for "how this tool
-- always hands off". It is the wrong place for the case the editor draws every day: one tool
-- wired to several assistants, where the slice of conversation and the values worth carrying
-- differ per destination. Expressing that with one plan per tool forces an author to split a
-- tool per destination, which changes the name the model calls and the messages it speaks.
--
-- Forward-only and non-destructive. Both columns are NULLABLE, and NULL means exactly what
-- every existing row means today: inherit the tool's plan. An empty object is deliberately a
-- different thing -- a destination that decided to carry nothing -- so the two must not be
-- collapsed into a defaulted '{}'.

ALTER TABLE squad_handoff_destinations
  ADD COLUMN context_engineering_plan jsonb,
  ADD COLUMN variable_extraction_plan jsonb;

ALTER TABLE squad_handoff_destinations
  ADD CONSTRAINT squad_handoff_destinations_context_plan_chk
    CHECK (context_engineering_plan IS NULL OR jsonb_typeof(context_engineering_plan) = 'object'),
  ADD CONSTRAINT squad_handoff_destinations_extraction_plan_chk
    CHECK (variable_extraction_plan IS NULL OR jsonb_typeof(variable_extraction_plan) = 'object');

COMMENT ON COLUMN squad_handoff_destinations.context_engineering_plan IS
  'Most-specific-wins over the handoff tool''s plan. NULL inherits; {} is an explicit empty plan.';
COMMENT ON COLUMN squad_handoff_destinations.variable_extraction_plan IS
  'Most-specific-wins over the handoff tool''s plan. NULL inherits; {} extracts nothing.';
