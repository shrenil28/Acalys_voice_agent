-- Phase 1B.2.2: preserve the worker-reported failure separately from the effective
-- retry/dead-letter outcome, and make both replayable after later attempts become active.

ALTER TABLE call_dispatch_attempts
  ADD COLUMN reported_failure_code text,
  ADD COLUMN reported_failure_message text,
  ADD COLUMN reported_retryable boolean,
  ADD COLUMN failure_cause text,
  ADD COLUMN retry_next_eligible_at timestamptz;

-- A lease token identifies one attempt for the lifetime of its job, not merely while that
-- attempt is active. This supports exact reportFailure replay by (job, token hash) after a later
-- attempt has replaced active_attempt_id.
CREATE UNIQUE INDEX call_dispatch_attempts_job_lease_token_uidx
  ON call_dispatch_attempts(job_id, lease_token_hash)
  WHERE lease_token_hash IS NOT NULL;

-- Backfill retry eligibility from the transactional outbox. reportFailure and recoverExpired
-- wrote these events atomically with the old attempt/job outcome. Prefer the rolling job value
-- while this remains the current retry; otherwise retain the per-attempt event timestamp.
UPDATE call_dispatch_attempts attempt
SET retry_next_eligible_at = COALESCE(
  (
    SELECT job.next_eligible_at
    FROM call_dispatch_jobs job
    WHERE job.id = attempt.job_id
      AND job.active_attempt_id = attempt.id
      AND job.state = 'retry_wait'
  ),
  (
    SELECT (outbox.payload ->> 'nextEligibleAt')::timestamptz
    FROM outbox_events outbox
    WHERE outbox.event_type IN ('call.dispatch.retry_scheduled', 'call.dispatch.lease_expired')
      AND outbox.payload ->> 'attemptId' = attempt.id
      AND outbox.payload ? 'nextEligibleAt'
    ORDER BY outbox.created_at DESC, outbox.id DESC
    LIMIT 1
  )
)
WHERE attempt.failure_code IS NOT NULL
  AND attempt.completed_at IS NOT NULL
  AND attempt.state IN ('retry_wait', 'expired', 'cancelled')
  AND COALESCE(
    (
      SELECT job.next_eligible_at
      FROM call_dispatch_jobs job
      WHERE job.id = attempt.job_id
        AND job.active_attempt_id = attempt.id
        AND job.state = 'retry_wait'
    ),
    (
      SELECT (outbox.payload ->> 'nextEligibleAt')::timestamptz
      FROM outbox_events outbox
      WHERE outbox.event_type IN ('call.dispatch.retry_scheduled', 'call.dispatch.lease_expired')
        AND outbox.payload ->> 'attemptId' = attempt.id
        AND outbox.payload ? 'nextEligibleAt'
      ORDER BY outbox.created_at DESC, outbox.id DESC
      LIMIT 1
    )
  ) IS NOT NULL;

-- Before this split, a worker report stored only the effective fields. Recover the exact code and
-- message when the released capacity lease proves reportFailure committed it. Historical terminal
-- rows did not retain the reported retryable bit; false records their effective legacy decision
-- without pretending that an unavailable max-attempt/schedule input can be reconstructed.
UPDATE call_dispatch_attempts attempt
SET reported_failure_code = CASE WHEN lease.release_reason LIKE 'failure:%' THEN attempt.failure_code ELSE NULL END,
    reported_failure_message = CASE WHEN lease.release_reason LIKE 'failure:%' THEN attempt.failure_message ELSE NULL END,
    reported_retryable = CASE
      WHEN lease.release_reason NOT LIKE 'failure:%' THEN NULL
      WHEN attempt.state IN ('retry_wait', 'expired', 'cancelled') THEN true
      ELSE false
    END,
    failure_cause = CASE
      WHEN lease.release_reason LIKE 'failure:%' THEN 'legacy_worker_reported'
      WHEN attempt.failure_code = 'schedule_window_expired' THEN 'schedule_window_expired'
      WHEN lease.release_reason = 'lease_expired' THEN 'lease_expired'
      ELSE 'admission_failure'
    END
FROM call_dispatch_jobs job
JOIN call_concurrency_leases lease ON lease.job_id = job.id
WHERE job.id = attempt.job_id
  AND lease.attempt_id = attempt.id
  AND attempt.failure_code IS NOT NULL
  AND attempt.failure_message IS NOT NULL
  AND attempt.completed_at IS NOT NULL;

UPDATE call_dispatch_attempts
SET failure_cause = 'admission_failure'
WHERE failure_code IS NOT NULL
  AND failure_message IS NOT NULL
  AND completed_at IS NOT NULL
  AND failure_cause IS NULL;

