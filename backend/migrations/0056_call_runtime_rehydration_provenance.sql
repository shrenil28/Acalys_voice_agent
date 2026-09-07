-- Legacy runtime rehydration must be gated by durable provenance, not by absence.
--
-- The dispatcher may re-resolve a queued Call's Tool versions exactly once, to recover Calls
-- created before durable runtime snapshots existed. That recovery was gated on "this queued Call
-- has no resolution row" -- an inference from ABSENCE, which is the same trap `0052` documents
-- for arrivals: a future bug that stops resolutions being written produces a modern Call with no
-- resolution, indistinguishable from a historical one, and the compatibility path then quietly
-- absorbs a live regression by re-resolving Latest for a Call that had already been admitted
-- against something else.
--
-- So eligibility becomes a durable fact on the Call, and nothing has to infer it.
--
--   legacy_rehydration_eligible = false  governed by the durable runtime-resolution contract;
--                                        permanently ineligible, whether because the Call was
--                                        created under the contract or because its one allowed
--                                        compatibility transition has already happened
--   legacy_rehydration_eligible = true   the closed historical population still eligible for
--                                        that narrowly defined transition
--
-- After this migration the eligible population may only shrink. Nothing can add to it.
--
-- ENCODING NOTE. An earlier draft used a nullable `runtime_resolution_contract integer` where
-- NULL meant eligible, which required backfilling the MAJORITY of `calls` to 1. Measured at 1M
-- rows that backfill took 18.5s and grew the table 115MB -> 188MB, and it scales linearly: past
-- roughly 6.5M Calls it crosses the migration runner's 120s `statement_timeout`, aborts, and
-- rolls back -- blocking the deploy with no in-place remedy, on the hottest table in the system.
-- Inverting the encoding so the DEFAULT covers the majority makes the same guarantee cost 220ms
-- and be independent of table size, because `ADD COLUMN ... NOT NULL DEFAULT <constant>` is
-- metadata-only on PostgreSQL 11+ and rewrites nothing.
ALTER TABLE calls
  ADD COLUMN legacy_rehydration_eligible boolean NOT NULL DEFAULT false;

-- The one-way latch AND the durable provenance of a recovery performed under this migration.
-- Set at most once, only for a Call that is still eligible, and immutable afterwards, so the
-- recovery cannot run twice and cannot be replayed into a second re-resolution.
ALTER TABLE calls ADD COLUMN runtime_rehydrated_at timestamptz;

COMMENT ON COLUMN calls.legacy_rehydration_eligible IS
  'true = a pre-durable-snapshot Call still eligible for ONE compatibility re-resolution. false = governed by the durable runtime-resolution contract and permanently ineligible. The true population is closed by this migration and may only shrink.';
COMMENT ON COLUMN calls.runtime_rehydrated_at IS
  'When the one-time legacy Tool re-resolution ran UNDER 0056+. Write-once, eligible Calls only. NULL does not prove a Call was never rehydrated: recoveries performed before this column existed are evidenced by the LEGACY_CALL_RUNTIME_REHYDRATED warning on their resolution instead.';

-- The backfill marks only what is PROVABLY still eligible, and it is the small side.
--
-- Schema history, not current code:
--   0011  calls, including status 'scheduled' and the schedule window
--   0013  call_runtime_resolutions
--
-- Owning a resolution proves a Call reached the durable-snapshot world, but NOT that it was born
-- there: the legacy rehydration path itself writes one. Both populations exist today -- Calls
-- created under the contract, and pre-0013 Calls already recovered by an earlier admission --
-- and for BOTH the required behaviour is identical: never (re-)rehydrate. Leaving them at the
-- default `false` is exactly right, and it retroactively extends the one-way latch to recoveries
-- that ran before the latch existed.
--
-- Those already-recovered Calls keep `runtime_rehydrated_at` NULL. Their real recovery timestamp
-- is not recoverable from anything this migration can read, and synthesising one -- `now()`, or
-- the resolution's `resolved_at` -- would fabricate provenance for an event that happened at an
-- unknown earlier time. Their historical evidence is the LEGACY_CALL_RUNTIME_REHYDRATED warning
-- already on their resolution, which is preserved untouched; `false` is what prohibits a second
-- recovery. The latch timestamp is therefore COMPLETE ONLY for recoveries performed under 0056
-- and later, and must never be read as "this Call was never rehydrated".
--
-- Terminal Calls are excluded because they never dispatch again, so their eligibility is
-- unreachable; this is also what keeps the write set to in-flight work rather than all history.
--
-- Scheduled Calls ARE eligible here, and deliberately so. Scheduling predates resolutions by two
-- migrations, so a pre-0013 scheduled Call is genuinely legacy and claiming otherwise would
-- assert unproven history. It is also harmless: a Call with status 'scheduled' is routed by the
-- dispatcher to the scheduled branch, which resolves fresh and never consults the rehydration
-- path, and that branch transitions the Call to queued only in the same transaction that writes
-- its resolution. There is no path by which a scheduled Call becomes a queued Call with no
-- resolution.
UPDATE calls SET legacy_rehydration_eligible = true
WHERE status <> 'ended'
  AND NOT EXISTS (SELECT 1 FROM call_runtime_resolutions r WHERE r.call_id = calls.id);

