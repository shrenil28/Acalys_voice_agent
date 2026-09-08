-- Phase 3A.1 Round 1: per-organization provider credentials.
--
-- Migration 0031 gave credentials a `provider` family, but nothing could create one: the
-- policy declared no kinds for the family and derived no capabilities, so the family was a
-- modelled shape with no reachable path. This migration makes it real.
--
-- The defect being closed is that every provider secret the voice runtime uses is
-- platform-level, read from process environment at worker boot:
--
--   runtime-worker.ts:250   deepgramApiKey: config.DEEPGRAM_API_KEY
--   runtime-worker.ts:251   openaiApiKey:   config.OPENAI_API_KEY
--
-- One provider account shared by every organization on the deployment, which makes per-tenant
-- cost attribution impossible, lets one tenant exhaust another's rate limit, and turns a key
-- compromise into a deployment-wide event.
--
-- This migration owns STORAGE only. Resolution at Call admission is Round 2; nothing reads a
-- provider credential yet.

-- ---------------------------------------------------------------------------
-- Provider catalogue: two new kinds, and a credential-bearing flag
-- ---------------------------------------------------------------------------
--
-- The kind CHECK admitted only four categories, so recording-storage and tracing providers had
-- nowhere to live even though the dashboard's Integrations page already renders sections for
-- both. Comparing the catalogue against the reference platform's provider index found Acalys
-- short by 29 providers and these two whole categories.

ALTER TABLE provider_catalog_entries
  DROP CONSTRAINT IF EXISTS provider_catalog_entries_kind_check;
ALTER TABLE provider_catalog_entries
  ADD CONSTRAINT provider_catalog_entries_kind_chk
    CHECK (kind IN ('transcriber', 'model', 'voice', 'phone', 'cloud', 'observability'));

-- Whether an organization may hold a credential for this provider.
--
-- DEFAULT false is the load-bearing part: every provider is credential-less until explicitly
-- declared otherwise, so a provider added to the catalogue later cannot silently become
-- credential-bearing by omission. The application's provider registry is the source of this
-- value; the column exists so the rule survives a caller that bypasses the application.
ALTER TABLE provider_catalog_entries
  ADD COLUMN accepts_credential boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN provider_catalog_entries.accepts_credential IS
  'Whether an organization credential may name this provider. Projected from provider-registry.ts, which requires a documented authenticated verification endpoint before a provider is enabled.';

