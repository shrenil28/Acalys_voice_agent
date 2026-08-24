-- Phase 2C.2: webhook delivery replay.
--
-- An operator may deliberately re-deliver a historical webhook event after fixing a
-- destination, subscription or downstream problem. A replay is a NEW delivery execution of
-- the SAME immutable event -- never a mutation of historical delivery records.
--
-- Ownership model (documented here because it is the load-bearing decision of this slice):
--
--   webhook_replay_requests  = domain / audit truth (who replayed what, why, outcome)
--   outbox_events replay row = execution scheduling (reuses the existing publisher's
--                              lease, fencing, retry, backoff and crash recovery)
--   webhook_deliveries       = per-attempt network truth (0026's triggers UNCHANGED)
--
-- Why the replay executes through a new outbox row rather than its own claim/lease queue:
-- migration 0026 binds every webhook_deliveries row to its parent outbox row's CURRENT
-- attempt generation (attempt = parent.attempts, unique per (outbox_event_id, attempt),
-- and terminal outbox states require history at exactly that generation). Hanging replay
-- deliveries off the ORIGINAL event row would require relaxing that binding -- the
-- strongest invariant the previous checkpoint added. Giving the replay its own outbox row
-- keeps every one of those triggers untouched and reuses the whole publisher pipeline
-- (signing, SSRF re-resolution, subscription policy, leasing, recovery) without building a
-- second generic queue system.
--
-- The replay row is an EXECUTION, not a new event: it copies the original event's
-- immutable payload/type/aggregate/occurrence timestamp verbatim, and carries
-- replay_of_event_id so the delivered envelope still reports the ORIGINAL event identity.

CREATE TYPE webhook_replay_state AS ENUM ('pending', 'processing', 'succeeded', 'failed', 'skipped');

CREATE TABLE webhook_replay_requests (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- The immutable event being replayed. Always the ORIGINAL event, never a replay row.
  outbox_event_id text NOT NULL REFERENCES outbox_events(id) ON DELETE CASCADE,
  -- The historical attempt that motivated this replay, when the operator started from one.
  source_delivery_id text REFERENCES webhook_deliveries(id) ON DELETE SET NULL,
  requested_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  request_reason text CHECK (request_reason IS NULL OR char_length(request_reason) BETWEEN 1 AND 500),
  state webhook_replay_state NOT NULL DEFAULT 'pending',
  -- Machine-readable outcome, reusing the 2C.1 reason-code vocabulary.
  result_code text CHECK (result_code IS NULL OR char_length(result_code) BETWEEN 1 AND 64),
  result_detail text CHECK (result_detail IS NULL OR char_length(result_detail) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  completed_at timestamptz,
  CONSTRAINT webhook_replay_requests_terminal_shape_chk CHECK (
    (state IN ('succeeded', 'failed', 'skipped')) = (completed_at IS NOT NULL)
  )
);

-- Likely queries: an organization's replay history (keyset paginated), every replay of one
-- event, and whether a specific historical delivery has already been replayed.
CREATE INDEX webhook_replay_requests_org_created_idx
  ON webhook_replay_requests(org_id, created_at DESC, id DESC);
CREATE INDEX webhook_replay_requests_event_idx ON webhook_replay_requests(outbox_event_id);
CREATE INDEX webhook_replay_requests_source_delivery_idx
  ON webhook_replay_requests(source_delivery_id) WHERE source_delivery_id IS NOT NULL;

-- Link an execution row back to the event it replays and the request that authorized it.
ALTER TABLE outbox_events
  ADD COLUMN replay_of_event_id text REFERENCES outbox_events(id) ON DELETE CASCADE,
  ADD COLUMN replay_request_id text REFERENCES webhook_replay_requests(id) ON DELETE SET NULL;

-- Either both replay columns are set (an execution row) or neither is (an original event).
ALTER TABLE outbox_events
  ADD CONSTRAINT outbox_events_replay_shape_chk CHECK (
    (replay_of_event_id IS NULL AND replay_request_id IS NULL)
    OR (replay_of_event_id IS NOT NULL AND replay_request_id IS NOT NULL)
  ),
  ADD CONSTRAINT outbox_events_replay_not_self_chk CHECK (replay_of_event_id <> id);

-- Claiming scans stay indexed once replay rows share the pending queue.
CREATE INDEX outbox_events_replay_of_idx
  ON outbox_events(replay_of_event_id) WHERE replay_of_event_id IS NOT NULL;
CREATE INDEX outbox_events_replay_request_idx
  ON outbox_events(replay_request_id) WHERE replay_request_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- A replay execution row must be a faithful copy of the event it replays.
--
-- Without this, direct SQL (or a future bug) could create a "replay" carrying a different
-- payload or event type while claiming the original event's identity to the receiver --
-- exactly the "send Tuesday's state while claiming it is Monday's event" failure this
-- slice exists to prevent.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION enforce_outbox_replay_fidelity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  source outbox_events%ROWTYPE;
  request_org text;
  request_event text;
BEGIN
  IF NEW.replay_of_event_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT * INTO source FROM outbox_events WHERE id = NEW.replay_of_event_id FOR SHARE;
  IF source.id IS NULL THEN
    RAISE EXCEPTION 'replayed outbox event does not exist'
      USING ERRCODE = '23514', CONSTRAINT = 'outbox_events_replay_source_chk';
  END IF;

  -- Normalize to the root event so history stays a flat two-level tree rather than a chain
  -- whose delivered identity depends on how many times it was replayed.
  IF source.replay_of_event_id IS NOT NULL THEN
    RAISE EXCEPTION 'replay source must be an original event, not another replay execution'
      USING ERRCODE = '23514', CONSTRAINT = 'outbox_events_replay_root_chk';
  END IF;

  IF NEW.org_id <> source.org_id THEN
    RAISE EXCEPTION 'replay execution must belong to the replayed event organization'
      USING ERRCODE = '23514', CONSTRAINT = 'outbox_events_replay_tenant_chk';
  END IF;

  -- The delivered envelope reports the ORIGINAL event identity, so these must match
  -- exactly. A replay re-sends history; it never re-derives from current resource state.
  IF NEW.event_type <> source.event_type
    OR NEW.aggregate_type <> source.aggregate_type
    OR NEW.aggregate_id <> source.aggregate_id
    OR NEW.payload IS DISTINCT FROM source.payload
    OR NEW.created_at <> source.created_at
  THEN
    RAISE EXCEPTION 'replay execution must reproduce the replayed event exactly'
      USING ERRCODE = '23514', CONSTRAINT = 'outbox_events_replay_fidelity_chk';
  END IF;

  SELECT org_id, outbox_event_id INTO request_org, request_event
  FROM webhook_replay_requests WHERE id = NEW.replay_request_id;
  IF request_org IS NULL THEN
    RAISE EXCEPTION 'replay execution references an unknown replay request'
      USING ERRCODE = '23514', CONSTRAINT = 'outbox_events_replay_request_chk';
  END IF;
  IF request_org <> NEW.org_id OR request_event <> NEW.replay_of_event_id THEN
    RAISE EXCEPTION 'replay execution and its replay request must agree on organization and event'
      USING ERRCODE = '23514', CONSTRAINT = 'outbox_events_replay_request_identity_chk';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER outbox_events_replay_fidelity_trigger
BEFORE INSERT ON outbox_events
FOR EACH ROW WHEN (NEW.replay_of_event_id IS NOT NULL)
EXECUTE FUNCTION enforce_outbox_replay_fidelity();

-- 0026 already makes outbox identity immutable on UPDATE; extend that to the replay linkage
-- so an execution row cannot be re-pointed at a different event after the fact.
CREATE OR REPLACE FUNCTION enforce_outbox_replay_link_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.replay_of_event_id IS DISTINCT FROM NEW.replay_of_event_id
    OR OLD.replay_request_id IS DISTINCT FROM NEW.replay_request_id
  THEN
    RAISE EXCEPTION 'outbox replay linkage is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'outbox_events_replay_link_immutable_chk';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER outbox_events_replay_link_immutable_trigger
BEFORE UPDATE ON outbox_events
FOR EACH ROW EXECUTE FUNCTION enforce_outbox_replay_link_immutable();

-- ---------------------------------------------------------------------------
-- Replay request lifecycle. Manual replay is an operator action against a customer's
-- endpoint, so its record is append-mostly: identity is immutable, state advances only
-- forward, and a terminal outcome is never rewritten.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION enforce_webhook_replay_request_lifecycle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.id IS DISTINCT FROM NEW.id
    OR OLD.org_id IS DISTINCT FROM NEW.org_id
    OR OLD.outbox_event_id IS DISTINCT FROM NEW.outbox_event_id
    OR OLD.source_delivery_id IS DISTINCT FROM NEW.source_delivery_id
    OR OLD.requested_by_user_id IS DISTINCT FROM NEW.requested_by_user_id
    OR OLD.request_reason IS DISTINCT FROM NEW.request_reason
    OR OLD.created_at IS DISTINCT FROM NEW.created_at
  THEN
    RAISE EXCEPTION 'replay request identity and intent are immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'webhook_replay_requests_identity_chk';
  END IF;

  IF OLD.state IN ('succeeded', 'failed', 'skipped') AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'terminal replay requests are immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'webhook_replay_requests_terminal_chk';
  END IF;

  IF NEW.state IS DISTINCT FROM OLD.state AND NOT (
    (OLD.state = 'pending' AND NEW.state IN ('processing', 'succeeded', 'failed', 'skipped'))
    OR (OLD.state = 'processing' AND NEW.state IN ('succeeded', 'failed', 'skipped'))
  ) THEN
    RAISE EXCEPTION 'invalid replay request state transition % -> %', OLD.state, NEW.state
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER webhook_replay_requests_lifecycle_trigger
BEFORE UPDATE ON webhook_replay_requests
FOR EACH ROW EXECUTE FUNCTION enforce_webhook_replay_request_lifecycle();

-- Replay history is an operator audit trail: append-only, matching webhook_deliveries.
CREATE OR REPLACE FUNCTION reject_webhook_replay_request_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'webhook replay requests are append-only'
    USING ERRCODE = '23514', CONSTRAINT = 'webhook_replay_requests_no_delete_chk';
END $$;

CREATE TRIGGER webhook_replay_requests_no_delete_trigger
BEFORE DELETE ON webhook_replay_requests
FOR EACH ROW EXECUTE FUNCTION reject_webhook_replay_request_delete();

-- ---------------------------------------------------------------------------
-- A source delivery, when supplied, must belong to the same organization AND the same
-- event being replayed. Independent foreign keys alone would allow citing another
-- organization's delivery row as the motivation for this replay.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION enforce_webhook_replay_source_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  delivery_org text;
  delivery_event text;
  delivery_replay_of text;
  event_org text;
  event_replay_of text;
BEGIN
  SELECT org_id, replay_of_event_id INTO event_org, event_replay_of
  FROM outbox_events WHERE id = NEW.outbox_event_id;
  IF event_org IS NULL OR event_org <> NEW.org_id THEN
    RAISE EXCEPTION 'replayed event must belong to the requesting organization'
      USING ERRCODE = '23514', CONSTRAINT = 'webhook_replay_requests_event_tenant_chk';
  END IF;
  IF event_replay_of IS NOT NULL THEN
    RAISE EXCEPTION 'replay must target an original event, not a replay execution row'
      USING ERRCODE = '23514', CONSTRAINT = 'webhook_replay_requests_event_root_chk';
  END IF;

  IF NEW.source_delivery_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT d.org_id, d.outbox_event_id, o.replay_of_event_id
  INTO delivery_org, delivery_event, delivery_replay_of
  FROM webhook_deliveries d
  JOIN outbox_events o ON o.id = d.outbox_event_id
  WHERE d.id = NEW.source_delivery_id;

  IF delivery_org IS NULL OR delivery_org <> NEW.org_id THEN
    RAISE EXCEPTION 'source delivery must belong to the requesting organization'
      USING ERRCODE = '23514', CONSTRAINT = 'webhook_replay_requests_source_tenant_chk';
  END IF;

  -- The cited delivery may be an original attempt on this event, or an attempt from an
  -- earlier replay execution OF this event. Both legitimately motivate a new replay.
  IF COALESCE(delivery_replay_of, delivery_event) <> NEW.outbox_event_id THEN
    RAISE EXCEPTION 'source delivery must belong to the event being replayed'
      USING ERRCODE = '23514', CONSTRAINT = 'webhook_replay_requests_source_event_chk';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER webhook_replay_requests_source_delivery_trigger
BEFORE INSERT ON webhook_replay_requests
FOR EACH ROW EXECUTE FUNCTION enforce_webhook_replay_source_delivery();

COMMENT ON TABLE webhook_replay_requests IS
  'Operator-requested replays of historical webhook events. Domain/audit truth; the execution runs through a linked outbox_events replay row, and each network attempt is recorded in webhook_deliveries. Append-only.';
