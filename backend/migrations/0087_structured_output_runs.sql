-- Post-call structured-output execution: scheduling, revision pinning, and the runs themselves.
--
-- Three tables, and the smallest set that makes the guarantees real:
--
--   call_structured_output_analyses   one per Call. The exactly-once scheduling record.
--   call_structured_output_pins       which REVISION of each saved output this Call runs.
--   structured_output_runs            one unit of work, and its authoritative result.
--
-- ## Why scheduling is a row rather than work
--
-- A Call's terminal transaction must commit promptly: a caller has hung up, and billing,
-- webhooks and the dashboard all wait on that commit. Expanding an extraction plan means
-- resolving the final active Squad member, reading its frozen version and walking the
-- conversation -- none of which belongs in that transaction.
--
-- So the terminal transaction writes ONE row, in the same transaction, and a worker does the
-- rest. `call_id` is the primary key, so duplicate terminal events -- a carrier callback racing
-- the runtime, a retried transaction, a reconciliation sweep -- insert nothing the second time.
-- That is the whole of "schedule exactly once", and it is enforced by the database rather than
-- by a check in application code that two workers could both pass.
--
-- ## Why runs are their own claimable work rather than durable_jobs
--
-- `durable_jobs` claims strictly oldest-first across the whole deployment. One organization
-- ending 1,000 calls with 20 outputs each would put 20,000 jobs at the head of that queue and
-- every other organization would wait behind them. Extraction is the first workload where that
-- is fatal rather than merely unfair, so runs carry their own lease columns -- the same shape
-- durable_jobs uses, deliberately -- and are claimed round-robin across organizations.
-- The retry/backoff arithmetic is imported from durable_jobs rather than reimplemented.

-- The composite target every foreign key below resolves against -- `calls (org_id, id)` -- already
-- exists as the `calls_org_id_uidx` constraint added by migration 0040 for the recording
-- artifacts, so nothing is created here. It is what makes a child row naming a Call have to name
-- that Call's organization too, so a cross-tenant reference is unrepresentable rather than
-- merely checked in application code.

