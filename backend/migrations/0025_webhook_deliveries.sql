-- Phase 2: durable, queryable delivery history for webhook attempts. One row per delivery
-- attempt (not just the final outcome), so an operator can see every retry, not only the last one.
-- Deliberately excludes the delivered body/payload -- that already lives on outbox_events,
-- joinable by outbox_event_id if ever needed; duplicating it here would be a second place a
-- payload could leak from.

CREATE TYPE webhook_delivery_outcome AS ENUM ('delivered', 'failed', 'skipped');

CREATE TABLE webhook_deliveries (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  outbox_event_id text NOT NULL REFERENCES outbox_events(id) ON DELETE CASCADE,
  event_type text NOT NULL,
  url text,
  attempt integer NOT NULL CHECK (attempt >= 1),
  outcome webhook_delivery_outcome NOT NULL,
  status_code integer,
  retryable boolean,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT webhook_deliveries_outcome_shape_chk CHECK (
    (outcome = 'delivered' AND url IS NOT NULL AND reason IS NULL AND retryable IS NULL)
    OR
    (outcome = 'failed' AND url IS NOT NULL AND reason IS NOT NULL AND retryable IS NOT NULL)
    OR
    (outcome = 'skipped' AND url IS NULL AND reason IS NOT NULL AND retryable IS NULL AND status_code IS NULL)
  )
);

-- Delivery history is an append-only audit trail: never mutated or removed once written.
CREATE OR REPLACE FUNCTION reject_webhook_delivery_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'webhook delivery history is append-only' USING ERRCODE = '23514';
END $$;

CREATE TRIGGER webhook_deliveries_no_update_trigger
BEFORE UPDATE ON webhook_deliveries
FOR EACH ROW EXECUTE FUNCTION reject_webhook_delivery_mutation();

CREATE TRIGGER webhook_deliveries_no_delete_trigger
BEFORE DELETE ON webhook_deliveries
FOR EACH ROW EXECUTE FUNCTION reject_webhook_delivery_mutation();

CREATE INDEX webhook_deliveries_org_created_idx ON webhook_deliveries(org_id, created_at DESC, id DESC);
CREATE INDEX webhook_deliveries_outbox_event_idx ON webhook_deliveries(outbox_event_id);