ALTER TABLE call_dispatch_attempts
  ADD CONSTRAINT call_dispatch_attempts_reported_failure_code_chk
    CHECK (reported_failure_code IS NULL OR length(reported_failure_code) BETWEEN 1 AND 128),
  ADD CONSTRAINT call_dispatch_attempts_reported_failure_message_chk
    CHECK (reported_failure_message IS NULL OR length(reported_failure_message) <= 1000),
  ADD CONSTRAINT call_dispatch_attempts_failure_cause_chk
    CHECK (
      failure_cause IS NULL
      OR failure_cause IN (
        'worker_retryable',
        'worker_non_retryable',
        'max_attempts_exhausted',
        'schedule_window_expired',
        'worker_lease_expired',
        'runtime_resolution_failure',
        'legacy_worker_reported',
        'lease_expired',
        'admission_failure'
      )
    ),
  ADD CONSTRAINT call_dispatch_attempts_reported_failure_tuple_chk
    CHECK (
      (reported_failure_code IS NULL AND reported_failure_message IS NULL AND reported_retryable IS NULL)
      OR
      (reported_failure_code IS NOT NULL AND reported_failure_message IS NOT NULL AND reported_retryable IS NOT NULL)
    ),
  ADD CONSTRAINT call_dispatch_attempts_failure_outcome_shape_chk
    CHECK (
      (
        state IN ('leased', 'dispatched', 'completed')
        AND failure_code IS NULL
        AND failure_message IS NULL
        AND reported_failure_code IS NULL
        AND reported_failure_message IS NULL
        AND reported_retryable IS NULL
        AND failure_cause IS NULL
        AND retry_next_eligible_at IS NULL
      )
      OR (
        state IN ('retry_wait', 'expired')
        AND failure_code IS NOT NULL
        AND failure_message IS NOT NULL
        AND completed_at IS NOT NULL
        AND failure_cause IS NOT NULL
        AND retry_next_eligible_at > completed_at
        AND (reported_retryable IS NULL OR reported_retryable = true)
      )
      OR (
        state = 'dead_letter'
        AND failure_code IS NOT NULL
        AND failure_message IS NOT NULL
        AND completed_at IS NOT NULL
        AND failure_cause IS NOT NULL
        AND retry_next_eligible_at IS NULL
      )
      OR (
        state = 'cancelled'
        AND (
          (
            failure_code IS NULL
            AND failure_message IS NULL
            AND reported_failure_code IS NULL
            AND reported_failure_message IS NULL
            AND reported_retryable IS NULL
            AND failure_cause IS NULL
            AND retry_next_eligible_at IS NULL
          )
          OR (
            failure_code IS NOT NULL
            AND failure_message IS NOT NULL
            AND completed_at IS NOT NULL
            AND failure_cause IS NOT NULL
            AND retry_next_eligible_at > completed_at
            AND (reported_retryable IS NULL OR reported_retryable = true)
          )
        )
      )
    );

CREATE OR REPLACE FUNCTION enforce_dispatch_attempt_failure_authority() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- retry_wait may later become cancelled, but the complete reported/effective outcome tuple is
  -- permanently owned by the attempt and remains available for token-hash replay.
  IF OLD.state = 'retry_wait' AND NEW.state = 'cancelled' AND NOT EXISTS (
    SELECT 1 FROM call_dispatch_jobs job
    WHERE job.id = OLD.job_id
      AND job.active_attempt_id = OLD.id
      AND job.state = 'retry_wait'
  ) THEN
    RAISE EXCEPTION 'only the current retry attempt may be cancelled' USING ERRCODE = '23514';
  END IF;

  IF OLD.failure_code IS NOT NULL AND (
    NEW.failure_code IS DISTINCT FROM OLD.failure_code
    OR NEW.failure_message IS DISTINCT FROM OLD.failure_message
    OR NEW.reported_failure_code IS DISTINCT FROM OLD.reported_failure_code
    OR NEW.reported_failure_message IS DISTINCT FROM OLD.reported_failure_message
    OR NEW.reported_retryable IS DISTINCT FROM OLD.reported_retryable
    OR NEW.failure_cause IS DISTINCT FROM OLD.failure_cause
    OR NEW.retry_next_eligible_at IS DISTINCT FROM OLD.retry_next_eligible_at
    OR NEW.completed_at IS DISTINCT FROM OLD.completed_at
  ) THEN
    RAISE EXCEPTION 'committed dispatch attempt failure report and outcome are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER call_dispatch_attempts_failure_authority_trigger
BEFORE UPDATE OF state, failure_code, failure_message, reported_failure_code,
  reported_failure_message, reported_retryable, failure_cause,
  retry_next_eligible_at, completed_at ON call_dispatch_attempts
FOR EACH ROW EXECUTE FUNCTION enforce_dispatch_attempt_failure_authority();