CREATE TABLE call_structured_output_analyses (
  -- The Call IS the identity. One analysis per Call, enforced by the primary key.
  call_id text PRIMARY KEY REFERENCES calls(id) ON DELETE CASCADE,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'expanding', 'expanded', 'failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 100),
  next_eligible_at timestamptz NOT NULL DEFAULT now(),
  worker_id text,
  lease_token_hash text,
  lease_expires_at timestamptz,
  /** How many runs the expansion produced. 0 is a legitimate answer: no outputs were planned. */
  planned_run_count integer,
  failure_code text CHECK (failure_code IS NULL OR char_length(failure_code) <= 128),
  failure_message text CHECK (failure_message IS NULL OR char_length(failure_message) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,

  CONSTRAINT call_structured_output_analyses_lease_shape_chk CHECK (
    (state = 'expanding' AND worker_id IS NOT NULL AND lease_token_hash IS NOT NULL AND lease_expires_at IS NOT NULL)
    OR
    (state <> 'expanding' AND worker_id IS NULL AND lease_token_hash IS NULL AND lease_expires_at IS NULL)
  ),
  CONSTRAINT call_structured_output_analyses_terminal_shape_chk CHECK (
    (state IN ('expanded', 'failed')) = (completed_at IS NOT NULL)
  ),
  CONSTRAINT call_structured_output_analyses_expanded_count_chk CHECK (
    state <> 'expanded' OR planned_run_count IS NOT NULL
  ),
  CONSTRAINT call_structured_output_analyses_org_fk FOREIGN KEY (org_id, call_id)
    REFERENCES calls(org_id, id) ON DELETE CASCADE
);

CREATE INDEX call_structured_output_analyses_claim_idx
  ON call_structured_output_analyses(next_eligible_at, call_id)
  WHERE state = 'pending';
CREATE INDEX call_structured_output_analyses_lease_recovery_idx
  ON call_structured_output_analyses(lease_expires_at)
  WHERE state = 'expanding';

-- ---------------------------------------------------------------------------------------
-- Revision pinning
--
-- The reproducibility invariant: a Call admitted while an output meant X must still be
-- explained by X, even if an operator edits it to Y before the Call ends. Saved outputs are
-- referenced by the Assistant version, so the version alone does not answer "which definition".
-- This does, and it is written at admission -- the same moment every other executable decision
-- about a Call is frozen.
-- ---------------------------------------------------------------------------------------

CREATE TABLE call_structured_output_pins (
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  call_id text NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  structured_output_id text NOT NULL REFERENCES structured_outputs(id) ON DELETE RESTRICT,
  -- RESTRICT: the revision a historical Call ran can never be collected while the Call exists.
  revision_id text NOT NULL REFERENCES structured_output_revisions(id) ON DELETE RESTRICT,
  /**
   * Where the pin came from. `admission` is the normal path. `call_end` is the honest record
   * for an output that entered the Call's universe after admission -- a dynamically routed
   * Squad node -- where the earliest possible pin is when the Call ends.
   */
  source text NOT NULL DEFAULT 'admission' CHECK (source IN ('admission', 'call_end')),
  pinned_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT call_structured_output_pins_pk PRIMARY KEY (call_id, structured_output_id),
  CONSTRAINT call_structured_output_pins_call_org_fk FOREIGN KEY (org_id, call_id)
    REFERENCES calls(org_id, id) ON DELETE CASCADE,
  CONSTRAINT call_structured_output_pins_output_org_fk FOREIGN KEY (org_id, structured_output_id)
    REFERENCES structured_outputs(org_id, id) ON DELETE RESTRICT,
  CONSTRAINT call_structured_output_pins_revision_org_fk FOREIGN KEY (org_id, revision_id)
    REFERENCES structured_output_revisions(org_id, id) ON DELETE RESTRICT
);

CREATE INDEX call_structured_output_pins_org_call_idx
  ON call_structured_output_pins(org_id, call_id);

-- A pin is a historical fact. Nothing may change which definition a Call ran.
CREATE OR REPLACE FUNCTION enforce_structured_output_pin_immutability() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'a structured output pin is immutable: it records which definition a call ran'
    USING ERRCODE = '23514';
END $$;

CREATE TRIGGER call_structured_output_pins_immutable_trigger
BEFORE UPDATE ON call_structured_output_pins
FOR EACH ROW EXECUTE FUNCTION enforce_structured_output_pin_immutability();

-- ---------------------------------------------------------------------------------------
-- Runs
-- ---------------------------------------------------------------------------------------

CREATE TABLE structured_output_runs (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  call_id text NOT NULL REFERENCES calls(id) ON DELETE CASCADE,

  /** NULL for an inline output, which has no saved resource. */
  structured_output_id text REFERENCES structured_outputs(id) ON DELETE RESTRICT,
  /** Exactly what ran. RESTRICT, so a result can always be explained. */
  revision_id text NOT NULL REFERENCES structured_output_revisions(id) ON DELETE RESTRICT,

  /**
   * The key this result occupies on the Call artifact: the saved output's id, or
   * `inline:<name>` for an inline one.
   *
   * Inline outputs are keyed by NAME rather than by revision, so editing an inline definition
   * keeps its results under one key across calls instead of scattering them as the definition
   * evolves -- which is what a consumer reading `artifact.structuredOutputs.booking_made`
   * actually needs.
   */
  plan_key text NOT NULL CHECK (char_length(plan_key) BETWEEN 1 AND 200),

  /**
   * Why this run exists. `automatic` is the one the Call schedules for itself and the one
   * uniqueness applies to; a manual rerun is deliberate NEW processing and may legitimately
   * happen many times.
   */
  origin text NOT NULL CHECK (origin IN ('automatic', 'manual_rerun', 'preview', 'simulation')),

  state text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued', 'running', 'succeeded', 'skipped', 'failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 20),
  next_eligible_at timestamptz NOT NULL DEFAULT now(),
  worker_id text,
  lease_token_hash text,
  lease_expires_at timestamptz,

  /** Frozen presentation identity, so a result reads correctly after a rename or a delete. */
  output_name text NOT NULL CHECK (char_length(output_name) BETWEEN 1 AND 40),
  output_type text NOT NULL CHECK (output_type IN ('ai', 'regex')),

  /**
   * The extracted value, as `{"value": <extracted>}`.
   *
   * Wrapped for two reasons. JSON `null` is a legitimate answer -- "the conversation did not
   * establish this" -- and must stay distinguishable from SQL NULL, which means no value is
   * stored at all. And a BARE JSON scalar is ambiguous in transit: a string result round-trips
   * through the driver as `"8899"` -> 8899, silently changing an order number into an integer.
   * An object envelope is unambiguous at every layer.
   */
  result jsonb CHECK (result IS NULL OR (jsonb_typeof(result) = 'object' AND result ? 'value')),
  /**
   * Whether the value was persisted. False with a succeeded state is the compliance case: the
   * extraction ran and was delivered, and storage was deliberately declined.
   */
  result_stored boolean NOT NULL DEFAULT false,
  result_suppressed_reason text CHECK (result_suppressed_reason IS NULL OR result_suppressed_reason IN ('compliance_mode')),

  /** The first unmet condition, for a skip. Customer configuration only -- never call content. */
  skipped_condition jsonb,

  /** A CLASSIFIED code from a closed taxonomy. Never a provider's response body. */
  failure_code text CHECK (failure_code IS NULL OR char_length(failure_code) <= 64),
  failure_message text CHECK (failure_message IS NULL OR char_length(failure_message) <= 1000),

  /** What actually executed, so the API never reports a model that did not run. */
  provider text CHECK (provider IS NULL OR char_length(provider) <= 64),
  model text CHECK (model IS NULL OR char_length(model) <= 100),
  prompt_tokens integer CHECK (prompt_tokens IS NULL OR prompt_tokens >= 0),
  completion_tokens integer CHECK (completion_tokens IS NULL OR completion_tokens >= 0),
  cached_prompt_tokens integer CHECK (cached_prompt_tokens IS NULL OR cached_prompt_tokens >= 0),
  /** Whether the conversation had to be truncated to fit. Evidence, not a silent shortening. */
  context_truncated boolean NOT NULL DEFAULT false,

  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT structured_output_runs_lease_shape_chk CHECK (
    (state = 'running' AND worker_id IS NOT NULL AND lease_token_hash IS NOT NULL AND lease_expires_at IS NOT NULL)
    OR
    (state <> 'running' AND worker_id IS NULL AND lease_token_hash IS NULL AND lease_expires_at IS NULL)
  ),
  CONSTRAINT structured_output_runs_terminal_shape_chk CHECK (
    (state IN ('succeeded', 'skipped', 'failed')) = (completed_at IS NOT NULL)
  ),
  -- A skip is the customer's configuration working; it names the condition and nothing else.
  CONSTRAINT structured_output_runs_skipped_shape_chk CHECK (
    (state = 'skipped') = (skipped_condition IS NOT NULL)
  ),
  -- A skipped run made no extraction, so it can never carry a value or a model cost.
  CONSTRAINT structured_output_runs_skipped_is_costless_chk CHECK (
    state <> 'skipped' OR (result IS NULL AND result_stored = false AND prompt_tokens IS NULL AND completion_tokens IS NULL)
  ),
  CONSTRAINT structured_output_runs_failed_shape_chk CHECK (
    (state = 'failed') = (failure_code IS NOT NULL)
  ),
  -- A value exists only where an extraction succeeded and storage was permitted.
  CONSTRAINT structured_output_runs_result_shape_chk CHECK (
    (result IS NULL AND result_stored = false) OR (state = 'succeeded' AND result_stored = true)
  ),
  CONSTRAINT structured_output_runs_suppression_shape_chk CHECK (
    result_suppressed_reason IS NULL OR (state = 'succeeded' AND result_stored = false)
  ),
  -- A regex extraction makes no model call, so it must never report model usage.
  CONSTRAINT structured_output_runs_regex_is_modelless_chk CHECK (
    output_type <> 'regex' OR (provider IS NULL AND model IS NULL AND prompt_tokens IS NULL AND completion_tokens IS NULL)
  ),
  -- A preview never persists a value: that is the entire difference between preview and rerun.
  CONSTRAINT structured_output_runs_preview_is_transient_chk CHECK (
    origin <> 'preview' OR (result IS NULL AND result_stored = false)
  ),

  CONSTRAINT structured_output_runs_call_org_fk FOREIGN KEY (org_id, call_id)
    REFERENCES calls(org_id, id) ON DELETE CASCADE,
  CONSTRAINT structured_output_runs_output_org_fk FOREIGN KEY (org_id, structured_output_id)
    REFERENCES structured_outputs(org_id, id) ON DELETE RESTRICT,
  CONSTRAINT structured_output_runs_revision_org_fk FOREIGN KEY (org_id, revision_id)
    REFERENCES structured_output_revisions(org_id, id) ON DELETE RESTRICT
);