-- New catalogue rows. ON CONFLICT DO NOTHING so the insert is a no-op against a database that
-- already has them, which keeps this file safe to re-run during a partial-restore rehearsal.
INSERT INTO provider_catalog_entries (id, kind, provider_key, display_name, sort_order, capabilities, accepts_credential) VALUES
  -- Transcriber
  ('provider_transcriber_openai',        'transcriber',   'openai',       'OpenAI',                   60,  '{"supportsCustomCredentials": true}'::jsonb, true),
  ('provider_transcriber_google',        'transcriber',   'google',       'Google Speech-to-Text',    70,  '{"supportsLanguages": true}'::jsonb,         false),
  ('provider_transcriber_azure',         'transcriber',   'azure',        'Azure',                    80,  '{}'::jsonb,                                  false),
  ('provider_transcriber_elevenlabs',    'transcriber',   'elevenlabs',   'ElevenLabs',               90,  '{"supportsOwnedVoices": true}'::jsonb,       true),
  ('provider_transcriber_cartesia',      'transcriber',   'cartesia',     'Cartesia',                 100, '{}'::jsonb,                                  true),
  ('provider_transcriber_soniox',        'transcriber',   'soniox',       'Soniox',                   110, '{}'::jsonb,                                  false),
  ('provider_transcriber_talkscriber',   'transcriber',   'talkscriber',  'Talkscriber',              120, '{}'::jsonb,                                  false),
  ('provider_transcriber_xai',           'transcriber',   'xai',          'xAI',                      130, '{}'::jsonb,                                  false),
  -- Model
  ('provider_model_gemini',              'model',         'gemini',       'Google Gemini',            70,  '{"supportsCustomCredentials": true}'::jsonb, true),
  ('provider_model_mistral',             'model',         'mistral',      'Mistral',                  80,  '{"supportsCustomCredentials": true}'::jsonb, true),
  ('provider_model_deepseek',            'model',         'deepseek',     'DeepSeek',                 90,  '{"supportsCustomCredentials": true}'::jsonb, false),
  ('provider_model_openrouter',          'model',         'openrouter',   'OpenRouter',               100, '{"supportsCustomCredentials": true}'::jsonb, true),
  ('provider_model_perplexity',          'model',         'perplexity',   'Perplexity',               110, '{"supportsCustomCredentials": true}'::jsonb, false),
  ('provider_model_cerebras',            'model',         'cerebras',     'Cerebras',                 120, '{"supportsCustomCredentials": true}'::jsonb, false),
  ('provider_model_deepinfra',           'model',         'deepinfra',    'DeepInfra',                130, '{"supportsCustomCredentials": true}'::jsonb, false),
  ('provider_model_xai',                 'model',         'xai',          'xAI',                      140, '{}'::jsonb,                                  false),
  ('provider_model_azure_openai',        'model',         'azure-openai', 'Azure OpenAI',             150, '{"supportsCustomEndpoint": true}'::jsonb,    false),
  ('provider_model_anthropic_bedrock',   'model',         'anthropic-bedrock', 'Anthropic on Bedrock',160, '{}'::jsonb,                                  false),
  ('provider_model_inflection_ai',       'model',         'inflection-ai','Inflection AI',            170, '{}'::jsonb,                                  false),
  ('provider_model_minimax',             'model',         'minimax',      'MiniMax',                  180, '{}'::jsonb,                                  false),
  -- Voice
  ('provider_voice_hume',                'voice',         'hume',         'Hume',                     100, '{}'::jsonb,                                  false),
  ('provider_voice_inworld',             'voice',         'inworld',      'Inworld',                  110, '{}'::jsonb,                                  false),
  ('provider_voice_microsoft',           'voice',         'microsoft',    'Microsoft',                120, '{}'::jsonb,                                  false),
  ('provider_voice_minimax',             'voice',         'minimax',      'MiniMax',                  130, '{}'::jsonb,                                  false),
  ('provider_voice_neuphonic',           'voice',         'neuphonic',    'Neuphonic',                140, '{}'::jsonb,                                  false),
  ('provider_voice_sesame',              'voice',         'sesame',       'Sesame',                   150, '{}'::jsonb,                                  false),
  ('provider_voice_smallest_ai',         'voice',         'smallest-ai',  'Smallest AI',              160, '{}'::jsonb,                                  false),
  ('provider_voice_wellsaid',            'voice',         'wellsaid',     'WellSaid',                 170, '{}'::jsonb,                                  false),
  ('provider_voice_xai',                 'voice',         'xai',          'xAI',                      180, '{}'::jsonb,                                  false),
  -- Cloud storage: recording destinations
  ('provider_cloud_aws_s3',              'cloud',         'aws-s3',       'AWS S3',                   10,  '{"storage": true}'::jsonb,                   false),
  ('provider_cloud_gcp_storage',         'cloud',         'gcp-storage',  'Google Cloud Storage',     20,  '{"storage": true}'::jsonb,                   false),
  ('provider_cloud_cloudflare_r2',       'cloud',         'cloudflare-r2','Cloudflare R2',            30,  '{"storage": true}'::jsonb,                   false),
  ('provider_cloud_supabase',            'cloud',         'supabase',     'Supabase',                 40,  '{"storage": true}'::jsonb,                   false),
  -- Observability: trace destinations
  ('provider_observability_langfuse',    'observability', 'langfuse',     'Langfuse',                 10,  '{"tracing": true}'::jsonb,                   false),
  -- The managed voice, which had no catalogue row at all. `acalys` was selectable in the
  -- Assistant schema and executable by ProviderVoiceAdapter while being absent from the
  -- catalogue, so the one voice provider this deployment can actually drive was the one it
  -- never advertised.
  ('provider_voice_acalys',              'voice',         'acalys',       'Acalys',                   10,  '{"managed": true}'::jsonb,                   false)
ON CONFLICT (kind, provider_key) DO NOTHING;

