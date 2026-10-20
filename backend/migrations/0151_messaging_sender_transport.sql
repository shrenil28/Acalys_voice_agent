-- SMS phase 4B: the first provider for a sender that only a provider-side configuration makes
-- deliverable (an India DLT Header over Exotel), through the same messaging architecture.
--
-- Additive. Nothing here names a provider or changes an India domain table: the transport state is
-- the endpoint's, the callback token is the message's, and a preference observation is a fact a
-- provider reported about a recipient. What a provider needs of them is its adapter's to say.

-- --------------------------------------------------------------------------------------------
-- Sender transport: whether the endpoint's provider account can carry this sender
-- --------------------------------------------------------------------------------------------
--
-- Some senders exist only as configuration inside the provider account (an India Header is
-- whitelisted as a Sender ID on the account by the provider, after DLT registration) and no
-- provider API reads that configuration back. Such a sender is deliverable only once someone has
-- verified it -- an Acalys operator against the provider's record (`manual_verified`), or later a
-- provider API (`provider_api`) -- and stops being so the moment the provider proves the
-- configuration wrong (`action_code`). The provider and account are the endpoint's own, so they
-- cannot disagree with it; one row per endpoint.
CREATE TABLE messaging_sender_transports (
  endpoint_id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- The account is configured to send as this sender (its Sender ID is whitelisted).
  sender_status text NOT NULL DEFAULT 'unverified' CHECK (sender_status IN ('unverified', 'manual_verified', 'provider_api')),
  sender_verified_at timestamptz,
  sender_verified_by text CHECK (sender_verified_by IS NULL OR char_length(sender_verified_by) BETWEEN 1 AND 128),
  -- The account is enabled for this kind of messaging at all.
  account_messaging text NOT NULL DEFAULT 'unknown' CHECK (account_messaging IN ('unknown', 'enabled', 'not_enabled')),
  -- The customer's (or operator's) switch for this transport; off stops every send at dispatch.
  enabled boolean NOT NULL DEFAULT true,
  -- Set when the provider proved the configuration wrong (a rejected Sender ID or Entity ID): the
  -- transport needs action until it is verified again. Never a statement about the registration.
  action_code text CHECK (action_code IS NULL OR action_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  action_at timestamptz,
  last_accepted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT messaging_sender_transports_endpoint_fk FOREIGN KEY (org_id, endpoint_id)
    REFERENCES messaging_endpoints (org_id, id) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT messaging_sender_transports_verified_chk CHECK (
    (sender_status = 'unverified') = (sender_verified_at IS NULL)
  ),
  CONSTRAINT messaging_sender_transports_action_chk CHECK ((action_code IS NULL) = (action_at IS NULL))
);
CREATE INDEX messaging_sender_transports_org_idx ON messaging_sender_transports (org_id);

-- --------------------------------------------------------------------------------------------
-- Delivery callbacks a provider does not sign
-- --------------------------------------------------------------------------------------------
--
-- A provider that signs nothing (Exotel's StatusCallback) is given a per-message URL carrying a
-- random token; only its SHA-256 is kept. A report is read only when its token matches the
-- message's. Null for every message whose provider signs its reports.
ALTER TABLE sms_messages
  ADD COLUMN delivery_token_sha256 text CHECK (delivery_token_sha256 IS NULL OR delivery_token_sha256 ~ '^[0-9a-f]{64}$'),
  -- What the provider reported it billed, in its own units (Exotel's SmsUnits); never the local estimate.
  ADD COLUMN provider_units integer CHECK (provider_units IS NULL OR provider_units BETWEEN 0 AND 1000),
  -- Status lookups for a message whose delivery report is overdue: how many, and when next.
  ADD COLUMN status_check_attempts integer NOT NULL DEFAULT 0 CHECK (status_check_attempts BETWEEN 0 AND 1000),
  ADD COLUMN status_next_at timestamptz;

-- The sweep reads only outbound messages with a provider id that have not settled.
CREATE INDEX sms_messages_status_check_idx ON sms_messages (status_next_at NULLS FIRST, created_at)
  WHERE direction = 'outbound' AND provider_message_id IS NOT NULL AND state IN ('queued', 'sent');

-- --------------------------------------------------------------------------------------------
-- Recipient preference observations
-- --------------------------------------------------------------------------------------------
--
-- A provider reporting that the network refused a text for the recipient's registered preference
-- (India's DND / NCPR scrubbing) says something about that one category at that one time. It is
-- NOT the recipient telling this organization to stop, so it is never a consent event: it is kept
-- here, dated, with an expiry. Preferences remain the Access Provider's to scrub; a jurisdiction's
-- policy may hold back further texts of the same category while an observation is unexpired
-- (India: 7 days, owner decision 2026-10-22), so a known refusal is not resent at the recipient.
CREATE TABLE messaging_preference_observations (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  recipient text NOT NULL CHECK (recipient ~ '^\+[1-9][0-9]{6,14}$'),
  jurisdiction text NOT NULL CHECK (jurisdiction ~ '^[A-Z]{2}$'),
  observation text NOT NULL CHECK (observation IN ('preference_blocked')),
  -- The jurisdiction's category of the refused text (India: the template's DLT category). The
  -- jurisdiction's policy decides what an unexpired observation means for a later text.
  category text CHECK (category IS NULL OR category ~ '^[a-z][a-z_]{1,31}$'),
  provider text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9-]{1,31}$'),
  provider_code text CHECK (provider_code IS NULL OR provider_code ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  endpoint_id text,
  source_message_id text NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  CONSTRAINT messaging_preference_observations_expiry_chk CHECK (expires_at > observed_at)
);
-- One observation per message: a repeated report observes nothing new.
CREATE UNIQUE INDEX messaging_preference_observations_message_idx ON messaging_preference_observations (source_message_id, observation);
CREATE INDEX messaging_preference_observations_recipient_idx ON messaging_preference_observations (org_id, recipient, observed_at DESC);

COMMENT ON TABLE messaging_sender_transports IS 'Whether an endpoint''s provider account is configured to carry it (sender verified, account enabled, no provider-proven mismatch).';
COMMENT ON TABLE messaging_preference_observations IS 'Provider-reported network preference refusals (e.g. India DND), dated and expiring; never consent events.';