/**
 * At most ONE automatic run per (Call, plan entry).
 *
 * This is what makes the logical result exactly-once. External model execution cannot be: a
 * worker that dies after the provider answered and before it committed will run the provider
 * again. What converges is the DATABASE, and this index is why -- the retry updates the same
 * row it claimed, and a second scheduling attempt inserts nothing.
 *
 * Manual reruns and previews are deliberately outside it: a rerun is new processing that a
 * customer asked for, and refusing the second one would make the endpoint work exactly once.
 */
CREATE UNIQUE INDEX structured_output_runs_automatic_uidx
  ON structured_output_runs(call_id, plan_key)
  WHERE origin = 'automatic';

/** The claim path: eligible runs, oldest first within each organization. */
CREATE INDEX structured_output_runs_claim_idx
  ON structured_output_runs(org_id, next_eligible_at, created_at, id)
  WHERE state = 'queued';
CREATE INDEX structured_output_runs_lease_recovery_idx
  ON structured_output_runs(lease_expires_at)
  WHERE state = 'running';
/** Reading a Call's results: the Call artifact projection, and the Call log UI. */
CREATE INDEX structured_output_runs_call_idx
  ON structured_output_runs(org_id, call_id, created_at, id);
/** "What has this definition produced", for a definition's own history. */
CREATE INDEX structured_output_runs_output_idx
  ON structured_output_runs(org_id, structured_output_id, created_at DESC)
  WHERE structured_output_id IS NOT NULL;

