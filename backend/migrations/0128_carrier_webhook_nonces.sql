-- T6: single-use nonces for carriers whose callback signature does not cover the body.
--
-- Vobiz signs only `baseURL + "." + nonce`: a signature proves Vobiz called that exact route,
-- but says nothing about the form it sent. Anyone who ever saw one signed request could reuse
-- its headers with a body of their choosing. Each nonce is therefore bound, on first sight, to a
-- digest of the whole request; the same nonce again is either that same request redelivered
-- (idempotent) or a forgery (refused). Material facts are separately confirmed with the API.
--
-- Keyed by the carrier account the signature was verified under. Rows hold no body, number or
-- secret -- only the nonce, a digest, and when it was first seen -- and expire after
-- `retain_until`, long past any plausible redelivery.
CREATE TABLE carrier_webhook_nonces (
  provider text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9-]{0,31}$'),
  account_identifier text NOT NULL CHECK (char_length(account_identifier) BETWEEN 1 AND 128),
  nonce text NOT NULL CHECK (nonce ~ '^[\x21-\x7e]{1,128}$'),
  request_digest text NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  first_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  retain_until timestamptz NOT NULL,
  PRIMARY KEY (provider, account_identifier, nonce),
  CONSTRAINT carrier_webhook_nonces_retention_chk CHECK (retain_until > first_seen_at)
);

CREATE INDEX carrier_webhook_nonces_retain_until_idx ON carrier_webhook_nonces (retain_until);
