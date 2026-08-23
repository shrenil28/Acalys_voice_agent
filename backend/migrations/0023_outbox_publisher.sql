-- Phase 2: transactional outbox publisher.
--
-- outbox_events already exists (pending/processing/published/failed) with a
-- (state, available_at) index for claiming. Add a lease so a worker that
-- crashes mid-delivery does not strand a row in 'processing' forever, and an
-- organization-scoped webhook signing secret so delivered payloads can be
-- HMAC-signed. No plaintext secret ever leaves this table unencrypted.

ALTER TABLE outbox_events
  ADD COLUMN worker_id text,
  ADD COLUMN lease_expires_at timestamptz;

ALTER TABLE outbox_events
  ADD CONSTRAINT outbox_events_processing_lease_chk
  CHECK (
    (state = 'processing' AND worker_id IS NOT NULL AND lease_expires_at IS NOT NULL)
    OR
    (state <> 'processing' AND worker_id IS NULL AND lease_expires_at IS NULL)
  );

CREATE INDEX outbox_events_processing_lease_idx
  ON outbox_events(lease_expires_at)
  WHERE state = 'processing';

ALTER TABLE organizations
  ADD COLUMN webhook_signing_secret_ciphertext text,
  ADD COLUMN webhook_signing_secret_iv text,
  ADD COLUMN webhook_signing_secret_tag text,
  ADD COLUMN webhook_signing_secret_key_version integer;

ALTER TABLE organizations
  ADD CONSTRAINT organizations_webhook_signing_secret_shape_chk
  CHECK (
    (webhook_signing_secret_ciphertext IS NULL AND webhook_signing_secret_iv IS NULL AND webhook_signing_secret_tag IS NULL AND webhook_signing_secret_key_version IS NULL)
    OR
    (webhook_signing_secret_ciphertext IS NOT NULL AND webhook_signing_secret_iv IS NOT NULL AND webhook_signing_secret_tag IS NOT NULL AND webhook_signing_secret_key_version IS NOT NULL)
  );
