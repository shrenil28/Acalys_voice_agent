-- T7 slice 1: one named lifecycle for every phone number.
--
-- A number's state was spread over five columns (registration_status, carrier_provisioning_status,
-- deleted_at, deletion_requested_at, deprovisioned_at) and nothing named it. Worse, a release that
-- could not finish left its reason only on a dead-letter job: the number vanished from every list
-- while its carrier still pointed at Acalys and every caller was rejected.
--
-- The lifecycle is a GENERATED column over the row's own columns, so it cannot drift from them
-- and there is no second writer to forget. Transitions are recorded by a trigger into a durable
-- history table that the telephony worker relays into the outbox and audit log through the one
-- typed event writer, so every write site is covered whether or not it ran in a transaction.

ALTER TABLE phone_numbers
  -- The last teardown attempt's closed failure code, while the release is unfinished. Acalys'
  -- own vocabulary (never carrier text), cleared in the statement that completes the release.
  ADD COLUMN release_failure_code text,
  -- Whether the durable job will try again by itself. False is a release that needs a person:
  -- the job dead-lettered and nothing retries it until the owner fixes the cause and asks.
  ADD COLUMN release_failure_retryable boolean,
  ADD CONSTRAINT phone_numbers_release_failure_chk CHECK (
    (release_failure_code IS NULL AND release_failure_retryable IS NULL)
    OR (
      release_failure_code ~ '^[a-z0-9_]{1,64}$'
      AND release_failure_retryable IS NOT NULL
      AND deletion_requested_at IS NOT NULL
      AND deprovisioned_at IS NULL
    )
  );

-- Order matters: deletion outranks carrier status, because removal writes carrier `pending`
-- while teardown runs, and that number is being released, not connected.
ALTER TABLE phone_numbers
  ADD COLUMN lifecycle text GENERATED ALWAYS AS (
    CASE
      WHEN deprovisioned_at IS NOT NULL THEN 'released'
      -- Deleted before durable teardown existed (migration 0102); nothing is left to undo.
      WHEN deleted_at IS NOT NULL AND deletion_requested_at IS NULL THEN 'released'
      WHEN deletion_requested_at IS NOT NULL AND release_failure_retryable = false THEN 'release_blocked'
      WHEN deletion_requested_at IS NOT NULL THEN 'releasing'
      WHEN registration_status = 'legacy' THEN 'unmanaged'
      WHEN carrier_provisioning_status = 'ready' THEN 'active'
      WHEN carrier_provisioning_status = 'requires_setup' THEN 'action_required'
      WHEN carrier_provisioning_status = 'failed' THEN 'failing'
      ELSE 'connecting'
    END
  ) STORED;

CREATE INDEX phone_numbers_org_lifecycle_idx ON phone_numbers (org_id, lifecycle, id DESC);

COMMENT ON COLUMN phone_numbers.lifecycle IS
  'Derived, closed lifecycle: connecting, active, action_required, failing, releasing, release_blocked, released, unmanaged. Generated from the row; never written.';
COMMENT ON COLUMN phone_numbers.release_failure_code IS
  'Closed Acalys code of the last unfinished teardown attempt; NULL once released or while no attempt has failed.';

CREATE TABLE phone_number_lifecycle_transitions (
  id bigserial PRIMARY KEY,
  org_id text NOT NULL,
  phone_number_id text NOT NULL,
  from_state text,
  to_state text NOT NULL,
  code text,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  relayed_at timestamptz,
  CONSTRAINT phone_number_lifecycle_transitions_number_fk
    FOREIGN KEY (org_id, phone_number_id) REFERENCES phone_numbers (org_id, id)
    ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT phone_number_lifecycle_transitions_states_chk CHECK (
    to_state IN ('connecting', 'active', 'action_required', 'failing', 'releasing',
                 'release_blocked', 'released', 'unmanaged')
    AND (from_state IS NULL OR from_state IN ('connecting', 'active', 'action_required', 'failing',
                 'releasing', 'release_blocked', 'released', 'unmanaged'))
    AND from_state IS DISTINCT FROM to_state
  ),
  CONSTRAINT phone_number_lifecycle_transitions_code_chk CHECK (code IS NULL OR code ~ '^[a-z0-9_]{1,64}$'),
  CONSTRAINT phone_number_lifecycle_transitions_relay_chk CHECK (relayed_at IS NULL OR relayed_at >= occurred_at)
);

CREATE INDEX phone_number_lifecycle_transitions_unrelayed_idx
  ON phone_number_lifecycle_transitions (id) WHERE relayed_at IS NULL;
CREATE INDEX phone_number_lifecycle_transitions_number_idx
  ON phone_number_lifecycle_transitions (org_id, phone_number_id, id DESC);

COMMENT ON TABLE phone_number_lifecycle_transitions IS
  'Every lifecycle change of a phone number, written by trigger. The telephony worker relays unrelayed rows into the outbox and audit log.';

CREATE FUNCTION record_phone_number_lifecycle_transition() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  previous text := CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.lifecycle END;
BEGIN
  IF previous IS NOT DISTINCT FROM NEW.lifecycle THEN
    RETURN NULL;
  END IF;
  INSERT INTO phone_number_lifecycle_transitions (org_id, phone_number_id, from_state, to_state, code)
  VALUES (NEW.org_id, NEW.id, previous, NEW.lifecycle, CASE
    WHEN NEW.lifecycle IN ('releasing', 'release_blocked') THEN NEW.release_failure_code
    WHEN NEW.lifecycle IN ('action_required', 'failing')
      AND NEW.carrier_failure_code ~ '^[a-z0-9_]{1,64}$' THEN NEW.carrier_failure_code
    ELSE NULL
  END);
  RETURN NULL;
END;
$$;

CREATE TRIGGER phone_number_lifecycle_transition_trigger
AFTER INSERT OR UPDATE ON phone_numbers
FOR EACH ROW EXECUTE FUNCTION record_phone_number_lifecycle_transition();

-- `released` is terminal and a release only finishes. The existing guards already forbid
-- restoring a deletion or rewriting its intent; this states the lifecycle rule itself, so a
-- future column change cannot reopen it unnoticed.
CREATE FUNCTION guard_phone_number_lifecycle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.lifecycle = 'released' AND NEW.lifecycle <> 'released' THEN
    RAISE EXCEPTION 'A released phone number cannot change lifecycle' USING ERRCODE = '23514';
  END IF;
  IF OLD.lifecycle IN ('releasing', 'release_blocked')
     AND NEW.lifecycle NOT IN ('releasing', 'release_blocked', 'released') THEN
    RAISE EXCEPTION 'A phone number being released can only finish releasing' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER phone_number_lifecycle_guard
AFTER UPDATE ON phone_numbers
FOR EACH ROW EXECUTE FUNCTION guard_phone_number_lifecycle();