-- De-list the superseded managed-voice row.
--
-- `vapi` is the key this catalogue was seeded with; `acalys` is what the Assistant schema, the
-- runtime and ProviderVoiceAdapter actually use, and no adapter has ever driven `vapi` -- the
-- old private EXECUTABLE_VOICE_PROVIDERS set contained `acalys`, `deepgram` and `openai`. So
-- this row advertised a provider every Call would refuse.
--
-- Disabled rather than deleted: stored Assistant configuration still contains `vapi`, and
-- 0031's trigger requires a credential's provider to exist in this table. Leaving it enabled
-- beside the new row would show a customer two identically named Acalys voice cards, one of
-- which cannot run.
UPDATE provider_catalog_entries
   SET enabled = false, updated_at = now()
 WHERE id = 'provider_voice_vapi' AND enabled;

-- Applied AFTER the insert, and by provider rather than by row, so it holds for both paths:
-- rows this migration adds, and rows a database already had. Running it first would have left
-- every newly inserted provider depending on the literal in its own INSERT and nothing else --
-- one edit away from a provider that accepts credentials in a fresh database and refuses them
-- in an upgraded one.
UPDATE provider_catalog_entries
   SET accepts_credential = true, updated_at = now()
 WHERE provider_key IN ('openai', 'anthropic', 'groq', 'mistral', 'gemini', 'openrouter',
                        'deepgram', 'assembly-ai', 'elevenlabs', 'cartesia')
   AND NOT accepts_credential;

-- ---------------------------------------------------------------------------
-- Credential kind: api_key
-- ---------------------------------------------------------------------------
--
-- Every provider enabled above authenticates with a single opaque key. That is a genuinely
-- different kind from the three the Server Configuration dialog collects -- it has no token
-- endpoint, no client id, and no scope -- so it is a new kind rather than `bearer` reused.
-- Reusing `bearer` would have made "which family is this?" answerable only by reading
-- `family`, and a single mistaken read would let a provider key authenticate an outbound
-- request to a customer's server.

ALTER TABLE organization_credentials
  DROP CONSTRAINT organization_credentials_kind_chk;
ALTER TABLE organization_credentials
  ADD CONSTRAINT organization_credentials_kind_chk
    CHECK (kind IN ('oauth2', 'hmac', 'bearer', 'api_key'));

-- Family and kind are now structurally disjoint: no credential can be both a plausible
-- server-auth credential and a plausible provider key. This is defence in depth behind the
-- family/provider CHECK 0031 added, and it is what makes a mis-read of one column survivable.
ALTER TABLE organization_credentials
  ADD CONSTRAINT organization_credentials_family_kind_chk CHECK (
    (family = 'server_auth' AND kind IN ('oauth2', 'hmac', 'bearer'))
    OR (family = 'provider' AND kind = 'api_key')
  );

ALTER TABLE organization_credentials
  DROP CONSTRAINT organization_credentials_kind_shape_chk;
ALTER TABLE organization_credentials
  ADD CONSTRAINT organization_credentials_kind_shape_chk CHECK (
    CASE kind
      WHEN 'oauth2' THEN
        token_url IS NOT NULL AND char_length(btrim(token_url)) > 0
        AND client_id IS NOT NULL AND char_length(btrim(client_id)) > 0
        AND scope IS NOT NULL
      WHEN 'hmac'    THEN token_url IS NULL AND client_id IS NULL AND scope IS NULL
      WHEN 'bearer'  THEN token_url IS NULL AND client_id IS NULL AND scope IS NULL
      -- A provider key has no OAuth2 endpoint configuration either. Absent rather than empty:
      -- an empty string would read as "configured with nothing".
      WHEN 'api_key' THEN token_url IS NULL AND client_id IS NULL AND scope IS NULL
      ELSE false
    END
  );

-- ---------------------------------------------------------------------------
-- Provider-family columns
-- ---------------------------------------------------------------------------