CREATE OR REPLACE FUNCTION enforce_structured_output_run_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.id IS DISTINCT FROM NEW.id
    OR OLD.org_id IS DISTINCT FROM NEW.org_id
    OR OLD.call_id IS DISTINCT FROM NEW.call_id
    OR OLD.revision_id IS DISTINCT FROM NEW.revision_id
    OR OLD.plan_key IS DISTINCT FROM NEW.plan_key
    OR OLD.origin IS DISTINCT FROM NEW.origin
    OR OLD.created_at IS DISTINCT FROM NEW.created_at
  THEN
    RAISE EXCEPTION 'structured output run identity is immutable' USING ERRCODE = '23514';
  END IF;

  IF NEW.attempts < OLD.attempts THEN
    RAISE EXCEPTION 'structured output run attempts cannot decrease' USING ERRCODE = '23514';
  END IF;

  -- A terminal run is history. Rerunning is a NEW run, never a rewrite of an old one.
  IF OLD.state IN ('succeeded', 'skipped', 'failed') AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'a completed structured output run is immutable' USING ERRCODE = '23514';
  END IF;

  IF NEW.state IS DISTINCT FROM OLD.state AND NOT (
    (OLD.state = 'queued' AND NEW.state IN ('running', 'skipped', 'failed'))
    OR (OLD.state = 'running' AND NEW.state IN ('queued', 'succeeded', 'skipped', 'failed'))
  ) THEN
    RAISE EXCEPTION 'invalid structured output run transition % -> %', OLD.state, NEW.state
      USING ERRCODE = '23514';
  END IF;

  -- Ownership cannot be substituted while a claim is current; only the claiming transaction
  -- ever writes it, and only once.
  IF OLD.state = 'running' AND NEW.state = 'running' AND (
    OLD.worker_id IS DISTINCT FROM NEW.worker_id
    OR OLD.lease_token_hash IS DISTINCT FROM NEW.lease_token_hash
  ) THEN
    RAISE EXCEPTION 'structured output run lease ownership is immutable while running'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER structured_output_runs_transition_trigger
BEFORE UPDATE ON structured_output_runs
FOR EACH ROW EXECUTE FUNCTION enforce_structured_output_run_transition();

/**
 * PostgreSQL time is authoritative for lease expiry, exactly as durable_jobs has it: an expired
 * lease can never be renewed, judged against the clock at row-lock time rather than a worker's.
 */
CREATE OR REPLACE FUNCTION enforce_structured_output_run_lease_renewal() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE authority_now timestamptz := clock_timestamp();
BEGIN
  IF NEW.state = 'running'
    AND NEW.lease_expires_at IS DISTINCT FROM OLD.lease_expires_at
    AND OLD.lease_expires_at IS NOT NULL
    AND OLD.lease_expires_at <= authority_now
  THEN
    RAISE EXCEPTION 'an expired structured output run lease cannot be renewed'
      USING ERRCODE = '23514', CONSTRAINT = 'structured_output_runs_expired_lease_renewal_chk';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER structured_output_runs_lease_renewal_trigger
BEFORE UPDATE OF lease_expires_at ON structured_output_runs
FOR EACH ROW EXECUTE FUNCTION enforce_structured_output_run_lease_renewal();

-- ---------------------------------------------------------------------------------------
-- Usage attribution for extraction
--
-- Post-call analysis consumes provider tokens on an organization's behalf exactly as a Call
-- does, so it is recorded through the same ledger rather than a second one. The existing check
-- admitted only the three resource kinds that existed when it was written; extraction is the
-- fourth, and an unlisted kind is refused rather than silently uncounted.
--
-- The unit of work is one ATTEMPT, not one run: a retry after a provider timeout genuinely
-- consumed tokens on the first try too, and collapsing them would under-count what the
-- organization actually used.
-- ---------------------------------------------------------------------------------------

ALTER TABLE provider_usage_events
  DROP CONSTRAINT provider_usage_events_resource_kind_chk;

ALTER TABLE provider_usage_events
  ADD CONSTRAINT provider_usage_events_resource_kind_chk
  CHECK (resource_kind IN ('call', 'file_ingestion', 'kb_query', 'structured_output_run'));
