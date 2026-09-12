-- ---------------------------------------------------------------------------
-- Campaigns 3 -- lifecycle history and the campaign serverMessage outbox
-- ---------------------------------------------------------------------------
--
-- Two tables that look similar and are not. One records what happened to the campaign; the
-- other records what we owe a customer's server about it.
--
-- ---------------------------------------------------------------------------
-- Why campaign serverMessages do not reuse outbox_events + webhook_deliveries
-- ---------------------------------------------------------------------------
--
-- Three things in this slice send HTTP, and collapsing them because they share a transport
-- would be the same mistake as collapsing Vapi serverMessages into platform events:
--
--   A. campaign serverMessages   customer-selected, PER-CAMPAIGN destination, campaign
--                                payload contract, frozen selection
--   B. platform org webhooks     existing org-wide SUBSCRIPTION mechanism, org destination
--   C. campaign.predial          a synchronous decision RPC, not a notification at all
--
-- (B) resolves its destination from current organization and Assistant configuration and its
-- audience from a subscription list. (A) resolves neither: its destination and its selection
-- were frozen onto one campaign at launch, and must stay frozen even after the org's defaults
-- change. Routing (A) through the org publisher would mean teaching that publisher a second,
-- contradictory destination policy.
--
-- So (A) gets its own outbox here. It reuses the hardened SENDER, the SSRF re-resolution, the
-- signing and the credential store -- everything security-critical is shared. What is not
-- shared is routing, because routing is exactly where the two contracts differ.
--
-- Campaign lifecycle facts are ALSO registered in the platform event catalog as internal,
-- non-deliverable events, for durable eventing and observability. They are not
-- webhook-deliverable there: delivering the same fact through both paths would leave a
-- subscriber double-counting it and guessing which is authoritative -- the same reasoning the
-- catalog already applies to knowledge-base changes.

-- ---------------------------------------------------------------------------
-- campaign_state_transitions
-- ---------------------------------------------------------------------------
--
-- Modelled on call_state_transitions, including the monotonic sequence, because an operator
-- asking "who cancelled this campaign, and when, and was it already ending" is asking exactly
-- the question that table was built to answer for Calls.

CREATE TABLE campaign_state_transitions (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  campaign_id text NOT NULL,
  sequence integer NOT NULL,
  from_status campaign_status,
  to_status campaign_status NOT NULL,
  reason text,
  actor_type text NOT NULL,
  actor_id text,
  -- Identifiers, counts and enums only. Never contact numbers, names or variable values: this
  -- row is durable, is read by support, and is exported.
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT campaign_state_transitions_campaign_org_fk
    FOREIGN KEY (org_id, campaign_id) REFERENCES campaigns (org_id, id) ON DELETE CASCADE,
  CONSTRAINT campaign_state_transitions_sequence_chk CHECK (sequence >= 1),
  CONSTRAINT campaign_state_transitions_actor_chk CHECK (char_length(actor_type) BETWEEN 1 AND 32),
  CONSTRAINT campaign_state_transitions_reason_chk CHECK (reason IS NULL OR char_length(reason) <= 128)
);

CREATE UNIQUE INDEX campaign_state_transitions_campaign_sequence_uidx
  ON campaign_state_transitions (campaign_id, sequence);
CREATE INDEX campaign_state_transitions_org_campaign_idx
  ON campaign_state_transitions (org_id, campaign_id, sequence);

COMMENT ON TABLE campaign_state_transitions IS
  'Durable campaign lifecycle history with a monotonic per-campaign sequence. Metadata carries identifiers and counts only, never audience PII.';

-- ---------------------------------------------------------------------------
-- campaign_server_messages
-- ---------------------------------------------------------------------------
--
-- The transactional outbox for path (A). A row is written in the SAME commit as the state
-- change it reports, so there is no window in which a campaign started and the notification
-- was lost, and none in which one was sent for something that then rolled back.
--
-- Delivery is at-least-once with a stable event identity. State mutation stays exactly-once;
-- these two properties are different and only the second one is negotiable.

CREATE TYPE campaign_server_message_state AS ENUM (
  'pending',
  'delivering',
  'delivered',
  'failed',
  'dead_letter',
  -- The campaign did not select this message type, or has no server URL. Recorded rather than
  -- silently dropped so "why did I not receive contact.skipped" has an answer that is a row.
  'suppressed'
);