ALTER TABLE organization_credentials
  -- Non-secret provider configuration (a region, an account id). Plain rather than encrypted
  -- because it is not secret, and hiding it would only stop an operator identifying which
  -- provider account a Call actually used.
  ADD COLUMN provider_config jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Monotonic, incremented by rotation. The secret MATERIAL is never versioned or retained:
  -- keeping superseded provider keys would mean a rotation performed after a compromise
  -- leaves the compromised key sitting in the database. This is an identifier for attribution
  -- and support, not a history of secrets.
  ADD COLUMN secret_version integer NOT NULL DEFAULT 1,
  -- Which credential a Call uses when nothing names one explicitly. Exactly one per
  -- (organization, provider) may hold it, enforced by index below rather than by service code.
  ADD COLUMN is_default boolean NOT NULL DEFAULT false,
  ADD COLUMN verification_status text NOT NULL DEFAULT 'unverified',
  ADD COLUMN verified_at timestamptz,
  ADD COLUMN verification_checked_at timestamptz,
  -- A bounded machine-readable code, never a provider response body: an upstream error page
  -- can contain anything, including the key that was just sent to it.
  ADD COLUMN verification_failure_code text;

ALTER TABLE organization_credentials
  ADD CONSTRAINT organization_credentials_secret_version_chk CHECK (secret_version >= 1);

ALTER TABLE organization_credentials
  ADD CONSTRAINT organization_credentials_provider_config_object_chk
    CHECK (jsonb_typeof(provider_config) = 'object');

-- The provider-only columns must be inert for server_auth credentials. Without this, a
-- server_auth row could be marked default for a provider it does not belong to, or carry
-- verification state that nothing ever set.
ALTER TABLE organization_credentials
  ADD CONSTRAINT organization_credentials_server_auth_shape_chk CHECK (
    family <> 'server_auth'
    OR (
      provider_config = '{}'::jsonb
      AND is_default = false
      AND verification_status = 'unverified'
      AND verified_at IS NULL
      AND verification_checked_at IS NULL
      AND verification_failure_code IS NULL
    )
  );

ALTER TABLE organization_credentials
  ADD CONSTRAINT organization_credentials_verification_status_chk
    CHECK (verification_status IN ('unverified', 'verified', 'failed'));

-- Each status must be internally consistent, so a row can never claim to be verified without
-- recording when, or claim to have failed without recording why.
--
--   verified    the provider positively accepted the key; nothing failed, so no code
--   failed      the provider positively rejected it; a reason is mandatory
--   unverified  no answer either way. verified_at must be absent; a code is OPTIONAL because
--               "never checked" and "checked, but the provider was unreachable" are both
--               genuinely unverified and are distinguished by whether a code is present.
ALTER TABLE organization_credentials
  ADD CONSTRAINT organization_credentials_verification_shape_chk CHECK (
    CASE verification_status
      WHEN 'verified'   THEN verified_at IS NOT NULL AND verification_failure_code IS NULL
                             AND verification_checked_at IS NOT NULL
      WHEN 'failed'     THEN verified_at IS NULL AND verification_failure_code IS NOT NULL
                             AND verification_checked_at IS NOT NULL
      WHEN 'unverified' THEN verified_at IS NULL
      ELSE false
    END
  );

ALTER TABLE organization_credentials
  ADD CONSTRAINT organization_credentials_failure_code_chk CHECK (
    verification_failure_code IS NULL
    OR verification_failure_code ~ '^[a-z][a-z0-9_]{0,62}$'
  );

COMMENT ON COLUMN organization_credentials.verification_status IS
  'Only an authoritative provider rejection produces failed. An unreachable provider leaves the credential unverified with a failure code, because absence of evidence is not evidence the key is bad -- and refusing the write would mean a customer cannot onboard during a provider outage.';

-- ---------------------------------------------------------------------------
-- One default per organization per provider
-- ---------------------------------------------------------------------------
--
-- An organization may hold several credentials for one provider; separate keys per environment
-- is ordinary practice. That makes "which key does a Call use?" a real question, and leaving it
-- implicit is how a Call quietly bills the wrong account. A partial unique index answers it
-- structurally: two defaults cannot exist, so selection can never be ambiguous.
CREATE UNIQUE INDEX organization_credentials_provider_default_uidx
  ON organization_credentials (org_id, provider_key)
  WHERE family = 'provider' AND is_default AND deleted_at IS NULL;

