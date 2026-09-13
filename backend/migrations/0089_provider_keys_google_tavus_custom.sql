-- ---------------------------------------------------------------------------
-- Model layer M1B -- provider keys line up with the reference provider set
-- ---------------------------------------------------------------------------
--
-- Three changes to the provider catalogue, each recorded with its reason in
-- docs/MODEL_LAYER_LEDGER.md. Nothing here changes what a Call can run: none of the providers
-- touched is executable.
--
-- 1. `google` becomes one provider serving the model AND the transcriber, and accepts the Gemini
--    API key. The model half used to live under a separate `gemini` key while `google` covered
--    only the transcriber -- two keys for one Google account. Every stored `gemini` credential
--    moves to `google`; `gemini` is de-listed and stops accepting new credentials.
--
--    Moving a credential is safe for its secret: the encryption AAD binds the organization and
--    credential id (`credentialAad`), never the provider key, so the ciphertext decrypts exactly
--    as before. The identity trigger forbids changing id, org_id and created_at, none of which
--    change here.
--
-- 2. `whisper` is de-listed. It is a model served under an OpenAI key and is catalogued as the
--    `openai` transcriber's models. Stored Assistant configuration still names it, so the row
--    and its selectability stay until M2 converts that configuration.
--
-- 3. `tavus` (voice) and `custom` (transcriber and voice) get catalogue rows, so every provider
--    the reference platform offers for these kinds exists here. None is executable or selectable
--    yet. The custom MODEL stays `custom-llm` until M2 converts stored configuration.
--
-- History is deliberately NOT rewritten. `provider_usage_events` and `provider_usage_counters`
-- record what happened under the key that existed at the time, and `call_runtime_resolutions`
-- is immutable; `gemini` was never executable, so no Call ever froze it.

-- New rows. ON CONFLICT DO NOTHING keeps the file safe to re-run during a partial-restore
-- rehearsal, matching 0057 and 0067.
INSERT INTO provider_catalog_entries (id, kind, provider_key, display_name, sort_order, capabilities, accepts_credential) VALUES
  ('provider_model_google',        'model',       'google', 'Google', 70,  '{"supportsCustomCredentials": true, "supportsLanguages": true}'::jsonb, true),
  ('provider_transcriber_custom',  'transcriber', 'custom', 'Custom', 140, '{"supportsCustomEndpoint": true}'::jsonb,                             false),
  ('provider_voice_tavus',         'voice',       'tavus',  'Tavus',  190, '{}'::jsonb,                                                          false),
  ('provider_voice_custom',        'voice',       'custom', 'Custom', 200, '{"supportsCustomEndpoint": true}'::jsonb,                             false)
ON CONFLICT (kind, provider_key) DO NOTHING;

-- Applied by provider rather than by row, so it holds both for the row inserted above and for the
-- transcriber row a database already has.
UPDATE provider_catalog_entries
   SET display_name = 'Google',
       capabilities = '{"supportsCustomCredentials": true, "supportsLanguages": true}'::jsonb,
       accepts_credential = true,
       updated_at = now()
 WHERE provider_key = 'google';

-- Must follow the UPDATE above: the provider trigger refuses a credential naming a provider that
-- does not accept one, and until that statement `google` did not.
--
-- Soft-deleted credentials move too. A deleted row still names its provider for audit, and
-- leaving it under a key that no longer accepts credentials would make it the one row that
-- cannot be read back through the same rules as every other.
--
-- No default can collide: `google` accepted no credential before this migration, so no
-- organization holds a `google` default that a moved `gemini` default could clash with.
UPDATE organization_credentials
   SET provider_key = 'google', updated_at = now()
 WHERE family = 'provider' AND provider_key = 'gemini';

-- A quota is current configuration, not history: a limit set on `gemini` was a limit on this
-- Google account, and must keep applying to it. No `google` quota can exist to collide with it,
-- for the same reason no default can.
UPDATE organization_provider_quotas
   SET provider_key = 'google', updated_at = now()
 WHERE provider_key = 'gemini';

-- The maintained totals a quota check reads move WITH the quota. They are derived from the
-- immutable events, not history themselves; leaving them under `gemini` while the quota moved
-- would silently reset every moved limit to zero used for the current window. No `google` counter
-- can exist to collide with, since `google` could hold no credential and record no usage before.
UPDATE provider_usage_counters
   SET provider_key = 'google', updated_at = now()
 WHERE provider_key = 'gemini';

-- Proven, not assumed. If anything above silently matched nothing it should have matched, the
-- migration fails and rolls back rather than leaving a credential under a de-listed key.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM organization_credentials WHERE family = 'provider' AND provider_key = 'gemini') THEN
    RAISE EXCEPTION '0089: provider credentials still name gemini after moving them to google';
  END IF;
  IF EXISTS (SELECT 1 FROM organization_provider_quotas WHERE provider_key = 'gemini') THEN
    RAISE EXCEPTION '0089: provider quotas still name gemini after moving them to google';
  END IF;
  IF EXISTS (SELECT 1 FROM provider_usage_counters WHERE provider_key = 'gemini') THEN
    RAISE EXCEPTION '0089: usage counters still name gemini after moving them to google';
  END IF;
END;
$$;

-- Only now that no credential names it: de-list `gemini` and stop it accepting new credentials.
UPDATE provider_catalog_entries
   SET enabled = false, accepts_credential = false, updated_at = now()
 WHERE id = 'provider_model_gemini';

UPDATE provider_catalog_entries
   SET enabled = false, updated_at = now()
 WHERE id = 'provider_transcriber_whisper';
