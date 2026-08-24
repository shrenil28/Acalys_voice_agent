-- Phase 2C.1: organization platform-event subscriptions.
--
-- An organization may narrow which platform events reach its webhook destination.
-- An EMPTY array means "all customer-visible events" -- that is the backward-compatible
-- default, so every existing organization keeps receiving exactly what it received before
-- this migration. A non-empty array is an explicit allowlist.
--
-- Filtering happens at delivery time, never at creation time: every domain event still
-- gets a durable outbox_events row so audit, debugging and future replay stay intact.

ALTER TABLE organizations
  ADD COLUMN webhook_subscribed_event_types jsonb NOT NULL DEFAULT '[]'::jsonb;

-- Cheap structural facts a plain CHECK can express without a subquery.
ALTER TABLE organizations
  ADD CONSTRAINT organizations_webhook_subscriptions_array_chk CHECK (
    jsonb_typeof(webhook_subscribed_event_types) = 'array'
    AND jsonb_array_length(webhook_subscribed_event_types) <= 200
  );

-- Element-level validation needs set-returning inspection, which CHECK constraints cannot
-- contain (a subquery in CHECK is rejected by PostgreSQL). Use the same trigger-enforced
-- pattern the rest of this schema already relies on for lifecycle invariants.
--
-- Without this, '[1, null, {}]' would satisfy jsonb_typeof(...) = 'array' and reach the
-- publisher, where a non-string element could desynchronize or crash delivery. The
-- subscription policy is a fail-closed security boundary, so malformed direct SQL must be
-- rejected at write time rather than interpreted permissively at delivery time.
CREATE OR REPLACE FUNCTION enforce_webhook_subscription_shape() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  element jsonb;
  value text;
  seen text[] := ARRAY[]::text[];
BEGIN
  IF TG_OP = 'UPDATE'
    AND NEW.webhook_subscribed_event_types IS NOT DISTINCT FROM OLD.webhook_subscribed_event_types
  THEN
    RETURN NEW;
  END IF;

  -- The array CHECK exists too, but a BEFORE trigger runs first, so guard the type here
  -- as well. Otherwise a non-array value fails with a raw PostgreSQL message carrying no
  -- structured constraint name, and the API layer classifies conflicts by constraint name.
  IF jsonb_typeof(NEW.webhook_subscribed_event_types) <> 'array' THEN
    RAISE EXCEPTION 'webhook subscriptions must be a JSON array'
      USING ERRCODE = '23514', CONSTRAINT = 'organizations_webhook_subscriptions_array_chk';
  END IF;

  FOR element IN SELECT * FROM jsonb_array_elements(NEW.webhook_subscribed_event_types) LOOP
    IF jsonb_typeof(element) <> 'string' THEN
      RAISE EXCEPTION 'webhook subscription entries must be strings'
        USING ERRCODE = '23514', CONSTRAINT = 'organizations_webhook_subscriptions_element_chk';
    END IF;

    value := element #>> '{}';
    IF length(value) = 0 OR length(value) > 128 THEN
      RAISE EXCEPTION 'webhook subscription entries must be 1-128 characters'
        USING ERRCODE = '23514', CONSTRAINT = 'organizations_webhook_subscriptions_element_chk';
    END IF;

    -- Duplicates would make the stored policy ambiguous and inflate the array bound.
    IF value = ANY (seen) THEN
      RAISE EXCEPTION 'webhook subscription entries must be unique'
        USING ERRCODE = '23514', CONSTRAINT = 'organizations_webhook_subscriptions_unique_chk';
    END IF;
    seen := array_append(seen, value);
  END LOOP;

  RETURN NEW;
END $$;

CREATE TRIGGER organizations_webhook_subscription_shape_trigger
BEFORE INSERT OR UPDATE OF webhook_subscribed_event_types ON organizations
FOR EACH ROW EXECUTE FUNCTION enforce_webhook_subscription_shape();

COMMENT ON COLUMN organizations.webhook_subscribed_event_types IS
  'Allowlist of customer-visible platform event types delivered to this organization''s webhook. Empty array means all customer-visible events. Stored normalized: deduplicated, in canonical catalog order.';


-- ---------------------------------------------------------------------------
-- Machine-readable delivery outcome codes.
--
-- Delivery history previously explained itself only in prose, which forces any consumer
-- to reverse-engineer free text. Delivery replay needs to distinguish "never attempted
-- because unsubscribed" from "attempted and the endpoint failed" precisely, so record a
-- stable code alongside the human detail.
--
-- Scoped to the never-attempted (skipped) cases here, which is all this slice produces.
-- The column is deliberately not restricted to those codes so the replay slice can extend
-- it to attempted-failure classes without another migration.
-- ---------------------------------------------------------------------------
ALTER TABLE webhook_deliveries
  ADD COLUMN reason_code text CHECK (reason_code IS NULL OR char_length(reason_code) BETWEEN 1 AND 64);

-- Before this migration the only possible skip was a missing destination, so historical
-- skipped rows are unambiguous and can be classified exactly rather than left null.
-- Delivery history is append-only by trigger; that guard exists to stop application and
-- operator writes, not schema evolution, so it is lifted only for this one backfill.
ALTER TABLE webhook_deliveries DISABLE TRIGGER webhook_deliveries_no_update_trigger;
UPDATE webhook_deliveries SET reason_code = 'no_destination' WHERE outcome = 'skipped' AND reason_code IS NULL;
ALTER TABLE webhook_deliveries ENABLE TRIGGER webhook_deliveries_no_update_trigger;

-- With history classified, every skipped row must now carry a code.
ALTER TABLE webhook_deliveries
  ADD CONSTRAINT webhook_deliveries_skip_reason_code_chk CHECK (
    outcome <> 'skipped' OR reason_code IS NOT NULL
  );

COMMENT ON COLUMN webhook_deliveries.reason_code IS
  'Stable machine-readable outcome code (no_destination, event_not_subscribed, event_not_deliverable). Required for skipped rows. reason holds the human-readable detail.';