CREATE INDEX calls_legacy_rehydration_eligible_idx
  ON calls(org_id, id)
  WHERE legacy_rehydration_eligible;

-- `NOT NULL DEFAULT false` already closes the population against omission AND against an
-- explicit NULL, which is stronger than the nullable encoding could be. What remains is a writer
-- passing an explicit `true`, which would mint a brand-new legacy-eligible Call and reopen the
-- recovery path this migration exists to close. A Call cannot be born rehydrated either.
CREATE OR REPLACE FUNCTION enforce_call_rehydration_population_closed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.legacy_rehydration_eligible THEN
    RAISE EXCEPTION 'a Call created after migration 0056 cannot be legacy-rehydration eligible' USING ERRCODE = '23514';
  END IF;
  IF NEW.runtime_rehydrated_at IS NOT NULL THEN
    RAISE EXCEPTION 'a Call cannot be created already rehydrated' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER calls_rehydration_population_closed_trigger
BEFORE INSERT ON calls
FOR EACH ROW EXECUTE FUNCTION enforce_call_rehydration_population_closed();

-- Both columns are one-way. Eligibility is a durable historical fact and may never be edited;
-- the latch may be set once, only on a still-eligible Call, and never cleared. Without this,
-- "ineligible" could be flipped back by a stray UPDATE and the recovery path would reopen for a
-- Call that must never enter it.
CREATE OR REPLACE FUNCTION enforce_call_runtime_rehydration_provenance() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.legacy_rehydration_eligible IS DISTINCT FROM OLD.legacy_rehydration_eligible THEN
    RAISE EXCEPTION 'legacy rehydration eligibility is immutable' USING ERRCODE = '23514';
  END IF;

  IF NEW.runtime_rehydrated_at IS DISTINCT FROM OLD.runtime_rehydrated_at THEN
    IF OLD.runtime_rehydrated_at IS NOT NULL THEN
      RAISE EXCEPTION 'legacy runtime rehydration has already run for this Call and cannot run again' USING ERRCODE = '23514';
    END IF;
    IF NEW.runtime_rehydrated_at IS NULL THEN
      RAISE EXCEPTION 'legacy runtime rehydration provenance cannot be cleared' USING ERRCODE = '23514';
    END IF;
    IF NOT NEW.legacy_rehydration_eligible THEN
      RAISE EXCEPTION 'only a Call still eligible for legacy rehydration may be rehydrated' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER calls_runtime_rehydration_provenance_trigger
BEFORE UPDATE OF legacy_rehydration_eligible, runtime_rehydrated_at ON calls
FOR EACH ROW EXECUTE FUNCTION enforce_call_runtime_rehydration_provenance();

-- The rehydration warning is a claim about how a resolution came to exist, so the database
-- CROSS-VALIDATES it against durable provenance on the Call rather than trusting the writer.
-- This is not "unforgeable": the application role owns these tables and can execute arbitrary
-- SQL. What it guarantees is that the two records cannot disagree, and that an ineligible Call
-- can never be made to carry the claim.
--
-- A focused trigger rather than another copy of `validate_call_runtime_resolution`: that
-- function is long, and maintaining a third transcription of it to add one check is how the
-- copies start disagreeing.
CREATE OR REPLACE FUNCTION enforce_call_runtime_rehydration_warning() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  rehydrated timestamptz;
  eligible boolean;
BEGIN
  -- `jsonb_array_elements` raises on a non-array, and this trigger must not assume the main
  -- validator ran first: it may be disabled, or trigger order may change. A malformed value is
  -- not this trigger's to reject -- it simply carries no rehydration claim.
  IF jsonb_typeof(NEW.warnings) <> 'array' THEN
    RETURN NEW;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(NEW.warnings) w
    WHERE w ->> 'code' = 'LEGACY_CALL_RUNTIME_REHYDRATED'
  ) THEN
    RETURN NEW;
  END IF;

  SELECT runtime_rehydrated_at, legacy_rehydration_eligible
    INTO rehydrated, eligible
  FROM calls WHERE id = NEW.call_id;

  IF NOT eligible THEN
    RAISE EXCEPTION 'a Call ineligible for legacy rehydration cannot be marked rehydrated' USING ERRCODE = '23514';
  END IF;
  IF rehydrated IS NULL THEN
    RAISE EXCEPTION 'rehydration provenance must be recorded on the Call before its resolution claims it' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER call_runtime_resolutions_rehydration_warning_trigger
BEFORE INSERT ON call_runtime_resolutions
FOR EACH ROW EXECUTE FUNCTION enforce_call_runtime_rehydration_warning();