-- Round 2's selection path: "the credentials this organization holds for this provider".
CREATE INDEX organization_credentials_org_provider_idx
  ON organization_credentials (org_id, provider_key)
  WHERE family = 'provider' AND deleted_at IS NULL;

-- ---------------------------------------------------------------------------
-- A provider credential may only name a provider that accepts one
-- ---------------------------------------------------------------------------
--
-- 0031's trigger checked only that the provider EXISTS in the catalogue. Every carrier and
-- every platform-managed provider exists there too, so without this a direct-SQL writer could
-- create a `twilio` provider credential -- duplicating carrier secrets that already live,
-- encrypted and number-bound, in the Phone Number registration domain.
CREATE OR REPLACE FUNCTION acalys_credential_provider_is_known(in_family text, in_provider_key text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
AS $$
BEGIN
  IF in_family <> 'provider' THEN RETURN true; END IF;
  RETURN EXISTS (
    SELECT 1 FROM provider_catalog_entries p
     WHERE p.provider_key = in_provider_key
       AND p.accepts_credential
  );
END;
$$;

COMMENT ON FUNCTION acalys_credential_provider_is_known(text, text) IS
  'A provider-family credential must name a catalogue provider that accepts credentials. Checked by relation so enabling a provider needs no migration here.';

-- ---------------------------------------------------------------------------
-- Secret version is monotonic
-- ---------------------------------------------------------------------------
--
-- Rotation advances the version by exactly one. Nothing may rewind it: a version that could
-- move backwards would make two different secrets share an identifier, which is precisely what
-- the column exists to prevent. Enforced here rather than in the service because attribution
-- evidence that a direct UPDATE can forge is not evidence.
CREATE OR REPLACE FUNCTION acalys_guard_credential_secret_version() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.secret_version < OLD.secret_version THEN
    RAISE EXCEPTION 'credential secret_version cannot regress' USING ERRCODE = '23514';
  END IF;
  IF NEW.secret_version > OLD.secret_version + 1 THEN
    RAISE EXCEPTION 'credential secret_version cannot skip' USING ERRCODE = '23514';
  END IF;
  -- A version bump asserts the secret material changed. Advancing it without replacing the
  -- ciphertext would record a rotation that never happened.
  IF NEW.secret_version = OLD.secret_version + 1
     AND NEW.client_secret_ciphertext = OLD.client_secret_ciphertext THEN
    RAISE EXCEPTION 'credential secret_version advanced without replacing the secret' USING ERRCODE = '23514';
  END IF;
  -- And the converse: replacing the ciphertext IS a rotation and must be counted. Without
  -- this, an in-place secret swap would leave the version -- and therefore every attribution
  -- record pointing at it -- describing a secret that no longer exists.
  --
  -- With ONE exception, which is not a loophole but the other legitimate reason a ciphertext
  -- changes: ENCRYPTION KEY rotation. `EncryptionRotationService` re-encrypts the same
  -- plaintext under a new key, so the ciphertext changes while the secret does not -- and
  -- advancing secret_version there would be the actual error, since it would claim the
  -- customer's key had been replaced when it had not.
  --
  -- The two are distinguishable by shape. A key re-encryption writes ciphertext, IV, tag and a
  -- DIFFERENT key_version, and touches nothing else. A secret rotation always stamps
  -- secret_rotated_at. So a ciphertext change with no version advance is permitted only when
  -- it moves the row to another key and leaves the rotation timestamp alone.
  IF NEW.client_secret_ciphertext <> OLD.client_secret_ciphertext
     AND NEW.secret_version = OLD.secret_version
     AND NOT (
       NEW.key_version IS DISTINCT FROM OLD.key_version
       AND NEW.secret_rotated_at = OLD.secret_rotated_at
     ) THEN
    RAISE EXCEPTION 'credential secret replaced without advancing secret_version' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER organization_credentials_secret_version_trigger
BEFORE UPDATE ON organization_credentials
FOR EACH ROW EXECUTE FUNCTION acalys_guard_credential_secret_version();

COMMENT ON COLUMN organization_credentials.secret_version IS
  'Monotonic, advanced by rotation, database-enforced against regression and against advancing without a real secret change. Identifies WHICH secret an attribution record refers to; superseded secret material is never retained.';
