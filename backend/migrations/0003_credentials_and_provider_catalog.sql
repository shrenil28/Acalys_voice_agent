CREATE TABLE organization_credentials (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  deleted_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  normalized_name text NOT NULL CHECK (char_length(normalized_name) BETWEEN 1 AND 120),
  token_url text NOT NULL CHECK (char_length(token_url) BETWEEN 1 AND 2048 AND token_url ~* '^https://'),
  client_id text NOT NULL CHECK (char_length(btrim(client_id)) BETWEEN 1 AND 512),
  scope text NOT NULL DEFAULT '' CHECK (char_length(scope) <= 4000),
  client_secret_ciphertext text NOT NULL CHECK (char_length(client_secret_ciphertext) > 0),
  client_secret_iv text NOT NULL CHECK (char_length(client_secret_iv) > 0),
  client_secret_tag text NOT NULL CHECK (char_length(client_secret_tag) > 0),
  key_version integer NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  secret_rotated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX organization_credentials_org_name_uidx
  ON organization_credentials(org_id, normalized_name)
  WHERE deleted_at IS NULL;
CREATE INDEX organization_credentials_org_created_idx
  ON organization_credentials(org_id, created_at DESC)
  WHERE deleted_at IS NULL;

-- Credential identity and ciphertext are security boundaries. API operations may replace the
-- secret by deleting/re-creating a credential in this first contract, but must never re-parent
-- an existing encrypted secret to another tenant/id where its authenticated-encryption AAD
-- would no longer match.
CREATE OR REPLACE FUNCTION enforce_organization_credential_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.org_id IS DISTINCT FROM OLD.org_id
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'organization credential identity fields are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER organization_credentials_identity_trigger
BEFORE UPDATE ON organization_credentials
FOR EACH ROW EXECUTE FUNCTION enforce_organization_credential_identity();

CREATE TABLE provider_catalog_entries (
  id text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('transcriber', 'model', 'voice', 'phone')),
  provider_key text NOT NULL CHECK (char_length(provider_key) BETWEEN 1 AND 80),
  display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 120),
  enabled boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  capabilities jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT provider_catalog_kind_key_uidx UNIQUE (kind, provider_key)
);

CREATE INDEX provider_catalog_kind_order_idx
  ON provider_catalog_entries(kind, enabled DESC, sort_order ASC, display_name ASC);

-- Stable provider *families* come from the frontend type unions / requirements. Volatile model
-- and voice inventories are intentionally not hard-coded here; later provider sync workers will
-- populate dedicated dynamic catalogues without requiring an API-contract change.
INSERT INTO provider_catalog_entries (id, kind, provider_key, display_name, sort_order, capabilities) VALUES
  ('provider_transcriber_deepgram',     'transcriber', 'deepgram',      'Deepgram',      10, '{"supportsLanguages": true}'::jsonb),
  ('provider_transcriber_assembly_ai',  'transcriber', 'assembly-ai',   'AssemblyAI',    20, '{"supportsLanguages": true}'::jsonb),
  ('provider_transcriber_whisper',      'transcriber', 'whisper',       'Whisper',       30, '{"supportsLanguages": true}'::jsonb),
  ('provider_transcriber_gladia',       'transcriber', 'gladia',        'Gladia',        40, '{"supportsLanguages": true}'::jsonb),
  ('provider_transcriber_speechmatics', 'transcriber', 'speechmatics',  'Speechmatics',  50, '{"supportsLanguages": true}'::jsonb),

  ('provider_model_openai',             'model',       'openai',        'OpenAI',        10, '{"supportsCustomCredentials": true}'::jsonb),
  ('provider_model_anthropic',          'model',       'anthropic',     'Anthropic',     20, '{"supportsCustomCredentials": true}'::jsonb),
  ('provider_model_groq',               'model',       'groq',          'Groq',          30, '{"supportsCustomCredentials": true}'::jsonb),
  ('provider_model_together',           'model',       'together',      'Together AI',   40, '{"supportsCustomCredentials": true}'::jsonb),
  ('provider_model_anyscale',           'model',       'anyscale',      'Anyscale',      50, '{"supportsCustomCredentials": true}'::jsonb),
  ('provider_model_custom_llm',         'model',       'custom-llm',    'Custom LLM',    60, '{"supportsCustomEndpoint": true}'::jsonb),

  ('provider_voice_vapi',               'voice',       'vapi',          'Acalys',        10, '{}'::jsonb),
  ('provider_voice_elevenlabs',         'voice',       'elevenlabs',    'ElevenLabs',    20, '{"supportsOwnedVoices": true}'::jsonb),
  ('provider_voice_playht',             'voice',       'playht',        'PlayHT',        30, '{"supportsOwnedVoices": true}'::jsonb),
  ('provider_voice_azure',              'voice',       'azure',         'Azure',         40, '{}'::jsonb),
  ('provider_voice_cartesia',           'voice',       'cartesia',      'Cartesia',      50, '{}'::jsonb),
  ('provider_voice_deepgram',           'voice',       'deepgram',      'Deepgram',      60, '{}'::jsonb),
  ('provider_voice_openai',             'voice',       'openai',        'OpenAI',        70, '{}'::jsonb),
  ('provider_voice_rime',               'voice',       'rime',          'Rime',          80, '{}'::jsonb),
  ('provider_voice_lmnt',               'voice',       'lmnt',          'LMNT',          90, '{}'::jsonb),

  ('provider_phone_acalys',             'phone',       'acalys',        'Acalys',        10, '{"managed": true}'::jsonb),
  ('provider_phone_acalys_sip',         'phone',       'acalys-sip',    'Acalys SIP',    20, '{"sip": true}'::jsonb),
  ('provider_phone_twilio',             'phone',       'twilio',        'Twilio',        30, '{}'::jsonb),
  ('provider_phone_vonage',             'phone',       'vonage',        'Vonage',        40, '{}'::jsonb),
  ('provider_phone_telnyx',             'phone',       'telnyx',        'Telnyx',        50, '{}'::jsonb),
  ('provider_phone_byo_sip',            'phone',       'byo-sip',       'Bring Your Own SIP', 60, '{"sip": true, "managed": false}'::jsonb);