CREATE OR REPLACE FUNCTION enforce_dispatch_job_retry_authority() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- While a retry outcome is current, direct SQL cannot move eligibility or rewrite its effective
  -- summary. A valid next claim consumes it and clears only the rolling job summary.
  IF OLD.state = 'retry_wait' AND NEW.state = 'retry_wait' AND (
    NEW.active_attempt_id IS DISTINCT FROM OLD.active_attempt_id
    OR NEW.next_eligible_at IS DISTINCT FROM OLD.next_eligible_at
    OR NEW.last_failure_code IS DISTINCT FROM OLD.last_failure_code
    OR NEW.last_failure_message IS DISTINCT FROM OLD.last_failure_message
  ) THEN
    RAISE EXCEPTION 'committed dispatch retry outcome is immutable until the next claim' USING ERRCODE = '23514';
  END IF;

  IF OLD.state = 'retry_wait' AND NEW.state = 'leased' AND (
    NEW.next_eligible_at IS DISTINCT FROM OLD.next_eligible_at
    OR NEW.last_failure_code IS NOT NULL
    OR NEW.last_failure_message IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'claim may consume but cannot rewrite the committed retry outcome' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER call_dispatch_jobs_retry_authority_trigger
BEFORE UPDATE OF state, active_attempt_id, next_eligible_at, last_failure_code, last_failure_message
ON call_dispatch_jobs
FOR EACH ROW EXECUTE FUNCTION enforce_dispatch_job_retry_authority();

-- reportFailure and recoverExpired update attempt and job in separate statements. Validate only
-- their final transaction state so no legitimate intermediate state is exposed as an invariant.
CREATE OR REPLACE FUNCTION enforce_dispatch_failure_commit_consistency() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_job_id text;
DECLARE job_row call_dispatch_jobs%ROWTYPE;
DECLARE attempt_row call_dispatch_attempts%ROWTYPE;
DECLARE active_capacity integer;
BEGIN
  IF TG_TABLE_NAME = 'call_dispatch_jobs' THEN target_job_id := NEW.id;
  ELSE target_job_id := NEW.job_id;
  END IF;

  SELECT * INTO job_row FROM call_dispatch_jobs WHERE id = target_job_id;
  IF job_row.id IS NULL OR job_row.active_attempt_id IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO attempt_row FROM call_dispatch_attempts WHERE id = job_row.active_attempt_id;
  IF attempt_row.id IS NULL OR job_row.state NOT IN ('retry_wait', 'dead_letter') THEN RETURN NULL; END IF;

  SELECT count(*)::integer INTO active_capacity
  FROM call_concurrency_leases
  WHERE attempt_id = attempt_row.id AND released_at IS NULL;

  IF attempt_row.job_id IS DISTINCT FROM job_row.id
    OR attempt_row.org_id IS DISTINCT FROM job_row.org_id
    OR attempt_row.call_id IS DISTINCT FROM job_row.call_id
    OR attempt_row.sequence IS DISTINCT FROM job_row.attempt_count
    OR attempt_row.failure_code IS NULL
    OR attempt_row.failure_message IS NULL
    OR attempt_row.failure_cause IS NULL
    OR attempt_row.completed_at IS NULL
    OR job_row.last_failure_code IS DISTINCT FROM attempt_row.failure_code
    OR job_row.last_failure_message IS DISTINCT FROM attempt_row.failure_message
    OR active_capacity <> 0
  THEN
    RAISE EXCEPTION 'dispatch failure outcome must exactly match released attempt/job authority' USING ERRCODE = '23514';
  END IF;

  IF job_row.state = 'retry_wait' AND NOT (
    attempt_row.state IN ('retry_wait', 'expired')
    AND attempt_row.retry_next_eligible_at IS NOT DISTINCT FROM job_row.next_eligible_at
    AND attempt_row.retry_next_eligible_at > attempt_row.completed_at
    AND attempt_row.sequence < job_row.max_attempts
    AND job_row.dead_lettered_at IS NULL
  ) THEN
    RAISE EXCEPTION 'retry-wait job must match one non-exhausted attempt retry outcome' USING ERRCODE = '23514';
  ELSIF job_row.state = 'dead_letter' AND NOT (
    attempt_row.state = 'dead_letter'
    AND attempt_row.retry_next_eligible_at IS NULL
    AND job_row.dead_lettered_at IS NOT DISTINCT FROM attempt_row.completed_at
  ) THEN
    RAISE EXCEPTION 'dead-letter job must match one terminal attempt outcome' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER call_dispatch_attempts_failure_commit_consistency_trigger
AFTER INSERT OR UPDATE OF state, failure_code, failure_message, reported_failure_code,
  reported_failure_message, reported_retryable, failure_cause,
  retry_next_eligible_at, completed_at ON call_dispatch_attempts
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION enforce_dispatch_failure_commit_consistency();

CREATE CONSTRAINT TRIGGER call_dispatch_jobs_failure_commit_consistency_trigger
AFTER INSERT OR UPDATE OF state, active_attempt_id, next_eligible_at, last_failure_code,
  last_failure_message, dead_lettered_at, max_attempts ON call_dispatch_jobs
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION enforce_dispatch_failure_commit_consistency();
