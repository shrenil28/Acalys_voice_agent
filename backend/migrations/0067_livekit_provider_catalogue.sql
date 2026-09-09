-- ---------------------------------------------------------------------------
-- Round 5b -- LiveKit becomes a provider an organization can hold a credential for
-- ---------------------------------------------------------------------------
--
-- LiveKit was infrastructure with no catalogue row: the deployment read a single
-- `(url, key, secret)` triple from its environment and every organization's media lived in
-- that one project. Making a project something a customer can bring means the provider has to
-- exist in the catalogue, because migration 0031's trigger requires every credential's
-- provider to be catalogued before a row may name it.
--
-- `accepts_credential` is true, but note what that does NOT mean here. Round 1 enabled a
-- provider only once it had a documented authenticated verification endpoint. LiveKit has no
-- usable one: it authenticates with a JWT signed from the key AND the secret together, while a
-- verification probe receives only the secret and therefore cannot mint one. The registry
-- records that in `unverifiableReason`, and the check that actually protects a Call happens at
-- save time instead -- a project this deployment runs no media worker for is refused outright,
-- because a room created there would never be joined and the Call would ring forever.

INSERT INTO provider_catalog_entries (id, kind, provider_key, display_name, sort_order, capabilities, accepts_credential) VALUES
  ('provider_cloud_livekit', 'cloud', 'livekit', 'LiveKit', 5,
   '{"realtimeMedia": true, "bringYourOwnProject": true}'::jsonb, true)
ON CONFLICT (kind, provider_key) DO NOTHING;
