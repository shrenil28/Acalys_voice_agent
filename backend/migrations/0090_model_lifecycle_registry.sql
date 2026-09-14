-- ---------------------------------------------------------------------------
-- Model layer M2H -- an authoritative model lifecycle registry
-- ---------------------------------------------------------------------------
--
-- Owner decision (14 September 2026): a model is refused as RETIRED only on authoritative
-- evidence -- published provider data, or an audited operator override -- never inferred from its
-- absence in the catalogue or from a provider error. Unknown lifecycle never blocks.
--
-- One append-only table. The CURRENT state of a (kind, provider, model) is its newest record that
-- has taken effect; no record means `unknown`. A correction is a new record, never an edit, so the
-- table is its own audit trail: who recorded what, when, from which source, and why.
--
-- Global rather than per organization: a provider retires a model for everyone. That is also why
-- this is not `audit_events`, which is organization-scoped.
--
-- No customer API writes here. The writers are the operator CLI (src/bin/model-lifecycle.ts) and
-- migrations.

CREATE TABLE model_lifecycle_records (
  id text PRIMARY KEY,
  kind text NOT NULL,
  provider_key text NOT NULL,
  model_id text NOT NULL,
  state text NOT NULL,
  -- When the state takes effect per its source. A retirement dated in the future is recorded now
  -- and refuses nothing until that moment.
  effective_at timestamptz NOT NULL,
  replacement_model_id text,
  source_kind text NOT NULL,
  -- A provider notice URL, or an operator ticket reference. Required either way: a lifecycle claim
  -- with nothing to check it against is exactly what this table exists to refuse.
  source_reference text NOT NULL,
  reason text,
  recorded_by text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),

  -- The provider must be one the catalogue knows for this kind.
  CONSTRAINT model_lifecycle_records_provider_fk
    FOREIGN KEY (kind, provider_key) REFERENCES provider_catalog_entries (kind, provider_key),
  CONSTRAINT model_lifecycle_records_kind_check CHECK (kind IN ('model', 'transcriber', 'voice')),
  CONSTRAINT model_lifecycle_records_state_check CHECK (state IN ('active', 'deprecated', 'retired', 'unknown')),
  CONSTRAINT model_lifecycle_records_source_kind_check CHECK (source_kind IN ('provider', 'operator')),
  CONSTRAINT model_lifecycle_records_model_id_check CHECK (length(btrim(model_id)) BETWEEN 1 AND 200),
  CONSTRAINT model_lifecycle_records_source_reference_check CHECK (length(btrim(source_reference)) BETWEEN 1 AND 2048),
  CONSTRAINT model_lifecycle_records_recorded_by_check CHECK (length(btrim(recorded_by)) BETWEEN 1 AND 200),
  -- An operator override must say why.
  CONSTRAINT model_lifecycle_records_operator_reason_check
    CHECK (source_kind <> 'operator' OR length(btrim(coalesce(reason, ''))) BETWEEN 1 AND 2000),
  -- Provider data must point at the provider's own publication.
  CONSTRAINT model_lifecycle_records_provider_reference_check
    CHECK (source_kind <> 'provider' OR source_reference LIKE 'https://%'),
  -- A replacement only means something for a model being wound down, and never names itself.
  CONSTRAINT model_lifecycle_records_replacement_check
    CHECK (replacement_model_id IS NULL OR (
      state IN ('deprecated', 'retired')
      AND replacement_model_id <> model_id
      AND length(btrim(replacement_model_id)) BETWEEN 1 AND 200
    ))
);

CREATE INDEX model_lifecycle_records_lookup_idx
  ON model_lifecycle_records (kind, provider_key, model_id, recorded_at DESC, id DESC);

-- Append-only, at the same strength as other audit truth: a record cannot be edited or removed.
CREATE OR REPLACE FUNCTION enforce_model_lifecycle_record_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'model lifecycle records are immutable; record a correction instead' USING ERRCODE = '23514';
  END IF;
  RAISE EXCEPTION 'model lifecycle records cannot be deleted; record a correction instead' USING ERRCODE = '23514';
END $$;

CREATE TRIGGER model_lifecycle_records_immutable_trigger
BEFORE UPDATE OR DELETE ON model_lifecycle_records
FOR EACH ROW EXECUTE FUNCTION enforce_model_lifecycle_record_immutable();