CREATE TABLE campaign_server_messages (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  campaign_id text NOT NULL,

  -- One of the eleven public serverMessages values. Deliberately text with a CHECK rather than
  -- an enum type: this list tracks an external contract, and adding a value to it should be a
  -- migration that touches one CHECK rather than an ALTER TYPE that cannot be rolled back.
  message_type text NOT NULL,

  -- Which contact this is about, when it is about one. Contact-scoped messages carry it;
  -- campaign-scoped ones do not.
  contact_id text,

  -- The rendered, non-secret payload. Safe to store because it contains what we would have
  -- sent, and what we send to a campaign server is the campaign contract's own fields.
  payload jsonb NOT NULL,

  state campaign_server_message_state NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 6,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),

  -- Worker ownership for the delivering state, same shape as durable_jobs so a stuck delivery
  -- is attributable to a real process and recoverable when that process dies.
  worker_id text,
  lease_expires_at timestamptz,

  last_status_code integer,
  -- A classified code, never raw provider or server text: a customer's error body can contain
  -- anything, including their own secrets.
  last_error_code text,
  delivered_at timestamptz,

  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT campaign_server_messages_campaign_org_fk
    FOREIGN KEY (org_id, campaign_id) REFERENCES campaigns (org_id, id) ON DELETE CASCADE,
  CONSTRAINT campaign_server_messages_contact_org_fk
    FOREIGN KEY (org_id, contact_id) REFERENCES campaign_contacts (org_id, id) ON DELETE CASCADE,

  CONSTRAINT campaign_server_messages_type_chk CHECK (message_type IN (
    'campaign.started',
    'campaign.cancelled',
    'campaign.ended',
    'campaign.archived',
    'campaign.unarchived',
    'contact.dispatched',
    'contact.completed',
    'contact.failed',
    'contact.skipped',
    'contact.predial-failed',
    'campaign.job.continued'
  )),

  -- Contact-scoped types are exactly the ones named `contact.*`. Stated so a campaign-scoped
  -- message cannot quietly acquire a contact, or a contact-scoped one lose it.
  CONSTRAINT campaign_server_messages_contact_shape_chk CHECK (
    (contact_id IS NOT NULL) = (message_type LIKE 'contact.%')
  ),

  CONSTRAINT campaign_server_messages_attempts_chk CHECK (
    attempts >= 0 AND max_attempts BETWEEN 1 AND 50 AND attempts <= max_attempts
  ),
  CONSTRAINT campaign_server_messages_delivered_chk CHECK (
    (delivered_at IS NOT NULL) = (state = 'delivered')
  ),
  CONSTRAINT campaign_server_messages_lease_chk CHECK (
    (state = 'delivering') = (lease_expires_at IS NOT NULL AND worker_id IS NOT NULL)
  ),
  CONSTRAINT campaign_server_messages_error_code_chk CHECK (
    last_error_code IS NULL OR char_length(last_error_code) <= 64
  )
);

-- The delivery claim. Partial on the states that can actually be picked up, so the worker's
-- scan is proportional to outstanding work rather than to everything ever delivered -- which,
-- at ten thousand contacts producing up to two messages each, is the difference that matters.
CREATE INDEX campaign_server_messages_claim_idx
  ON campaign_server_messages (next_attempt_at, id)
  WHERE state IN ('pending', 'failed');

-- Recovery of deliveries whose worker died mid-flight.
CREATE INDEX campaign_server_messages_lease_idx
  ON campaign_server_messages (lease_expires_at)
  WHERE state = 'delivering';

CREATE INDEX campaign_server_messages_campaign_idx
  ON campaign_server_messages (campaign_id, created_at, id);

COMMENT ON TABLE campaign_server_messages IS
  'Transactional outbox for per-campaign serverMessages. Written in the same commit as the state change it reports. Separate from outbox_events because its destination and selection are frozen onto one campaign, not resolved from current org configuration.';
COMMENT ON COLUMN campaign_server_messages.state IS
  'A suppressed row records that the campaign did not select this type, or has no server URL, so "why did I not receive this" is answerable from data rather than from absence.';
COMMENT ON COLUMN campaign_server_messages.last_error_code IS
  'Classified code only. A customer server error body can contain anything, including their own secrets, so raw text is never stored.';

-- ---------------------------------------------------------------------------
-- campaign_server_message_deliveries
-- ---------------------------------------------------------------------------
--
-- One row per ATTEMPT, so a delivery that eventually succeeded still shows what it took.
-- webhook_deliveries does the same for path (B); this is the same idea against the campaign
-- outbox, and is what makes retry behaviour reviewable rather than merely counted.

CREATE TABLE campaign_server_message_deliveries (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  message_id text NOT NULL REFERENCES campaign_server_messages (id) ON DELETE CASCADE,
  attempt integer NOT NULL,
  outcome text NOT NULL,
  status_code integer,
  reason_code text,
  duration_ms integer,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT campaign_server_message_deliveries_attempt_chk CHECK (attempt >= 1),
  CONSTRAINT campaign_server_message_deliveries_outcome_chk CHECK (
    outcome IN ('succeeded', 'failed', 'refused', 'timeout')
  ),
  CONSTRAINT campaign_server_message_deliveries_reason_chk CHECK (
    reason_code IS NULL OR char_length(reason_code) <= 64
  )
);

CREATE UNIQUE INDEX campaign_server_message_deliveries_attempt_uidx
  ON campaign_server_message_deliveries (message_id, attempt);
CREATE INDEX campaign_server_message_deliveries_org_created_idx
  ON campaign_server_message_deliveries (org_id, created_at, id);

COMMENT ON TABLE campaign_server_message_deliveries IS
  'One row per campaign serverMessage delivery attempt, including the ones that failed before a later attempt succeeded.';
