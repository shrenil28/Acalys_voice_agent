-- Finalized call variables and Squad declarations frozen at admission.
ALTER TABLE calls
  ADD COLUMN artifact_variable_values jsonb,
  ADD COLUMN artifact_variable_provenance jsonb;

ALTER TABLE calls
  ADD CONSTRAINT calls_artifact_variable_values_chk
    CHECK (artifact_variable_values IS NULL OR jsonb_typeof(artifact_variable_values) = 'object'),
  ADD CONSTRAINT calls_artifact_variable_provenance_chk
    CHECK (artifact_variable_provenance IS NULL OR jsonb_typeof(artifact_variable_provenance) = 'object');

ALTER TABLE call_runtime_resolutions
  ADD COLUMN squad_variables jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD CONSTRAINT call_runtime_resolutions_squad_variables_chk
    CHECK (jsonb_typeof(squad_variables) = 'array');

ALTER TABLE squad_handoff_tools
  ADD COLUMN function_parameters jsonb NOT NULL
    DEFAULT '{"type":"object","properties":{},"additionalProperties":false}'::jsonb,
  ADD CONSTRAINT squad_handoff_tools_function_parameters_chk
    CHECK (jsonb_typeof(function_parameters) = 'object');

COMMENT ON COLUMN calls.artifact_variable_values IS
  'Final shared runtime variable bag. Dynamic clock values are intentionally excluded.';
COMMENT ON COLUMN calls.artifact_variable_provenance IS
  'Internal per-path source/trust sequence; never emitted into customer log payloads.';
COMMENT ON COLUMN call_runtime_resolutions.squad_variables IS
  'Squad variable declarations frozen when the Call is admitted.';
COMMENT ON COLUMN squad_handoff_tools.function_parameters IS
  'JSON Schema advertised for handoff arguments; accepted values merge into the shared variable bag.';
