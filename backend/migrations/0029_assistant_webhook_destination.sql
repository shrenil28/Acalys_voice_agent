-- Phase 2C.3A: Assistant-level platform webhook destination override + routing foundation.
--
-- An Assistant may override the organization's default destination for platform events that
-- are legitimately scoped to that Assistant. Resolution order active in this phase:
--
--   Assistant override -> organization default_server_url
--
-- The resolver is built so a Phone Number layer can be inserted between them (2C.3B) without
-- redesign. Tool-level routing and the Vapi runtime serverMessages stack are NOT part of this.
--
-- IMPORTANT: this is deliberately NOT `assistants.advanced.serverUrl`. That field is the
-- reserved Vapi-compatible runtime Server URL: it is versioned into immutable Assistant
-- version snapshots and carries an encrypted `serverUrlSecret` used by the runtime resolver.
-- Platform-event routing must use CURRENT configuration rather than whatever a published
-- version pinned, so it gets its own column outside the versioned document. Overloading the
-- runtime field would have forced a reinterpretation migration later.

ALTER TABLE assistants
  ADD COLUMN platform_webhook_url text NOT NULL DEFAULT '';

-- Shape is enforced here as well as in the API so a direct/future writer cannot store a
-- destination the delivery path would then have to reject. Emptiness means "no override".
ALTER TABLE assistants
  ADD CONSTRAINT assistants_platform_webhook_url_shape_chk CHECK (
    platform_webhook_url = ''
    OR (
      platform_webhook_url ~ '^https://'
      AND char_length(platform_webhook_url) <= 2048
      -- Reject embedded credentials outright: a userinfo component turns the destination
      -- into a second secret store that would leak through logs and delivery history.
      AND position('@' IN split_part(split_part(platform_webhook_url, '://', 2), '/', 1)) = 0
      AND position('#' IN platform_webhook_url) = 0
    )
  );

COMMENT ON COLUMN assistants.platform_webhook_url IS
  'Optional Assistant-level destination for Acalys PLATFORM webhook events. Empty means inherit the organization default. Distinct from advanced.serverUrl, which is the reserved Vapi runtime Server URL.';

-- ---------------------------------------------------------------------------
-- Authoritative routing context on the event itself.
--
-- Deliberately NOT a foreign key: a historical event must stay deliverable and replayable
-- after its Assistant is deleted. The column records WHICH Assistant the event belongs to;
-- whether that Assistant still has an override is a question for the resolver at delivery
-- time, not a referential-integrity question.
--
-- Same-organization is still enforced, at insert, so a routing identity can never point at
-- another tenant's Assistant.
-- ---------------------------------------------------------------------------
ALTER TABLE outbox_events
  ADD COLUMN routing_assistant_id text;

CREATE INDEX outbox_events_routing_assistant_idx
  ON outbox_events(routing_assistant_id) WHERE routing_assistant_id IS NOT NULL;

CREATE OR REPLACE FUNCTION enforce_outbox_routing_tenant() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  assistant_org text;
BEGIN
  IF NEW.routing_assistant_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- Include soft-deleted Assistants: an event emitted before deletion keeps a valid routing
  -- identity, and deletion must not retroactively invalidate history.
  SELECT org_id INTO assistant_org FROM assistants WHERE id = NEW.routing_assistant_id;
  IF assistant_org IS NULL THEN
    RAISE EXCEPTION 'routing assistant does not exist'
      USING ERRCODE = '23514', CONSTRAINT = 'outbox_events_routing_assistant_chk';
  END IF;
  IF assistant_org <> NEW.org_id THEN
    RAISE EXCEPTION 'routing assistant must belong to the event organization'
      USING ERRCODE = '23514', CONSTRAINT = 'outbox_events_routing_tenant_chk';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER outbox_events_routing_tenant_trigger
BEFORE INSERT ON outbox_events
FOR EACH ROW WHEN (NEW.routing_assistant_id IS NOT NULL)
EXECUTE FUNCTION enforce_outbox_routing_tenant();

-- Routing identity is part of the event's immutable history, like its payload.
CREATE OR REPLACE FUNCTION enforce_outbox_routing_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.routing_assistant_id IS DISTINCT FROM NEW.routing_assistant_id THEN
    RAISE EXCEPTION 'outbox routing identity is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'outbox_events_routing_immutable_chk';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER outbox_events_routing_immutable_trigger
BEFORE UPDATE ON outbox_events
FOR EACH ROW EXECUTE FUNCTION enforce_outbox_routing_immutable();

-- A replay execution must carry the same routing identity as the event it replays, so
-- replay resolves through exactly the same layer the original would today.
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

  IF source.replay_of_event_id IS NOT NULL THEN
    RAISE EXCEPTION 'replay source must be an original event, not another replay execution'
      USING ERRCODE = '23514', CONSTRAINT = 'outbox_events_replay_root_chk';
  END IF;

  IF NEW.org_id <> source.org_id THEN
    RAISE EXCEPTION 'replay execution must belong to the replayed event organization'
      USING ERRCODE = '23514', CONSTRAINT = 'outbox_events_replay_tenant_chk';
  END IF;

  IF NEW.event_type <> source.event_type
    OR NEW.aggregate_type <> source.aggregate_type
    OR NEW.aggregate_id <> source.aggregate_id
    OR NEW.payload IS DISTINCT FROM source.payload
    OR NEW.created_at <> source.created_at
    OR NEW.routing_assistant_id IS DISTINCT FROM source.routing_assistant_id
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

-- ---------------------------------------------------------------------------
-- Destination provenance on each attempt, so an operator can see which layer won.
-- Stores the source and its resource id, never a second copy of the URL: the delivery row
-- already keeps a sanitized origin+path descriptor via webhookUrlDescriptor().
-- ---------------------------------------------------------------------------
ALTER TABLE webhook_deliveries
  ADD COLUMN destination_source text
    CHECK (destination_source IS NULL OR destination_source IN ('assistant', 'organization')),
  ADD COLUMN destination_resource_id text
    CHECK (destination_resource_id IS NULL OR char_length(destination_resource_id) <= 160);

COMMENT ON COLUMN webhook_deliveries.destination_source IS
  'Which configuration layer supplied the destination for this attempt: assistant override or organization default.';
