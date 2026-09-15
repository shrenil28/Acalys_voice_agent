# Model layer program: ledger

Opened 13 September 2026. Branch `phase/model-layer-m0-ledger`, from `main` at `c981a69`.

Read this before touching the model, transcriber or voice configuration, the provider registry,
a runtime adapter, or anything that decides which model a Call speaks through.

---

## The defect this program closes

The provider **account** half of the platform is production-grade (Phase 3A.1, closed): encrypted
per-organization credentials, verification on save, accounts frozen at admission, worker-only
decryption, ownership-classified failures, voice fallback. The **model** half is not.

| Defect | Evidence |
| --- | --- |
| A model is a free string nobody checks. `gpt-4o-mni` publishes and fails in front of a caller. | `ModelConfigSchema.model` and `TranscriberConfigSchema.model` in `backend/src/modules/assistants/assistant.schemas.ts` are `z.string()`. `OpenAIModelAdapter` passes `input.model` straight to the provider. |
| There is no model, voice or language catalogue. The dashboard invents one. | `GET /dashboard/v1/catalog/providers` serves providers only. `ModelSettingsPanel.tsx`, `TranscriberSettingsPanel.tsx`, `VoiceSettingsPanel.tsx`, `features/squads/squad-metrics.ts` and `features/voice-library/voice-library-data.ts` hold hard-coded lists with made-up latency and cost figures. This is the frontend-constants problem constitution §98 names. |
| Three sources of provider truth still disagree. | Registry catalogues model 18 · transcriber 13 · voice 19. The Assistant schema accepts 6 · 5 · 10. The runtime executes 1 · 1 · 4. |
| Adapters are wired by hand. | `backend/src/bin/runtime-worker.ts` constructs `DeepgramTranscriberAdapter` and `OpenAIModelAdapter` directly. `provider-voice-adapter.ts` is an if/else over providers with its own `EXECUTABLE_VOICE_PROVIDERS` set. |
| The model reply is not streamed. | `ModelAdapter.generate()` in `runtime-adapters.ts` waits on `collect()`, so TTS cannot start until the whole reply exists. |
| There is no speech-shaping or turn-taking layer. | No chunk/format plan, no flush, no start/stop speaking plans (`runtime/effective-member/merge-policies.ts` marks both "no Acalys representation yet"), no denoising. |
| Only the voice can fall back. | `runtime-provider-recovery.ts` retries the model and transcriber but has no plan for either. |
| There are no custom providers, and BYOK is shallow. | No custom LLM, custom transcriber or custom voice. No Azure OpenAI, no Bedrock, no per-Assistant or per-Call credential. |
| Usage is wall-clock only. | `recordCallDuration` writes seconds per provider account. Tokens, characters, audio seconds and prices are not recorded. |
| Compliance mode does not reach provider selection. | `organizations.compliance_mode` (migration `0086`) governs structured-output storage only. |

---

## Target and method

**Target (user direction, 13 September 2026): parity with the reference platform at full depth.**
Every capability its model layer documents is the floor.

**Method:** capability inventory, then an Acalys-native design, then production behaviour.

- The **reference platform** is the capability source, never the architectural source.
- **Dograh** (open source) was studied as a reference for *how* a model layer is implemented. See
  "Rejected patterns" for what is deliberately not taken from it.

**Sources, retrieved 13 September 2026:**

- **Field inventory:** [`MODEL_LAYER_VAPI_INVENTORY.md`](MODEL_LAYER_VAPI_INVENTORY.md), generated from
  `https://api.vapi.ai/api-json` by `scripts/generate-vapi-model-inventory.mjs`. Regenerate it; never
  hand-edit it. The file records the spec's SHA-256, so a later diff shows exactly what changed upstream.
- **Behaviour** that the spec cannot express, taken from `docs.vapi.ai`:
  - Custom providers: `customization/custom-llm/using-your-server`, `customization/tool-calling-integration`,
    `customization/custom-transcriber`, `customization/custom-voices/custom-tts`.
  - Speech pipeline: `customization/voice-pipeline-configuration`, `customization/speech-configuration`,
    `assistants/voice-formatting-plan`, `assistants/flush-syntax`, `assistants/pronunciation-dictionaries`,
    `customization/custom-keywords`, `customization/multilingual`,
    `documentation/assistants/conversation-behavior/background-speech-denoising`.
  - Fallbacks: `voice-fallback-plan`, `customization/transcriber-fallback-plan`.
  - Providers and keys: `openai-realtime`, `providers/model/azure-openai`, `providers/model/anthropic-bedrock`,
    `customization/provider-keys`, `providers/integrations`, plus the model, transcriber and voice
    provider overviews.
  - Model intelligence: `assistants/model-intelligence/{overview,presets,metrics-methodology,understanding-cost}`.
  - Compliance: `security-and-privacy/{hipaa,zero-data-retention,eu-region}`.

---

## Configuration design rules

User direction, 13 September 2026: *unique, but with every field, easy to use, and no complexity
added only to be different.* These rules govern every round.

1. **Every field, nothing dropped.** Each inventory field has exactly one home in the Acalys shape. A
   field-coverage contract test walks the inventory and fails on any field with no mapping.
2. **Keep good names.** Where the reference name is clear (`temperature`, `maxTokens`, `voiceId`,
   `fallbackPlan`, `startSpeakingPlan`, `keyterm`), Acalys uses it.
3. **Change only what is actually confusing, and record why** in the rename table below.
4. **Simple by default, deep on demand.**
   - Only the provider plus the model or `voiceId` are required, and every default comes from the reference platform.
   - New Assistants start from the Balanced preset.
   - Advanced plans stay behind Advanced in the existing dashboard tabs.
5. **Same shape everywhere.** Primary, fallback, Squad-member override and per-Call override accept the
   identical per-provider object.
6. **No abstraction without a customer benefit.** Adding a provider means one registry entry, one
   catalogue entry, one adapter file and its tests. No plugin framework and no configuration DSL.
7. **Differentiate only where the customer feels it:**
   - errors that name the field, the allowed range and the replacement;
   - fallbacks and credentials resolved before the Call starts;
   - measured metrics rather than estimates presented as fact;
   - secrets that never leave the worker;
   - compliance that is enforced.

Reference-shaped JSON is accepted by an optional **import converter** at the API edge and converted
once. It is never a second internal model.

### Renames: the initial set

Each row is a rename the rules justify. M1/M2 may add rows; every addition needs its own reason.

| Reference | Acalys | Why |
| --- | --- | --- |
| `11labs` | `elevenlabs` | A digit-leading abbreviation of a brand name. Acalys already stores `elevenlabs` in the registry and in credentials. |
| `deep-seek` | `deepseek` | The provider's own name has no hyphen, and every other reference key follows the brand spelling. |
| `custom-llm`, `custom-transcriber`, `custom-voice` | `provider: "custom"` inside `model`, `transcriber` and `voice` | Three spellings for one idea. The kind is already the enclosing object. |
| region suffix `gpt-5.4:eastus2` | `model: "gpt-5.4"` + `region: "eastus2"` | Two facts packed into one string cannot be validated, filtered or defaulted independently. The suffix form stays accepted on import. |
| `server.secret` (legacy) | not carried | The reference marks it legacy and backward-compatible only. `credentialId` covers the same need without an inline secret. |
| `model.messages` (system message) | `model.systemPrompt` + `model.firstMessage` | One array of role-tagged messages carried two different things: the instruction the model follows and the line the Assistant opens with. Two named fields say which is which, and each is validated and edited on its own. Added in M2G. |
| credential `provider` | `providerKey` | Acalys credentials name a registry entry, and `providerKey` is the registry's own term. A bare `provider` beside `kind` read as a second discriminator. Added in M2G. |

**Registry keys that differ from the reference.** Resolution of each is due in M1.

| Reference | Registry today | Proposed resolution |
| --- | --- | --- |
| `together-ai` | `together` | Keep `together`. It is clear, and credentials may already reference it. Map on import. |
| `perplexity-ai` | `perplexity` | Keep `perplexity`. Map on import. |
| `rime-ai` | `rime` | Keep `rime`. It is already Assistant-selectable. Map on import. |
| model `google` | `gemini` (model) and `google` (transcriber) | One Google AI account serves both, so the split is confusing. Converge on `google`, with `gemini` superseded (`catalogEnabled: false`, as `vapi` already is). Needs a forward migration for any stored `gemini` credential. |
| (no reference equivalent) | `whisper` (transcriber, selectable) | Superseded by `openai` transcriber models. Stop offering it, and keep the row for stored configuration. |
| `vapi` model, transcriber and voice | `acalys` (voice) | The managed Acalys offering. Model and transcriber managed variants are future catalogue entries, not new providers. |

---

## Capability gap: providers

Columns: **Cat.** = catalogued · **Sel.** = Assistant-selectable · **Exec.** = runtime-executable ·
**Key** = organization credential (`probe` verified on save · `stored` held without a probe · `none` not holdable).
Counts come from `PROVIDER_REGISTRY` on this branch.

### Model (reference 17 union members, plus `azure-openai` and `mistral` in the docs)

| Reference | Registry | Cat. | Sel. | Exec. | Key | Gap |
| --- | --- | --- | --- | --- | --- | --- |
| `openai` | `openai` | ✓ | ✓ | ✓ | probe | Streaming, `fallbackModels`, reasoning, prompt caching, region |
| `anthropic` | `anthropic` | ✓ | ✓ |  | probe | Adapter (first-party SDK), thinking |
| `anthropic-bedrock` | `anthropic-bedrock` | ✓ |  |  | none | Adapter, AWS STS credential |
| `azure-openai` (credential) | `azure-openai` | ✓ |  |  | none | Credential (endpoint, region, deployments), region routing |
| `google` | `gemini` | ✓ |  |  | probe | Key convergence, adapter, `realtimeConfig` |
| `groq` | `groq` | ✓ | ✓ |  | probe | Adapter (OpenAI-compatible) |
| `together-ai` | `together` | ✓ | ✓ |  | none | Adapter, credential |
| `anyscale` | `anyscale` | ✓ | ✓ |  | none | Adapter, credential |
| `openrouter` | `openrouter` | ✓ |  |  | probe | Adapter, selectable |
| `deepinfra` | `deepinfra` | ✓ |  |  | none | Adapter, credential |
| `perplexity-ai` | `perplexity` | ✓ |  |  | none | Adapter, credential |
| `cerebras` | `cerebras` | ✓ |  |  | none | Adapter, credential |
| `deep-seek` | `deepseek` | ✓ |  |  | none | Adapter, credential |
| `xai` | `xai` | ✓ |  |  | none | Adapter, credential |
| `mistral` (docs) | `mistral` | ✓ |  |  | probe | Adapter, selectable |
| `inflection-ai` | `inflection-ai` | ✓ |  |  | none | Adapter, credential |
| `minimax` | `minimax` | ✓ |  |  | none | Adapter, credential |
| `custom-llm` | `custom-llm` | ✓ | ✓ |  | none | Streaming contract, server/auth, SSRF |
| `vapi` | (managed) | | | | | Managed model entry (reserved) |

### Transcriber (reference 14)

| Reference | Registry | Cat. | Sel. | Exec. | Key | Gap |
| --- | --- | --- | --- | --- | --- | --- |
| `deepgram` | `deepgram` | ✓ | ✓ | ✓ | probe | Keywords/keyterm, EOT fields, redaction, `fallbackPlan` |
| `assembly-ai` | `assembly-ai` | ✓ | ✓ |  | probe | Adapter, turn-detection fields |
| `openai` | `openai` | ✓ |  |  | probe | Adapter, selectable |
| `azure` | `azure` | ✓ |  |  | none | Adapter, credential |
| `google` | `google` | ✓ |  |  | none | Adapter, credential |
| `gladia` | `gladia` | ✓ | ✓ |  | none | Adapter, credential |
| `speechmatics` | `speechmatics` | ✓ | ✓ |  | none | Adapter, credential |
| `soniox` | `soniox` | ✓ |  |  | none | Adapter, credential |
| `cartesia` | `cartesia` | ✓ |  |  | probe | Adapter, selectable |
| `11labs` | `elevenlabs` | ✓ |  |  | probe | Adapter, selectable |
| `talkscriber` | `talkscriber` | ✓ |  |  | none | Adapter, credential |
| `xai` | `xai` | ✓ |  |  | none | Adapter, credential |
| `custom-transcriber` | (absent) |  |  |  |  | WebSocket contract, `server`, SSRF |
| `vapi` | (managed) | | | | | Managed transcriber entry (reserved) |
| (none) | `whisper` | ✓ | ✓ |  | none | Supersede (see renames) |

### Voice (reference 20)

| Reference | Registry | Cat. | Sel. | Exec. | Key | Gap |
| --- | --- | --- | --- | --- | --- | --- |
| `vapi` | `acalys` | ✓ | ✓ | ✓ | none | Pronunciation dictionaries |
| `deepgram` | `deepgram` | ✓ | ✓ | ✓ | probe | `mipOptOut`, chunk plan |
| `openai` | `openai` | ✓ | ✓ | ✓ | probe | `instructions`, chunk plan |
| `11labs` | `elevenlabs` | ✓ | ✓ | ✓ | probe | style, speaker boost, latency, SSML, dictionaries |
| `cartesia` | `cartesia` | ✓ | ✓ |  | probe | Adapter, generation config, dictionaries |
| `azure` | `azure` | ✓ | ✓ |  | none | Adapter, credential |
| `playht` | `playht` | ✓ | ✓ |  | none | Adapter, credential |
| `rime-ai` | `rime` | ✓ | ✓ |  | none | Adapter, credential |
| `lmnt` | `lmnt` | ✓ | ✓ |  | none | Adapter, credential |
| `hume` | `hume` | ✓ |  |  | none | Adapter, credential |
| `inworld` | `inworld` | ✓ |  |  | none | Adapter, credential |
| `microsoft` | `microsoft` | ✓ |  |  | none | Adapter, credential |
| `minimax` | `minimax` | ✓ |  |  | none | Adapter, credential |
| `neuphonic` | `neuphonic` | ✓ |  |  | none | Adapter, credential |
| `sesame` | `sesame` | ✓ |  |  | none | Adapter, credential |
| `smallest-ai` | `smallest-ai` | ✓ |  |  | none | Adapter, credential |
| `wellsaid` | `wellsaid` | ✓ |  |  | none | Adapter, credential |
| `xai` | `xai` | ✓ |  |  | none | Adapter, credential |
| `tavus` | (absent) |  |  |  |  | Catalogue, adapter, credential |
| `custom-voice` | (absent) |  |  |  |  | HTTP PCM contract, `server`, SSRF |
| (superseded) | `vapi` | ✓ (disabled) | ✓ |  | none | Already superseded by `acalys` |

## Capability gap: behaviour

| Capability | Reference behaviour (source) | Acalys today | Round |
| --- | --- | --- | --- |
| Model catalogue and lifecycle | Strict enums for native providers; free text for aggregators and custom; old dated models kept (spec) | None | M1–M2 |
| Parameter ranges | `temperature` 0–2, `maxTokens` 50–10000, per-provider voice and transcriber ranges (spec) | `maxTokens` 1–1,000,000; voice `speed` 0.25–4 for every provider | M2 |
| Reasoning, thinking, prompt caching | OpenAI `reasoningEffort` and `promptCacheRetention`/`Key`; Anthropic `thinking.budgetTokens` 1024–100000 with `maxTokens > budget` (spec) | None | M1–M2, M7 |
| Streaming model output | Custom LLM contract is SSE; TTS starts on partial text (docs) | `collect()` | M3 |
| Chunk and format plan | `minCharacters` 1–80, 15 punctuation boundaries, 14-step formatter, `numberToDigitsCutoff`, exact/regex replacements (spec, `voice-formatting-plan`) | Fixed 1,800-character splitter | M3 |
| Flush syntax | `<flush />` sends preceding text immediately (`flush-syntax`) | None | M3 |
| TTS caching | `cachingEnabled`, default true (spec) | None | M3 |
| Start-speaking plan | `waitSeconds`, smart endpointing, transcription endpointing, custom rules, with a documented priority order (`voice-pipeline-configuration`) | Deferred marker | M4 |
| Stop-speaking plan | `numWords` (0 = VAD), `voiceSeconds`, `backoffSeconds`, acknowledgement and interruption phrases (spec, docs) | Deferred marker | M4 |
| Background denoising | Smart (Krisp) plus Fourier parameters (spec, docs) | `backgroundSound` only | M4 |
| Transcriber fallback | Manual list, then auto fallback, then end; endpointing degrades to heuristic (`transcriber-fallback-plan`) | None | M5 |
| Model fallback | OpenAI `fallbackModels[]` (spec) | Retry only | M5 |
| Voice fallback | Ordered list, end when exhausted (`voice-fallback-plan`) | ✓ (max 4 voices) | M5 parity check |
| Custom LLM | OpenAI chat-completions request, SSE response, tool calls, API key or OAuth2 client credentials, `metadataSendMode`, `timeoutSeconds` (docs, spec) | Selectable, not executable | M7c |
| Custom transcriber | WebSocket `start` message, stereo 16 kHz linear16, `transcriber-response` final/partial (`custom-transcriber`) | None | M7f |
| Custom voice | POST `voice-request`; raw mono 16-bit LE PCM at the requested rate (`custom-tts`) | None | M7f |
| BYOK breadth | About 40 model-layer credential types; a validated key means the provider bills the customer (`provider-keys`) | 10 probed providers | M6 |
| Azure OpenAI | Endpoint, key, optional APIM key, region, deployment names equal to model ids, region-qualified ids, never out-of-region fallback (`azure-openai`) | None | M6 |
| Anthropic Bedrock | `aws-sts` role ARN plus optional external id, or IAM keys, over 7 regions (`anthropic-bedrock`, spec) | None | M6 |
| Custom credential | Bearer, OAuth2 or HMAC, plus optional public-key encryption plan (spec) | Server-auth credentials exist for webhooks and Tools | M6 |
| Per-Assistant and per-Call credentials | `credentialIds[]`, inline `credentials[]` (spec) | None | M6 |
| HIPAA provider enforcement | Org-level; non-compliant model, voice or transcriber rejected on configuration change (`hipaa`) | `compliance_mode` exists; storage only | M2 |
| Zero data retention | Org add-on, content not retained, metadata kept, mutually exclusive with HIPAA (`zero-data-retention`) | None | Recorded for the compliance program; out of M-scope |
| Keywords and keyterms | Deepgram `word:intensifier` integers (Nova-2 and older), `keyterm` phrases (Nova-3); AssemblyAI ≤100 keyterms ≤50 chars (`custom-keywords`) | None | M2, M7d |
| Multilingual | Auto-detect on Deepgram `multi`, Google, Gladia; Azure `multilingual-auto` voice (`multilingual`) | None | M1–M2 |
| Pronunciation dictionaries | ElevenLabs phoneme/alias, Cartesia sounds-like/IPA on sonic-3 (`pronunciation-dictionaries`) | None | M7e |
| Presets and metrics | Balanced (default), High Intelligence, Ultra Fast, Cost Saver; weekly latency medians, cost estimates, quality scores (`model-intelligence/*`) | Fabricated frontend figures | M9 |
| Voice library | Browse, filter, preview, copy voice id (voice overview) | Fixture-backed frontend | M10, M12 |
| Realtime speech-to-speech | OpenAI Realtime (voice restrictions, no transcriber, no KB); Gemini Live (`openai-realtime`, spec) | None | M11 |
| Usage and cost | Per component: audio minutes, tokens, characters (`understanding-cost`) | Seconds per account | M8 |
| EU region and data residency | One region per organization, isolated endpoints (`eu-region`) | Deployment-level concern | Recorded; not a model-layer round |

## Where the reference docs and spec disagree

Found while building the inventory. Where they conflict, **the spec is authoritative for shape** and the
**docs for behaviour**. Each divergence is resolved deliberately in the named round, never by
whichever source was read last.

| Topic | Docs say | Spec says | Resolution |
| --- | --- | --- | --- |
| Krisp smart endpointing | A provider, with `threshold` 0–1 (default 0.5) | `smartEndpointingPlan` is one of `vapi`, `livekit`, `custom-endpointing-model`; there is no Krisp schema | M4: support audio-based endpointing as a documented capability; confirm the field shape before publishing it |
| Smart denoising default | `smartDenoisingPlan.enabled` default `false` | default `true` | M4: default **off**. Silently altering a caller's audio is the conservative thing not to do |
| Deepgram `eotThreshold` | Guidance mentions 0.9–1.0 | max `0.9` | M2: enforce the spec range |
| Custom TTS sample rates | Required-field table lists 8000/16000/22050/24000 | (not in spec); the docs' own sample server also accepts 44100 | M7f: request only the four documented rates |
| Model provider count | 18 (includes `azure-openai`, `mistral`) | 17 union members | Azure OpenAI is a credential plus region routing on `openai`; Mistral needs its own model schema in M1 |
| Voice provider count | 18 | 20 (adds `custom-voice`, `tavus`) | Both are in scope |
| Transcriber provider count | 12 | 14 (adds `custom-transcriber`, `vapi`) | Both are in scope; `vapi` maps to a managed entry |

---

## Rejected patterns

Taken from Dograh as a code reference and deliberately **not** adopted. Each would regress something
Acalys already guarantees.

| Pattern | Why rejected |
| --- | --- |
| Provider API keys stored as plaintext JSON in an organization configuration row | Phase 3A.1 guarantees AES-256-GCM with bound AAD and worker-only decryption. |
| `api_key: str \| list[str]` with `random.choice` on every read | Load spreading that silently changes which account pays per request, and cannot be frozen into Call history. |
| `model: str` everywhere, with `allow_custom_input` on every field | This is the free-string defect this program closes. Custom input is a per-provider decision with a recorded reason. |
| if/elif factories keyed on the provider string | A missed branch is a runtime 400, not a build failure. Registrations must equal the registry's executable kinds by test. |
| No cross-provider fallback | Acalys already has voice fallback; the program extends it. |
| Mutable organization configuration applied directly to runs | Acalys admits a frozen published version and never reads drafts at runtime. |

---

## Round plan

One round per branch and PR, accepted only on green merged CI.
**Order rule (approved 13 September 2026):** the adapter factory and streaming contract (M3) come
before provider breadth (M7).

| Round | Scope |
| --- | --- |
| **M0** | This ledger, the generated inventory and its generator. Docs and tooling only. |
| M1 | Catalogue: registry breadth to the reference provider set; models, voices and languages with capabilities, lifecycle, `customModelPolicy`, HIPAA eligibility, regions; `model_catalog_entries` projection with a sync test; catalogue endpoint; key-naming resolutions above. |
| M2 | Per-provider configuration schemas at reference ranges and defaults; field-coverage test; import converter; publish and admission gates; compliance-mode provider enforcement including fallbacks and Squad members. |
| M3 | Adapter factory; streaming `ModelAdapter`; per-provider voice adapters; chunk/format engine; flush; TTS cache. |
| M4 | Endpointing engine, stop-speaking plan, `waitSeconds`, denoising; removes the deferred markers with Squad merge semantics. |
| M5 | Transcriber fallback (manual and auto), model `fallbackModels`, voice-plan parity. |
| M6 | BYOK depth: credential breadth, Azure OpenAI with region routing, Bedrock STS, custom credential, per-Assistant and per-Call credentials, customer-paid usage. |
| M7a–f | Provider breadth waves: the OpenAI-compatible family; Anthropic, Bedrock and Google; custom LLM; transcribers; voices; custom transcriber and custom voice. |
| M8 | Metering (tokens, characters, audio seconds), append-only prices, admission quotas, per-turn latency. |
| M9 | Presets and weekly performance metrics measured from Acalys Calls. |
| M10 | Provider resource sync (voice libraries, model-list drift) and the voice-library endpoint. |
| M11 | Realtime speech-to-speech (OpenAI Realtime, Gemini Live). |
| M12 | Dashboard onto the backend catalogue with no visual redesign. |

## Decisions (settled 13 September 2026)

1. **Off-catalogue models.**
   - A new publish is refused.
   - Already-published versions are still admitted, with an internal `model.catalog.unlisted` event.
   - Deprecated models stay selectable. Only `retired` models are refused at admission.
   - Bring-your-own models (custom LLM and the free-text providers) are never catalogue-checked. They are validated only for URL, SSRF and credential resolution.
2. **Free-text model names.** Allowed for custom LLM, OpenRouter, Together, DeepInfra, Anyscale and Perplexity. Every other provider uses a strict catalogue.
3. **Order.** M3 before M7.

## Invariants this program must not break

These are already true and already tested. Every round keeps them.

- The managed `acalys` voice bills Acalys' platform Deepgram account, never an organization's own Deepgram key.
- Verification-on-save has three outcomes: an authoritative 401 refuses, and everything else stores `unverified` with a reason.
- `PROVIDER_REGISTRY` and `provider_catalog_entries` are held equal by an integration test; never add a provider to only one.
- The worker receives secrets as a lookup function, never as a serializable record of keys.
- Recovery is refused once audio has reached the caller.
- Published snapshot fields added later are optional with no default, because snapshots are hashed.
- A credential deleted between admission and execution is refused, never replaced by the platform account.

---

## M0 result

**Produced:**

- `docs/MODEL_LAYER_LEDGER.md`: this document.
- `docs/MODEL_LAYER_VAPI_INVENTORY.md`: the generated field inventory covering every model, transcriber
  and voice schema, their fallback, chunk, format, server and auth sub-schemas, the speech-pipeline plans,
  and every model-layer credential DTO.
- `scripts/generate-vapi-model-inventory.mjs`: the dependency-free generator.

**Evidence** (labels per the constitution: implemented / executed-pass / executed-fail / unverified):

| Check | Result |
| --- | --- |
| Generator runs against the live spec | executed-pass |
| Output deterministic for a fixed spec (generated twice from one saved copy, byte-identical) | executed-pass |
| Registry counts in the gap tables read from `PROVIDER_REGISTRY` on this branch, not from memory | executed-pass |
| `scripts/verify-repository.sh` on a CI-equivalent checkout (tracked files plus this round's new files only) | executed-pass. It fails in a developer working tree, but only on the git-ignored `backend/node_modules/@ffmpeg-installer/ffmpeg/.env`; that path is not part of any checkout |
| Ledger's docs-vs-spec claims re-read from the generated inventory (`SmartDenoisingPlan.enabled` default `true`; `smartEndpointingPlan` has no Krisp member; `eotThreshold` max 0.9) | executed-pass |
| Canonical CI on the PR head | unverified until the PR runs |

**Known limitations:** none for a docs-and-tooling round. Every gap above is scheduled into a named
round; none is deferred without one.

---

## M1A: model catalogue foundation

Branch `phase/model-layer-m1-catalogue`, stacked on M0 (#43).

M1 is split in two, because its halves have different blast radius:

- **M1A** adds a read-only catalogue. It touches no stored data.
- **M1B** changes provider rows and keys (`gemini` → `google`, superseding `whisper`, new `tavus` and
  custom-provider rows). Those touch stored credentials and Assistant configuration.

### What M1A adds

**`GET /dashboard/v1/catalog/models?kind=&provider=`**
- One entry per enabled model, transcriber or voice provider: its models, languages and voice ids.
- Each list says whether a value outside it is accepted (`acceptsUnlisted`).
- Same session, dashboard-origin and `catalog:read` boundary as the provider catalogue.
- A provider with no authoritative lists is served with `source: "none"` and a reason, never with invented lists.

**`backend/src/modules/model-catalog/reference-catalog.generated.ts`**
- Emitted by the M0 generator from the same spec as the inventory.
- Holds only what a customer picks from a list, for all 51 reference providers.

**`backend/src/modules/model-catalog/model-registry.ts`**
- Lines the reference lists up with `PROVIDER_REGISTRY`.
- Every mismatch is a named entry with a reason: aliases, reference providers not yet catalogued, and Acalys providers with no reference lists.

### Decisions taken in M1A

| Decision | Why |
| --- | --- |
| **No `model_catalog_entries` table.** The catalogue is code-owned and served from code. | `provider_catalog_entries` exists because a database trigger checks credentials against it. Nothing in the database consumes model identity, and a projection would need a migration every time a provider ships a model. Operators keep the ability to withdraw a provider without a deploy: the endpoint honours that provider's `enabled` row, which an integration test proves. |
| **`acceptsUnlisted` is read from the reference schema, not decided per provider.** | A closed enum there is a closed list here; an enum alongside a free string, or a bare string, is open. This follows decision 2 exactly and extends it to transcribers and voices with no judgement call. Deepgram transcriber models and most voice ids are open; OpenAI, Anthropic and Google models are closed. |
| **Lifecycle (deprecated/retired) and model capabilities are not in M1A.** | Neither exists in the reference data, and inventing them would contradict "`null` beats fabricated". They arrive in M2 with the publish gate that consumes them, each sourced from the provider's own documentation. |
| **Existing Acalys keys stand; reference spellings are aliases.** | `together`, `perplexity` and `rime` are already stored in Assistant configuration and credentials, and migrations are forward-only. `gemini` is aliased from the reference `google` until M1B converges it. |

### Findings for later rounds

- **The default transcriber model is stored as the display label `"Nova 3"`,** not Deepgram's id `nova-3`
  (`assistant.defaults.ts`). Deepgram's list is open, so it is not refused, but M2 must normalize stored
  labels to ids before any publish gate compares them. A unit test records the gap.
- **The reference platform accepts a Mistral credential but publishes no Mistral model schema.** Mistral is
  served with `source: "none"` until its adapter brings its own list (M7a).

### M1A result

| Check | Result |
| --- | --- |
| Backend typecheck and production build (the generated file compiles and is emitted) | executed-pass |
| Backend lint | executed-pass |
| `tests/unit/model-catalog.spec.ts`: placement, aliases, reasons, value coverage, uniqueness, spec and data digests, defaults (12) | executed-pass |
| Full unit and contract suites | executed-pass |
| `tests/integration/model-catalog.e2e.spec.ts` plus `credentials-and-catalog.e2e.spec.ts` against real PostgreSQL: 401 without a session, viewer read, closed vs open lists, `source: "none"`, filters, 422s, operator-disabled provider withdrawn without a deploy (18) | executed-pass |
| Generator output (Markdown and TypeScript) byte-identical across runs from one spec | executed-pass |
| Mutation: drop the `rime-ai` alias | executed-fail as intended. The placement and stale-reason tests fail |
| Mutation: flip OpenAI's model list to open-ended inside the generated file | executed-fail as intended. The data-digest and default-model tests fail. Before the digest was added, only the default-model test caught it; that gap is closed |
| `scripts/verify-repository.sh` on a CI-equivalent checkout (tracked plus new files) | executed-pass |
| Canonical CI on the PR head | unverified until the PR runs |

**Known limitations:** none within M1A's scope. M1B and M2 own the items listed above.

---

## M1B: provider keys line up with the reference provider set

Branch `phase/model-layer-m1b-provider-keys`, stacked on M1A (#44). Migration `0089_provider_keys_google_tavus_custom.sql`.

M1B changes no runtime behaviour: none of the providers it touches is executable. It resolves every
registry-key mismatch M0 recorded, except the ones that need stored Assistant configuration converted,
which belong to M2.

### What changed and why

| Change | Why |
| --- | --- |
| **`google` serves the model and the transcriber, and accepts the Gemini API key.** | The reference platform's `google` model and `google` transcriber are both Gemini models behind one single-key credential (inventory: `GoogleModel`, `GoogleTranscriber`, `CreateGoogleCredentialDTO`). Two Acalys keys for one account would make a customer store the same key twice. |
| **`gemini` is superseded.** It is de-listed, refuses new credentials, and its row stays. | Historical usage rows name it; a catalogue row keeps that history resolvable. |
| **Stored `gemini` credentials, quotas and usage counters move to `google`.** | A credential and a quota are current state and must keep applying to the account. Counters are the maintained totals a quota check reads; moving a quota without its counter would silently reset a moved limit to zero used. Usage events are immutable history and stay under the key that existed at the time. |
| **`whisper` is de-listed but stays selectable.** | Its models are catalogued as the `openai` transcriber's. Stored Assistant configuration still names it until M2 converts that configuration. |
| **`tavus` (voice) and `custom` (transcriber, voice) get catalogue rows.** Neither is executable or selectable, and neither accepts a provider credential. | Every provider the reference platform offers for these kinds now exists. `custom` is one provider across kinds, per the rename table. The custom model stays `custom-llm` until M2 converts stored configuration. |

The model catalogue follows automatically:
- Reference `google` maps straight onto `google`, with no alias.
- `custom-transcriber` and `custom-voice` alias onto `custom`.
- `tavus` maps directly.
- `gemini` is served as `source: "none"`, with its supersession reason.
- Only the managed `vapi` model and transcriber remain uncatalogued, with reasons.

### Why the migration is safe

- **Secrets stay decryptable.** The encryption AAD binds `(org_id, credential_id)` (`credentialAad`), never
  `provider_key`, so a moved credential decrypts exactly as before. The identity trigger forbids changing
  `id`, `org_id` and `created_at`, and none of them change.
- **Order is forced by the database.** `google` accepts credentials before any credential moves (the provider
  trigger would refuse otherwise), and `gemini` stops accepting only after none remain.
- **No default, quota or counter can collide.** `google` could hold no credential and record no usage
  before 0089, so no organization has a `google` default, quota or counter to clash with a moved one.
- **Fails closed.** A guard block raises and rolls the migration back if any `gemini` credential, quota or
  counter survives the move.
- **No Call history affected.** `gemini` was never executable, so no `call_runtime_resolutions` row can
  have frozen it.

### Deploy-order note

`docs/DEPLOYMENT_ORDERING_CONTRACT.md` already covers the mixed-version window this migration creates.
- **Order.** Migrations run as a job before application processes start, and traffic arrives only after `readyz` returns 200.
- **Old code.** An old process meeting the migrated database reports schema state `ahead` and refuses readiness (503), so it receives no traffic.
- **Backstop.** Even if an old process did serve a request to create a `gemini` credential, the database would still refuse it, because `gemini` no longer accepts credentials.

### M1B result

| Check | Result |
| --- | --- |
| Backend typecheck and lint | executed-pass |
| Full unit and contract suites (126 files, 1524 tests) | executed-pass |
| `tests/integration/provider-keys-migration-upgrade.e2e.spec.ts`: a database built at 0088 and seeded with a verified default `gemini` credential, a soft-deleted one, a second organization, an unrelated `openai` default, a quota, its counter and immutable usage history, then upgraded with 0089 (9 tests) | executed-pass |
| Upgrade checks | Every moved credential is column-for-column identical apart from `provider_key` and `updated_at`. The `openai` credential is untouched. Quota and counter moved together; history unchanged. New `gemini` refused; new `google` accepted. A moved default is counted by the default uniqueness index. `tavus` and `custom` refuse credentials. The upgraded catalogue equals the registry projection. |
| `provider-credentials`, `credentials-and-catalog` and `model-catalog` integration suites (fresh schema, including the registry-to-table sync) | executed-pass |
| Mutation: remove the usage-counter move | executed-fail as intended. The guard aborts the migration ("usage counters still name gemini"), so it fails closed rather than silently resetting quotas |
| Mutation: remove the `display_name = 'Google'` convergence | executed-fail as intended. The upgraded-catalogue-equals-registry test fails |
| Full backend integration suite | executed-pass for 103 of 104 files (1463 tests passed, 7 skipped). One file is unverified locally: `pgvector-index.e2e.spec.ts` needs a second, pgvector-enabled PostgreSQL on port 5544 that this machine does not run, so its 7 tests were skipped. It exercises vector search, which M1B does not touch. |
| `scripts/verify-repository.sh` on a CI-equivalent checkout | executed-pass |
| Canonical CI on the PR head | unverified until the PR runs |

**Known limitations:** none within M1B's scope. M2 converts stored Assistant configuration naming `whisper`
and `custom-llm`, and moves the custom model onto `custom`.

---

## M2A: publish refuses an unlisted model, and the dashboard stops saving display names

Branch `phase/model-layer-m2a-publish-catalogue-gate`, from `main` at `398b648`.

M2 is split into sub-slices. M2A is the first because it is the only part that can be judged exactly today.
A model id is stored the way the provider spells it, so it compares directly against a closed catalogue list.

### The defect found while scoping

The dashboard saved each model's **display name** as its id:
- `AssistantsView.tsx` called `updateModelConfig(id, { model: model.name })`.
- `ModelSettingsPanel` offered a hard-coded list, 13 of whose entries were not real ids for their providers:
  all three Claude entries, both Gemini entries, `grok-4` and `gpt-instant-latest`.

A customer who picked "GPT-5.5" stored `model.model = "GPT-5.5"`. The OpenAI adapter sends that string
unchanged, so the Call failed at the provider. The picker also always opened on its first hard-coded
entry rather than the Assistant's saved model.

The transcriber panel has the same display-name bug (`{ model: model.name }`). It is **not** fixed here:
transcriber models are not judged until M2 normalizes transcriber configuration, so fixing only its picker
would change what is saved without a gate to verify it. `ProviderSelectorModal` has its own invented lists,
but nothing renders it; it is removed or rebuilt with the dashboard work in M12.

**Decision (user, 13 September 2026):** fix the model picker in the same PR as the gate.
- The alternative was a warning-only gate until M12. That would leave calls failing at the provider for longer.
- A backend-only refusal would have broken every dashboard model pick until M12.

### What M2A adds

**Backend: `model-catalog/catalogue-conformance.ts`**
- `modelCatalogueIssue` is a pure check; `assertModelPublishable` throws the error.
- **422 `MODEL_NOT_IN_CATALOG`** with `details: { field: "model.model", provider, model, catalogue }`. The
  `catalogue` value is the catalogue URL for that provider; the list itself is not inlined (OpenAI alone has over a hundred ids).
- **Passes without judging** in three cases:
  - a provider whose list accepts unlisted ids (custom LLM, Together, Anyscale);
  - a provider whose catalogue has `source: "none"`;
  - a provider with no catalogue at all.

**Where it applies:** only where a NEW published version is minted.

| Path | Judged | Why |
| --- | --- | --- |
| `publishCurrentDraft`, when it mints a version | yes | A new publish. |
| `publishCurrentDraft`, when unchanged bytes are already current | no | No version is minted. The no-op returns before the gate. |
| `publish(versionId)` for a checkpoint never published before | yes | First publication is a new publish. |
| `publish(versionId)` for a version already published | no | Decision 1: an already-published version keeps working. |
| `restore`, historical (mints a new current version) | yes | A new publish. |
| `restore` of the current version (discard draft, or repair bytes) | no | Nothing is minted. |
| Draft saves, `capture` checkpoints, `ensureBaselineForDraftTx` | no | Editing and history are never blocked; a baseline materializes existing state. |
| Call admission | no | Decision 1. Only `retired` models are refused at admission, and no model is `retired` until lifecycle data exists. |

**Dashboard: `ModelSettingsPanel` and `AssistantsView`**
- The picker reads `GET /dashboard/v1/catalog/models?kind=model` while open, and lists only providers the
  catalogue marks `selectable`.
- It saves `{ provider, model }` together.
- It shows the Assistant's saved model.
- For a provider whose list accepts unlisted ids, a typed id is offered only after that provider is chosen.
- Loading and error states keep the saved model visible.
- The invented latency, cost and intelligence figures are gone. Each row now shows what the catalogue knows:
  the provider, and whether it runs in this deployment.
- Same components and layout; no visual redesign.

### Not in M2A, and where it goes

| Item | Round |
| --- | --- |
| **Transcriber and voice checks.** Acalys stores some of them in a different shape from the reference lists (a Deepgram voice is saved as `aura-2-thalia-en`, the list names `thalia`), and comparing now would refuse valid configuration. | M2, after normalization |
| **Per-provider configuration schemas and ranges, and the field-coverage test.** | M2 |
| **Compliance-mode provider enforcement.** | M2 |
| **Converting stored `whisper`, `custom-llm` and display-name model values.** They remain editable; a publish tells the customer exactly which field to change. | M2 |
| **Call and squad `assistantOverrides` changing `model.model`.** `resolveEffectiveSquadMember` re-validates merged configuration but has no runtime caller yet, so no override can bypass the gate today. The gate must be applied to override-contributed model fields when that resolver is wired in. | M2 |
| **Region as its own field.** OpenAI's list includes 104 region-suffixed ids such as `gpt-5.4:eastus2`, which M2A compares as plain strings. | M2, with M6 |

### M2A result

| Check | Result |
| --- | --- |
| Backend typecheck and lint | executed-pass |
| Backend unit and contract suites (127 files, 1541 tests), including `catalogue-conformance.spec.ts` (17) | executed-pass |
| `assistant-versions.e2e.spec.ts`, including four M2A tests (30 across it and `model-catalog.e2e.spec.ts`) | executed-pass |
| M2A integration tests | The unlisted display-name model is refused with the field named and no version minted; saving it stays allowed; the fixed model publishes. Custom LLM publishes a free-text id. A checkpoint with an unlisted model is refused on first publish and on restore, with the pointer unmoved. A version already published with an unlisted model (inserted with a genuine content hash) can still be made current. |
| Mutation: remove the restore gate | executed-fail as intended. The checkpoint test fails |
| Mutation: remove the first-publication gate | executed-fail as intended. The checkpoint test fails |
| Frontend typecheck, lint on changed files, production build | executed-pass |
| `tests/behavior/ModelSettingsPanel.test.tsx` (7) plus `AssistantPersistence.test.tsx` | executed-pass |
| Picker behaviour tests | Shows the saved model. No fetch while closed. Lists only selectable providers' real ids. Saves provider plus id. A typed id is offered only for a chosen provider that accepts unlisted ids, and never for a closed list. A catalogue failure keeps the saved model visible. |
| Full frontend behaviour suite (38 files, 440 tests) | executed-pass |
| Full frontend structure suite on a CI-equivalent checkout (32 tests) | executed-pass. Locally it is 31 of 32: the one failure asserts no `.env.local` exists, and this machine has a git-ignored `frontend/.env.local` that no checkout contains |
| Full backend integration suite | executed-pass for 103 of 104 files (1467 passed, 7 skipped; 4 more passing than before M2A, which are the new gate tests). The one file not run is `pgvector-index.e2e.spec.ts`, which needs the pgvector PostgreSQL on port 5544 that only CI provides. |
| Canonical CI on the PR head | unverified until the PR runs |

**Known limitations:** none within M2A's scope; the table above schedules every deferred item.

---

## M2B: HIPAA mode permits only HIPAA-eligible providers

Branch `phase/model-layer-m2b-compliance-providers`, stacked on M2A (#46). #46's canonical CI could not run
when M2B was built: GitHub refused to start every job ("recent account payments have failed or your spending
limit needs to be increased"). M2B is therefore unaccepted work on unaccepted work, and is retargeted onto
`main` only after #46 merges green.

### The gap

`organizations.compliance_mode` (migration `0086`) governed structured-output storage only. An organization in
HIPAA mode could still select, publish and call any model, transcriber or voice provider. The reference
platform rejects "configuration changes that select a non-compliant provider" while HIPAA mode is on.

### What M2B adds

**`model-catalog/provider-compliance.ts`**

- **The reference HIPAA provider list**, held in the reference's own spellings with its source URL and
  retrieval date. It is mapped onto Acalys keys through the existing alias table:
  - model: anthropic, anthropic-bedrock, azure-openai, custom-llm, google, openai, together, xai;
  - voice: acalys, azure, cartesia, deepgram, elevenlabs, rime, xai;
  - transcriber: azure, cartesia, deepgram, soniox, xai.
- **Two listed providers with no Acalys row** (`anthropic-vertex`, `baseten`) are recorded with reasons. They
  become eligible automatically when their registry row lands.
- **Eligibility is per kind.** OpenAI is eligible as a model and not as a voice, exactly as listed. The custom
  transcriber and voice are not listed, so they are not eligible.
- **The error.** 422 `PROVIDER_NOT_COMPLIANT` with
  `details: { mode, issues: [{ field, kind, provider, member? }] }`: provider keys, configuration paths and
  Squad member names only, never prompt text.
- **`readComplianceModeTx`** (in `compliance-policy.service.ts`) reads the mode inside the caller's
  transaction, so no new module wiring is needed.

**Three layers.** Only the last is load-bearing.

| Layer | Where | What is judged |
| --- | --- | --- |
| **Save** | Assistant `create` (and `duplicate`, which calls it); shared `patch`; per-user `patchUserDraft`; Squad create/patch via `assertCompositionReferencesTx` | Only what the write **selects**. A section's `provider`, and every fallback voice when `fallbackPlan` is written. A voice-speed edit selects nothing, so an Assistant saved before the mode was on stays editable. A create judges all three sections (defaults included; they are eligible). An inline Squad member's providers are judged because the write defines them. |
| **Publish** | The three M2A mint points: `publishCurrentDraft`, first publication of a checkpoint, historical restore | The whole snapshot, primary plus fallbacks. |
| **Admission** | `CallService.resolveProviderAccountsTx`, which create, campaign, both dispatcher paths and inbound all call; `resolveSquadGraphTx`, for every member (saved or inline) of every saved Squad a Call reaches; `CallSquadUniverseService.freezeTx`, for every member of every transient Squad | Every snapshot the Call can run. This is what stops a version published before the mode was switched on. A dispatcher refusal dead-letters through the existing `ApiError` path rather than retrying. |

**Admission judges every provider that can become active, not only the primary selections.** A HIPAA-eligible
primary with a non-eligible alternative would otherwise pass the gate and defeat it during an outage or an override:

| What can become active after admission | Judged at admission |
| --- | --- |
| Primary transcriber, model and voice | yes |
| Every voice in `voice.fallbackPlan`, which a provider outage activates | yes, for the target, saved members, inline members and transient-Squad members |
| The Call's own `assistantOverrides` (shallow-merged into the sections) | yes, on create, campaign, both dispatcher paths (read from the Call row) |
| Squad-wide `overrides` | yes, saved and transient Squads |
| Each member's `assistantOverrides` | yes, saved and transient Squads |
| Each handoff destination's `assistantOverrides` and `squadOverrides` | yes, saved and transient Squads, walked defensively over stored JSON |
| Model and transcriber fallback plans | do not exist yet; M5 must judge them when it adds them |

The override resolver (`resolveEffectiveSquadMember`) has no runtime caller yet, so no override changes a provider
today. Overrides are judged anyway, because they are already stored with the Call: the gate must hold on the day
that resolver is wired in, not be added then. Each issue's field names its layer, e.g.
`assistantOverrides.voice.provider` or `handoffTools[0].destinations[1].assistantOverrides.model.provider`.

**Not judged:** switching the mode on. The reference platform lets the mode be enabled and then requires
non-compliant Assistants to be changed. The admission layer is what makes that safe.

**Structured-output extraction providers** (openai, anthropic, anthropic-bedrock, google, custom-llm) are all
eligible, so no extraction definition needs refusing.

### Not in M2B, and where it goes

| Item | Round |
| --- | --- |
| Zero data retention, a separate org mode that is mutually exclusive with HIPAA | Compliance program, outside the model layer |
| Knowledge-base embedding providers under HIPAA | M2, with per-provider schemas (embedding credentials are OpenAI today) |
| Showing eligibility in the dashboard picker | M12 |

### M2B result

| Check | Result |
| --- | --- |
| Backend typecheck and lint | executed-pass |
| `tests/unit/provider-compliance.spec.ts`: registry existence, placement of every reference entry, mapping, per-kind judgement, fallback paths, member tagging, override layers and handoff-destination extraction (including malformed stored JSON), write-selection semantics, error shape (17) | executed-pass |
| Backend unit and contract suites (128 files, 1558 tests) | executed-pass |
| `tests/integration/provider-compliance-enforcement.e2e.spec.ts` (11) | executed-pass |
| What those 11 prove | Off mode accepts a non-eligible provider. HIPAA mode refuses a create selecting one and accepts a defaults-only create. It refuses a patch selecting a non-eligible model or fallback voice, while a speed-only edit on a pre-HIPAA Assistant succeeds. It refuses a Squad with a non-eligible inline member, naming the member. It refuses publishing a pre-HIPAA non-compliant version, which then publishes with the mode off. At admission it refuses a Call to an Assistant published before the mode was on; a Call whose own `assistantOverrides` would replace an eligible voice; a Call whose eligible primary voice has a non-eligible fallback; a Squad Call whose member override and Squad-wide override select non-eligible providers (both layers reported in one error); and a Squad Call whose non-entry member is non-compliant. |
| 12 integration suites through the changed paths, with the mode off (assistant versions, squads, squad admission races and execution spine, arrival and dynamic-universe freeze, inbound admission, structured-output artifact plan and compliance mode) (178) | executed-pass |
| Mutation: remove the target-assistant admission check | executed-fail as intended. Only "refuses a Call to an Assistant published with a non-eligible provider before the mode was on" fails |
| Mutation: remove the saved-member admission check | executed-fail as intended. Only "refuses a Squad Call when any member, not only the entry, carries a non-eligible provider" fails; the entry member is eligible, so no other layer catches the specialist |
| Mutation: remove the Call-level `assistantOverrides` layer | executed-fail as intended. Only "refuses a Call whose own assistantOverrides would replace an eligible voice with a non-eligible one" fails |
| Mutation: remove the saved-Squad override walk (Squad-wide, member, destination) | executed-fail as intended. Only "refuses a Squad Call when a member override or the Squad-wide override would select a non-eligible provider" fails |
| Mutation: stop judging fallback voices | executed-fail as intended. Only "refuses a Call whose eligible primary voice has a non-eligible fallback, which an outage would activate" fails |
| Full backend integration suite, on the final code | executed-pass for 104 of 105 files (1478 passed, 7 skipped). The one file not run is `pgvector-index.e2e.spec.ts`, which needs the pgvector PostgreSQL on port 5544 that only CI provides. |
| Canonical CI | unverified: blocked on the GitHub Actions billing refusal that also blocks #46 |

**Known limitations:** none within M2B's scope. Acceptance is additionally gated on #46 merging green.

---

## M2C: transcriber picker saves real ids, and publish refuses an unlisted transcriber model or language

Branch `phase/model-layer-m2c-transcriber-catalogue-gate`, stacked on M2B (#47).

**Verification policy.** From 13 September 2026 GitHub Actions cannot run (free limit reached). By user direction, every
job in `.github/workflows/ci.yml` is reproduced locally on the exact head, and a PR merges once it is verified that
way. See the local verification policy.

### The defect

The transcriber panel had the M2A model-picker defect, and a worse form of it.

- **It saved a display name, and never the provider.** It stored only `model.name`: picking "Flux General English"
  stored that label under whatever provider was already set.
- **The adapter's normalization only sometimes rescued it.** The Deepgram adapter turns a label into
  `trim().toLowerCase().replace(/\s+/g, "-")`, which happens to rescue "Nova 3" (→ `nova-3`). It does not rescue
  "Flux General English" (→ `flux-general-english`), because Deepgram's real id is `flux-general-en`. A dashboard
  pick of Flux therefore failed at call time.
- **It offered providers an Assistant cannot select.** Soniox, ElevenLabs, Google, OpenAI, xAI and Talkscriber
  appeared in the list, and picking one saved its model name under the existing provider.
- **It always opened on its first hard-coded entry**, not the saved transcriber.
- **The defaults and templates held labels too.** The default transcriber model was the label `"Nova 3"`, and so
  was the dashboard template's. One template's Anthropic model, `claude-3-5-sonnet`, is not an Anthropic id either,
  so publishing an Assistant created from it would have been refused by M2A's gate.

### What M2C adds

**Backend**

- `transcriberCatalogueIssues` and `assertTranscriberPublishable` (in `catalogue-conformance.ts`).
  - Refusal: 422 `TRANSCRIBER_NOT_IN_CATALOG`, with `details: { issues: [{ field: "transcriber.model" | "transcriber.language", provider, value }], catalogue }`.
  - Each field is judged on its own. A list that accepts unlisted values (Deepgram's models and languages) is never
    judged; neither is a provider with no authoritative list (`whisper`), nor a setting the provider does not take.
- Applied at M2A's three mint points, beside the model gate: `publishCurrentDraft`, first publication of a
  checkpoint, and historical restore.
- Today it refuses only on the closed lists: `assembly-ai`, `gladia`, `speechmatics`. The executable transcriber,
  Deepgram, is open.
- `DEFAULT_TRANSCRIBER.model` is now `nova-3`, a listed Deepgram id.
- A unit test asserts both the default model and the default language are LISTED, not merely accepted. A default that
  only passes because a list is open would stop passing the day that list closes.

**Dashboard**

- **`CatalogModelPicker.tsx`:** the model picker extracted from M2A and shared by the model and transcriber panels,
  parameterized by catalogue kind and by the providers an Assistant may select for it. The two panels were the same
  picker with a different list, and both carried the same defect.
- **`ModelSettingsPanel`** uses the shared picker, with no behaviour change; M2A's picker tests pass unchanged.
- **`TranscriberSettingsPanel`** uses the shared picker for the transcriber kind:
  - it shows the saved transcriber;
  - it lists only selectable providers' real ids;
  - it saves `{ provider, model }`, which `AssistantsView` now writes;
  - its old hard-coded picker and sort options are removed;
  - **switching provider carries a language the new provider lists.** Deepgram lists `en-US`, while AssemblyAI,
    Gladia and Speechmatics list only `en`. Without this, picking one of them kept `en-US`, the new gate refused
    the publish, and nothing in the dashboard could fix it (the language picker saves nothing until M12). A
    regional language moves to its base subtag only when the provider lists it; anything else is left for the
    publish refusal to name, never guessed.
- **Templates** now store `nova-3` and `claude-3-5-sonnet-20241022`.

### Not in M2C, and where it goes

| Item | Round |
| --- | --- |
| The panel's **language picker** saves nothing today (local state only) and lists display names ("English"), so no language can be set from the dashboard. It becomes a catalogue-backed, saved picker with the languages list. | M12 |
| The panel's **fallback transcriber list** is local-only and still uses the static list. Transcriber fallback is not a real configuration yet. | M5 |
| **Existing stored labels** (e.g. `"Nova 3"`) are not rewritten. Deepgram's list is open, so they still publish, and the runtime still normalizes them. | Not needed |
| **Voice gates** | M2, after voice normalization |

### M2C result

Accepted 14 September 2026: PR #48, head `37d797d`, merged to `main` as `190d221`.

| Check | Result |
| --- | --- |
| repository-hygiene (archive copy of the exact head) | executed-pass |
| frontend: structure (32), behaviour (39 files, 447 tests, including `TranscriberSettingsPanel.test.tsx` (7)), lint, typecheck, build | executed-pass |
| backend: lint, typecheck, unit (116 files, 1463 tests), contract (12 files, 103 tests), organization creation (14), integration (105 files, 1486 tests, including the M2C publish refusal in `assistant-versions.e2e.spec.ts`), build | executed-pass |
| playwright-e2e (52 tests), no emitted media | executed-pass |
| production-boot-gateway-smoke (migrations applied twice) | executed-pass |
| containers (backend and web images) | executed-pass |
| Mutation: stop judging `transcriber.language` | executed-fail as intended. Only "refuses an unlisted model and an unlisted language on a closed list" fails |
| Mutation: judge open lists too | executed-fail as intended. Only "accepts any model and language for Deepgram" fails |
| Mutation: disable the language carry-over | executed-fail as intended. The two carry-over behaviour tests fail |

Local reproduction notes, recorded so the next round does not re-learn them:
- The signup edge rate limit lives in the shared local Redis. Repeated runs exhaust it, and the result looks like load flakiness (`waitForURL` timeouts after "Sign Up"). Each run first deletes only the `acalys:edge-rate-limit:v1:POST/dashboard/v1/auth/signup-ip:*` key; CI starts from an empty Redis.
- Migrations need the job's environment (`DASHBOARD_ORIGIN`, `CREDENTIAL_MASTER_KEY_BASE64`) even for a fresh database.

**Known limitations:** none within M2C's scope; the table above schedules every deferred item.

---

## M2D: publish refuses an unoffered voice, and the dashboard saves real provider voices

Branch `phase/model-layer-m2d-voice-catalogue-gate`.

### The defect

- **The editor saved a voice id and never the provider.** Its only voice list was twelve named Acalys voices ("Clara", "Elliot", …). Picking one on an Assistant whose provider was OpenAI or Deepgram stored `clara` under that provider, which has no such voice.
- **The named Acalys voices did nothing.** The managed `acalys` provider always speaks `ACALYS_MANAGED_VOICE_MODEL` (default `aura-2-orion-en`), whatever `voiceId` says.
- **Deepgram voices had no settled shape.** The adapter sent `model ?? voiceId` to Deepgram as one combined id (`aura-2-thalia-en`). Both the reference platform and the catalogue name the voice (`thalia`) and the generation (`aura-2`) separately, and the language suffix cannot be derived from the name.
- **A voice patch could not remove a key.** Switching from an OpenAI voice with `model: "tts-1"` to Deepgram carried `tts-1` along.

### Decisions taken with the user (14 September 2026)

- **No `acalys` voice provider in the dashboard,** and the named Acalys voices are removed from the editor. The backend's managed voice, and its platform-account billing invariant, are unchanged.
- **No reference-platform voice lists.** Its voice lists for ElevenLabs, PlayHT, Rime and others are that platform's own preset names (`burt`, `jennifer`), not ids a customer's provider account holds. The catalogue serves voice ids only from provider-owned sources.

### What M2D adds

**Backend**

- **`deepgram-voices.ts`:** Deepgram's documented Aura voices with their languages, taken from https://developers.deepgram.com/docs/tts-models on 14 September 2026 (12 Aura, 90 Aura-2, in seven languages).
  - `deepgramVoiceModelId` builds `aura-2-thalia-en` from a bare name plus an optional generation (default `aura-2`).
  - A documented combined id already stored in `voiceId` or `model` is kept unchanged, so published voices keep working.
- **Runtime:** the Deepgram adapter asks for that composed id, and falls back to the old behaviour for anything the table cannot place.
- **Catalogue voice ids:** Deepgram serves the Aura-2 names as a closed list. Every other provider serves an empty, open list (the id comes from the customer's own voice library). The first-generation-only names are not offered, because a voice without a `model` uses Aura-2 and would be refused.
- **`VOICE_NOT_IN_CATALOG`** (422, `details.issues[{ field, provider, value }]`) at the three publish mint points, for the primary voice and every fallback:
  - a voice `model` is judged against the provider's model list;
  - a Deepgram voice is judged against the Deepgram table;
  - any other provider's voice id is never judged.
- **`mergeVoicePatch`** at every voice merge site (create, shared patch, draft patch): a patch that switches `provider` drops the previous provider's `model`, `stability` and `similarityBoost` unless it restates them. `speed` and `fallbackPlan` apply to any provider and are kept.

**Dashboard**

- **`VoiceSettingsPanel`** is rebuilt on the server catalogue:
  - provider (selectable providers only, never `acalys` or `vapi`), then model (when the provider has a model list), then voice (a list for Deepgram, a typed id otherwise);
  - it saves `{ provider, voiceId, name, model? }` only once a voice is chosen;
  - it names the current voice when that voice's provider is not offered.

### Not in M2D, and where it goes

| Item | Round |
| --- | --- |
| New Assistants still default to the managed `acalys` voice, in the backend default and the dashboard templates. Changing the default needs an organization provider key the default cannot assume. | Decision for the user |
| Squad override panels still list `acalys` as a voice provider option | M12 |
| The Advanced tab's fallback voice editor is local-only with static lists | M5 |
| Squad and Call voice overrides also merge shallowly; the effective-member resolver has no runtime caller yet | M2, when that resolver is wired |
| Voice speed ranges per provider (`MODEL_PARAMETER_OUT_OF_RANGE`) | M2, per-provider schemas |

### M2D result

Accepted 14 September 2026: PR #49, head `b4f6860`, merged to `main` as `c6519f4`.

| Check | Result |
| --- | --- |
| repository-hygiene (archive copy of the exact head) | executed-pass |
| frontend: structure (32), behaviour (40 files, 452 tests, including `VoiceSettingsPanel.test.tsx` (5)), lint, typecheck, build | executed-pass |
| backend: lint, typecheck, unit (118 files, 1480 tests), contract (12 files, 103 tests), organization creation (14), build | executed-pass |
| backend integration, first run | executed-fail: 1 of 1488. `squad-artifact-transitions.e2e.spec.ts` "lets terminal state win over a destination restatement" read the artifact `pending`. The run overlapped Playwright, the smoke and the image builds. |
| That spec alone on the same head, three runs | executed-pass (17 of 17, three times) |
| backend integration, quiet rerun on the same head | executed-pass (105 files, 1488 tests), including the M2D voice publish and provider-switch tests |
| playwright-e2e (52 tests), no emitted media | executed-pass |
| production-boot-gateway-smoke (migrations applied twice) | executed-pass |
| containers (backend and web images) | executed-pass |
| Mutation: stop judging fallback voices | executed-fail as intended (1 test) |
| Mutation: stop judging Deepgram voice names | executed-fail as intended (3 tests) |
| Mutation: judge voice models against open lists too | survived; equivalent today, because no voice provider has an open model list |
| Mutation: `mergeVoicePatch` never drops provider-specific keys / treats restating the same provider as a switch | executed-fail as intended (1 test each) |
| Mutation: voice editor offers unselectable providers / saves the raw id as a listed voice's name / forgets the provider | executed-fail as intended (1, 1 and 2 tests) |

**Open observation, outside M2D:** the Squad artifact failure is load-sensitive. Commit `3912293` already added a bounded settle loop for it, and M2D touches neither recording nor Squad runtime code. A settled finalize whose artifact row still reads `pending` afterwards deserves its own investigation if it recurs on a quiet run.

---

## M2E: publish refuses model settings outside the provider's range

Branch `phase/model-layer-m2e-model-parameter-ranges`.

### The gap

The Assistant schema accepts any `temperature` from 0 to 2 for every provider, and any `maxTokens` from 1 to 1,000,000. Those are not the ranges providers accept. Anthropic's Messages API documents `temperature` as "Ranges from 0.0 to 1.0", so an Anthropic Assistant at 1.5 published cleanly and then failed on the Call.

### What M2E adds

- **`modelParameterIssues` / `assertModelParametersPublishable`** (in `catalogue-conformance.ts`).
  - Refusal: 422 `MODEL_PARAMETER_OUT_OF_RANGE`, with `details.issues[{ field, provider, value, minimum, maximum }]`.
  - Applied at the three publish mint points, beside the model gate.
- **Ranges:**
  - `temperature` is 0–2, the reference platform's range, except Anthropic at 0–1. There Acalys follows the provider's own documentation rather than the wider reference range.
  - `maxTokens` is 50–10,000, the reference platform's range, and is judged only when set.
- **Save stays wide on purpose.** An Assistant stored before these ranges remains editable, and only a new publish is refused, naming the field, the value and the allowed range.

### Not in M2E, and where it goes

| Item | Round |
| --- | --- |
| Anthropic `thinking` (`budgetTokens` 1,024–100,000, and below `maxTokens` per Anthropic) and OpenAI `reasoningEffort` | M2, with the per-provider model schemas that add those fields |
| The dashboard model panel's temperature and max-token controls are local-only today | M12 |
| Voice `speed` ranges per provider | M2, per-provider voice schemas |

---

## M3A: one adapter factory, and a streaming model contract

Branch `phase/model-layer-m3-adapter-factory-streaming`.

**Order decided with the user (14 September 2026):** per-provider model settings (`reasoningEffort`, prompt cache, `fallbackModels`, Anthropic `thinking`, custom-LLM `url`/`headers`/`timeoutSeconds`, `numFastTurns`) land in the round whose adapter actually sends them, with a runtime test. None is added to the Assistant schema ahead of that adapter, because a setting that saves but does nothing on a Call misleads the customer. So M3 comes before the rest of M2's schema work.

### The gaps

- **The worker hard-wired its adapters.** `runtime-worker.ts` built `OpenAIModelAdapter` for the model *whatever `snapshot.model.provider` named*, and `DeepgramTranscriberAdapter` for any transcriber. Admission refuses unexecutable providers today, so this never ran the wrong engine. But nothing tied what the worker builds to what the registry calls executable, so the next provider added to the registry would have been silently driven by OpenAI's adapter.
- **The model contract could not stream.** `ModelAdapter.generate()` waited for `collect()`, so the first spoken word could only start after the whole reply existed.

### What M3A adds

- **`runtime-adapter-factory.ts`:** `RUNTIME_ADAPTER_BUILDERS` keyed by kind and provider, with `createModelAdapter`, `createTranscriberAdapter` and `createVoiceAdapter`.
  - A unit test holds the builder keys equal to the registry's `executableKinds`, in both directions.
  - A provider with no builder throws `RuntimeAdapterUnavailableError` instead of borrowing another provider's adapter.
  - Keys are looked up as own properties, so `constructor` or `__proto__` never resolves.
  - The worker builds the transcriber, model, voice and fallback voices through it, from one secret lookup.
- **`StreamingModelAdapter`** (in `runtime-adapters.ts`): `stream()` yields `text` deltas (never empty), `tool_call` (whole) and `usage` (a running total). The end of the iterable is the end of the reply; there is no separate `done` event that could disagree with it.
  - The event names carry no dot, because dotted names are the platform event namespace. The event-catalog guard, which scans source for `type: "x.y"`, correctly flagged an early `text.delta` spelling as an unregistered outbox event.
- **`model-stream.ts`:**
  - `modelEventsFromChunks` maps LiveKit chat chunks to those events.
  - `collectModelStream` is the one implementation of the whole-response view, so `generate()` cannot drift between providers.
  - A stream that finishes after its signal fired is refused, never returned.
- **`OpenAIModelAdapter`:** `stream()` reads the chat stream. It forwards token usage, which the plugin requests with `include_usage`, and closes the provider stream on completion, abort, or a consumer that stops reading. `generate()` is built on `stream()`.
- **The session is unchanged.** It still consumes `generate()`, so no Call behaves differently in this slice.

### Not in M3A, and where it goes

| Item | Round |
| --- | --- |
| The session speaking from the stream as it arrives (time to first audio), with barge-in cancelling model and speech together | M3B |
| Chunk/format engine, `<flush />`, TTS cache | M3C and M3D |
| Usage recorded per Call | M8, which consumes the `usage` event |
| Splitting `ProviderVoiceAdapter` into one adapter per provider | M3, with the voice providers of M7e |

### M3A result

Accepted 14 September 2026: PR #51, merged to `main` as `61f7b58`.

- **First head `1602044`:** Playwright failed `files-knowledge-base.spec.ts` on a pre-existing defect: Tool editor rows remounted when the server renamed a new row's id. That defect was fixed separately in #52 (`2406fa9`).
- **Merged head `4a41122`:** `main` was merged in without force, and all six jobs were reproduced locally.
  - backend integration first failed 1 of 1489: `call-dispatch-claim-concurrency.e2e.spec.ts` hit "canceling statement due to user request" on a slow post-reboot run. The spec then passed alone 3/3 and on a quiet full rerun, 105 files / 1489 tests.
  - Playwright passed 52/52.
  - The gateway smoke passed once the local harness passed the TLS proxy its port variables.

---

## M3B: history holds only what the caller heard

Branch `phase/model-layer-m3b-streaming-speech`.

### Decision (owner, 14 September 2026): the barge-in truth invariant

After an interruption, canonical assistant conversation history must contain only assistant content whose audio was confirmed played to the caller. Content that was generated but not heard must never influence a later model turn. Tool effects remain independently durable. Cancellation, playback accounting and history truncation must be race-safe, crash-safe and deterministic.

### Why a rule was needed now

Before M3B, `respond()` committed an assistant message only after the whole utterance synthesized without an abort, so an interrupted reply was recorded as nothing. Speaking from the model stream (M3B's second slice) makes part of a reply audible before it ends, which forces the question of what a barge-in leaves in history. This slice answers it before any streaming reaches a caller.

### What this slice adds

- **Playout confirmation:** `RealtimeSession.awaitPlayout(signal)` returns `"played"` or `"cleared"`.
  - Publishing a frame is not hearing it: LiveKit's `AudioSource` holds a 250 ms queue that a barge-in discards.
  - `PlayoutTracker` (`adapters/playout-tracker.ts`) wraps `waitForPlayout()`/`clearQueue()` with a clear epoch. `waitForPlayout()` also resolves on a clear, so the epoch is the only thing that separates played from discarded.
  - Every clear goes through the tracker.
- **`SpeechSegmenter`** (`speech-segmenter.ts`) cuts a reply at sentence ends once a segment is at least 20 characters, and at the last space when a segment reaches 400.
  - It is deterministic: the same text produces the same segments however the stream was chunked, so what history records never depends on network timing.
- **`respond()`:**
  - Speaks one segment at a time through the existing voice plan. A retry or fallback restarts only that segment, and recovery is still refused once any audio has played.
  - Confirms each segment's playout; a segment joins the heard text only on `"played"`.
  - Commits exactly the heard segments once, in `finally`, whatever ended the reply: completion, a barge-in, or a voice failure after some segments played.
  - A caller's next turn waits on this turn through `inputTail`, so it always reads history with the heard text in it.
- **Crash-safety:** a crash before the commit loses the heard text. That is the safe direction, because nothing unheard is ever written. A replayed commit is a no-op, since `transcript-capture.service.ts` inserts messages with `onConflictDoNothing` on the id derived from attempt and ordinal.

### Evidence

| Check | Result |
| --- | --- |
| `playout-tracker.spec.ts` (5): drain is played; a clear that also resolves the wait is cleared; an abort is cleared; a pre-aborted signal is cleared; a later wait after a clear confirms normally | executed-pass |
| `speech-segmenter.spec.ts` (6): sentence cuts, chunking-independence, no tiny fragments, release only at a certain end, run-on cap without loss, newlines and blanks | executed-pass |
| `runtime-session.spec.ts` barge-in truth (4): full reply commits all segments; a barge-in commits only played segments and the next model request never sees the discarded one; nothing played commits nothing; a voice failure after playout keeps the heard segments without recovery | executed-pass |
| Backend typecheck and lint | executed-pass |
| Backend unit suite (122 files, 1515 tests) | executed-pass |
| Session, handoff, voicemail and harness-based integration specs (10 files, 229 tests); `squad-execution-spine.e2e.spec.ts` (13) | executed-pass |
| Mutation: ignore the clear epoch | executed-fail as intended (2 tests) |
| Mutation: commit the generated reply instead of the heard segments | executed-fail as intended (2 tests) |
| Mutation: count a segment as heard without confirming playout | executed-fail as intended ("commits nothing when the first segment never played") |
| Mutation: commit only when the reply completes | executed-fail as intended (2 tests) |
| Every `ci.yml` job reproduced locally on the exact head | pending |

### Not in this slice, and where it goes

| Item | Where |
| --- | --- |
| The session speaking from `StreamingModelAdapter.stream()` as text arrives (time to first audio), feeding the segmenter with deltas | M3B, next slice |
| A tool-call turn's pre-tool assistant message still carries the generated text | M3B slice 2: fixed, see below |
| Sentence rules replaced by the chunk/format plan (`punctuationBoundaries`, `minCharacters`, formatters) | M3C |

### M3B slice 2: a tool turn's spoken words join history only once heard

Branch `phase/model-layer-m3b2-speak-from-stream`, stacked on the first slice.

**The gap.** The first slice made `respond()` commit only played segments, but a tool-call turn bypassed it:
- `runTurn` committed `{ role: "assistant", content: text, toolCalls }` before the tools ran, carrying the words the model said beside the calls.
- It spoke those words (a holding line before a lookup, or a farewell before `endCall`) only after the tools finished, with `record: false`.

So a holding line the caller interrupted stayed in history, and so did the words of a turn that never reached speech: the voicemail branch returns first, and a barge-in during the tools aborts first. The next model turn could then refer to something the caller never heard.

This predates M3B and was listed as deferred in the first slice. No existing test asserted what history held for those words; all 77 session, voicemail and handoff tests passed with or without the fix.

**The fix.**
- The tool-call message is committed with `content: ""`. The calls stay durable before the tools run, so a failure part-way still leaves the model able to see what it asked for.
- The words are spoken with `record: true`, so only their played segments commit, as their own assistant message after the tool results. That is when the caller actually heard them.
- A turn that never reaches speech leaves no words behind.

**Evidence**

| Check | Result |
| --- | --- |
| New: a played holding line is recorded after the tool result, and the follow-up model request sees it | executed-pass |
| New: a holding line cleared by a barge-in never reaches history, and the withdrawn answer is never generated | executed-pass |
| `runtime-session.spec.ts` (36), `runtime-voicemail-tool.spec.ts`, `runtime-session-handoff.spec.ts` (79 in total), typecheck and lint | executed-pass |
| Mutation: put the generated text back on the tool-call message | executed-fail as intended (2 tests) |
| Mutation: speak the words with `record: false` again | executed-fail as intended (1 test) |
| Full backend unit suite, `squad-execution-spine.e2e.spec.ts`, and every `ci.yml` job on the exact head | pending |

### Decision (owner, 14 September 2026): the realtime tool/speech invariant

> Stream assistant speech as early as safely possible. Tool availability alone must not disable streaming. Each executable Tool declares a speech policy. Speech-safe preambles may play immediately; result-dependent claims may play only after the relevant Tool result; speech-exclusive tools such as voicemail must hold all model-generated audio until the turn resolves. If an exclusive Tool is selected, discard speculative model audio and play only the Tool-authorized audio.

**How it is applied.**
- Model generation and speech synthesis always run as early as possible. A policy only decides when synthesized audio may be *played*, or whether it is discarded.
- Policies are declared where each Tool is built (`RuntimeToolSet.speechPolicy(name)`). They are never inferred from what the model said.

### Speech policies declared (this slice)

| Tool kind | Policy | Why |
| --- | --- | --- |
| Inline `endCall` | `safe-preamble` | A farewell before hanging up asserts nothing a result could contradict. |
| Reusable HTTP Tool | `after-result` | Its output is external data, and the words beside it may claim what that data decides. |
| Voicemail Tool | `exclusive` | Model words must never reach a mailbox. Only the configured message is Tool-authorized. |
| Squad handoff Tool | `after-result` | A handoff can be refused or aborted, and "I'll transfer you now" would then be false. **This is an interpretation, flagged to the owner.** |

- `INLINE_TOOL_SPEECH_POLICIES` holds the inline types. A sync test fails if any entry of `EXECUTABLE_TOOL_TYPES` lacks a declared policy.
- A name that was never advertised has no policy, because calling it is a model error that is reported back.

| Check | Result |
| --- | --- |
| `runtime-tool-speech-policy.spec.ts` (6): each declared policy; nothing declared for an unadvertised name; every advertised Tool and every executable inline type has a policy | executed-pass |
| `runtime-session-handoff.spec.ts`: the handoff is after-result, and inline Tools keep their declared policy through `effectiveTurnTools()` (26 in the file) | executed-pass |
| Tool-set specs (`runtime-http-tools`, `runtime-voicemail-tool`, `runtime-tool-prototype-safety`, `runtime-session`, `runtime-session-handoff`, the new policy spec; 117 in total), typecheck and lint | executed-pass |
| Mutation A: voicemail declared `after-result` | executed-fail as intended (1 test) |
| Mutation B: HTTP Tools declared `safe-preamble` | executed-fail as intended (1 test) |
| Mutation C: `endCall` policy removed | executed-fail as intended (3 tests, including both sync tests) |
| Mutation D: handoff declared `safe-preamble` | executed-fail as intended (1 test) |

### Speaking from the model stream (this slice)

- **When a turn streams.**
  - `runTurn` streams only when the model adapter can (`"stream" in adapter`) and the turn's playback gate is `open`.
  - The gate is `open` only when every advertised Tool's declared policy is `safe-preamble`. A Tool with no declared policy holds the turn.
  - Otherwise the turn keeps the non-streaming path. Nothing plays until the model finishes, after-result words play after the tools, and an exclusive voicemail call discards the model's words. That already satisfies the held gates.
- **`respond()`** accepts a whole text or a live segment source, and iterates it with `for await`. The per-segment speak / confirm-playout / commit-once logic is unchanged.
- **The streamed source** feeds text deltas through `SpeechSegmenter` and collects tool calls.
  - Heard words commit as they are confirmed, ahead of the tool-call message, because they were spoken before the tools ran.
  - They are never spoken again after the tools.
  - `MAX_MODEL_RESPONSE_CHARACTERS` is enforced over the stream.
  - A model failure mid-stream is logged as `model.request.failed`, not mistaken for a voice failure.
  - `voice.synthesis.completed` is logged only when a segment was spoken.

| Check | Result |
| --- | --- |
| New: the first sentence's audio is published before the model stream finishes | executed-pass |
| New: a barge-in mid-stream commits only the played sentences, and `generate` is never called | executed-pass |
| New: a farewell beside `endCall` streams before the tool runs and is recorded ahead of the calls | executed-pass |
| New: a turn advertising voicemail never streams, and only the configured message is spoken | executed-pass |
| `runtime-session.spec.ts` + `runtime-voicemail-tool.spec.ts` (58), plus handoff and speech-policy specs (90 in total), typecheck and lint | executed-pass |
| Mutation M1: gate always open | executed-fail as intended (the voicemail hold test fails, by timeout, because the turn streams) |
| Mutation M2: speak streamed words again after the tools | executed-fail as intended (1 test) |
| Mutation M3: never stream | executed-fail as intended (3 tests) |

### Words beside a handoff call are discarded (this slice)

- **The defect, found by the local CI run.** `call-artifact-context-history.e2e.spec.ts` failed: the model's words beside a handoff call were recorded under the arriving member, generation 1.
  - Cause: once the tool-turn fix spoke those words after the tools, they played after `applyTransfer` had moved ownership, so they were in the destination's voice and turn.
  - The playout itself predates M3B; the recording under the destination is new in this slice.
- **The fix follows the owner's handoff decision.** No source audio begins after ownership commits, and success language comes only from the handoff's lifecycle messages.
  - When a turn selects a handoff call, `runTurn` never speaks or records the words beside it, whether the handoff succeeds or fails.
  - On failure the source talks around the tool error on its next model turn, so the caller is not left in silence.
- **Test change.** The integration test now finds the outgoing member's tool-call message by its tool calls (greeter, generation 0, empty content), and asserts the discarded words were never spoken or recorded.

| Check | Result |
| --- | --- |
| New: words beside a successful handoff are never synthesized or recorded; the destination speaks | executed-pass |
| New: words beside a failed handoff are discarded; the source's next turn speaks | executed-pass |
| `call-artifact-context-history.e2e.spec.ts` (65) | executed-pass |
| Runtime session, handoff, voicemail and speech-policy specs (92), typecheck and lint | executed-pass |
| Mutation H1: speak words beside a handoff after the tools | executed-fail as intended (2 tests) |

**Not yet in this slice:**
- For held gates, synthesizing speculative audio ahead of the model finishing (a latency optimization within the same safety).
- Playing held `safe-preamble` words before the tools when an `after-result` Tool is advertised but not selected.

**Still in this slice's scope:**
- **Speak from the stream.** Done for `open` turns (above).
- **Gate playback by policy.** A playback gate is computed from the policies of the Tools advertised this turn:
  - `open`: segments play as they are synthesized.
  - `hold-until-selection`: segments are synthesized and held until the stream shows whether an after-result Tool was selected.
  - `hold-until-resolved`: when an exclusive Tool is selected, the held model audio is discarded and only the Tool-authorized audio plays.

### M3B slice 3: handoff speech is a preamble, a gate and lifecycle lines

**Owner decisions this slice implements (14 September 2026):**
- **Safe preamble plus a result-gated handoff.** Only speech whose truth does not depend on the handoff streams. On success the source stops and the destination owns the floor. On refusal or failure, gated speech is discarded and the source continues naturally.
- **One commit point.** SOURCE_OWNS_FLOOR → preparing → accepted → atomic ownership transition → DESTINATION_OWNS_FLOOR. Both assistants are never heard at once, no source audio starts after the commit, and a failure never leaves silence.
- **Structured lifecycle messages.** Commitment language comes from configured `request-start` / `request-response-delayed` / `request-failed` / `request-complete` lines, never from free model text. Phrase matching is defence in depth only. Silent handoffs are first-class.

**What changes:**
- **The handoff policy is `handoff-gated`** (it replaces slice 2's interim `after-result`). Advertising a handoff no longer holds the turn, so Squad turns stream.
- **The boundary is the handoff call's position in the stream.**
  - Segments read before the call are a preamble: they play, and their heard part commits.
  - From the call onwards no model words play: not later text, and not the unfinished tail read before it. This holds on success and failure alike.
  - Segments are pulled from the stream only as playback asks for them, so the boundary is deterministic.
- **Phrase guard** (`handoff-speech-guard.ts`, English). While a handoff is advertised, a segment that announces a transfer is held, together with everything after it, until the stream ends. It is released if no handoff was selected, and dropped if one was.
- **`request-failed`** is now spoken by the member still holding the call, when the destination does not resolve, the arrival cannot be frozen, or the destination kind is unsupported. Then the source continues from the tool error.
- **`request-response-delayed`** is armed once the start line has played.
  - If the transfer has not committed within `timingMilliseconds`, the source speaks it.
  - Settling it stops a line that has not started, and waits for one already playing. It settles before the ownership commit and before a failure line. The call site also settles it in a `finally`, so it never outlives the handoff.
  - **Interpretation, flagged:** the schema leaves the timing optional and the dashboard sets none, so an unset timing uses `DEFAULT_HANDOFF_DELAYED_MESSAGE_MS` (2 000 ms) rather than never speaking.
- **Unchanged:** `request-start` before the transfer, `request-complete` after the commit, and `contentMode: "none"` as silence for every phase. Rejection and limit lines keep their own configured text.

| Check | Result |
| --- | --- |
| New session tests (11): preamble streams with a handoff advertised; no words after the call; unfinished tail dropped; guarded announcement dropped on selection and released without one; failure line from the source; silent failure; no failure line on success; delayed line from the source, finished before the arrival speaks; delayed line cancelled on an in-time commit and on failure; a playing delayed line finishes before the failure line | executed-pass |
| New planner tests (4) and guard tests (13) | executed-pass |
| Handoff, planner, session, voicemail, speech-policy and guard specs; typecheck and lint | executed-pass |
| Mutations M1–M9 (handoff holds the gate; words after the call; guard off; no failure line; no settle before commit; settle not waiting; failure path not settling; delayed line never cancelled; no default delay) | executed-fail as intended (4, 3, 1, 3, 1, 2, 1, 2, 1 tests) |

**Not in this slice, and where it goes:**
- A customer log event for a guarded announcement. It needs a new artifact log type, and so a migration of the CHECK constraint.
- A handoff acceptance timeout. None exists today, so there is no timeout outcome to speak a failure line for.
- Phrase patterns for languages other than English.
- Re-evaluating a failure line's conditions at failure time. They are evaluated when the handoff is planned, as every other phase's are.

### M3B slice 3 follow-up: delayed line defaults to 3 s and is suppressed until its playout begins

**Owner decision (14 September 2026):** an unset `request-response-delayed` timing waits 3000 ms, replacing the slice's 2000 ms interpretation. If the handoff resolves before the delayed line's playout begins, the line must be suppressed, race-safely.

**What changes:**
- `DEFAULT_HANDOFF_DELAYED_MESSAGE_MS` is `3_000`.
- **"Playout begins" means the line's first frame is published.** Before this change, a settle waited for a line whose timer had fired even while it was still synthesizing, so a transfer that resolved in that window still let the line play.
- **The delayed line now has its own `AbortController`.** It is linked to the turn's controller, so a barge-in still stops it.
- **`respond()` takes an optional `onFirstPublish()`.** It is called synchronously after the last abort check and immediately before the first frame is published. The delayed line uses it to record that playout began.
- **Settle** marks the transfer resolved, clears the timer, aborts the line if playout has not begun, then waits for it. Settle is synchronous up to that abort.
- **Why there is no race:** no `await` separates `respond()`'s abort check, `onFirstPublish` and the publish. The outcome is exactly one of two:
  - the settle ran first: the abort is seen and nothing of the line is heard;
  - the first publish ran first: `playing` is true, so the line finishes before the commit or failure line.
- **A mutation-driven simplification.** The first draft also had the claim refuse once the transfer had resolved. The mutation check showed that refusal could never decide anything, because the abort always does. It was removed, not kept as untested code.

| Check | Result |
| --- | --- |
| New: a transfer committing while the delayed line is still synthesizing publishes none of it | executed-pass |
| New: a transfer failing in that window publishes only the failure line | executed-pass |
| Updated: a line whose first frame was published finishes before the arrival or failure line | executed-pass |
| Handoff session and planner specs (69), typecheck and lint | executed-pass |
| Mutation MA: `onFirstPublish` never called | executed-fail as intended (2 tests: the playing-line tests) |
| Mutation MB: settle aborts even a line whose playout began | executed-fail as intended (2 tests) |
| Mutation MC: settle never aborts | executed-fail as intended (2 tests: both suppression tests) |
| Mutation MD: default back to 2000 ms | executed-fail as intended (1 test) |

## M3C: one pre-speech layer

**Owner direction (14 September 2026):** build text shaping, `chunkPlan`, `formatPlan`, `<flush />` and production TTS caching as one coherent pre-speech layer.
- M3C establishes the canonical speakable text and the chunk boundaries before any speculative-TTS or other M3B latency work.
- After M3C comes the remaining M2 admission and schema correctness, then M3B latency.

**Sources checked, not written from memory:**
- The Vapi OpenAPI `ChunkPlan`, `FormatPlan`, `ExactReplacement`, `RegexReplacement`, `RegexOption` and `cachingEnabled`. The spec states their defaults: chunking on, `minCharacters` 30, formatting on, `numberToDigitsCutoff` 2025, exact replacements first-match only, caching on.
- Vapi docs `voice-formatting-plan.md` (the ordered pipeline) and `flush-syntax.md` (the tag forms, and that flush requires chunking).

**Slices:**
- **M3C1**: the speakable-text contract.
- **M3C2**: the production TTS cache.

### M3C1: the speakable-text contract

**The contract:** model deltas → `Chunker` → chunk `source` → `formatSpeakable(source)` → voice. Only a confirmed-played chunk commits its `source`.
- **A chunk is the one unit of speech and of truth.** Formatting never splits or merges chunks, so barge-in truth, the TTS cache and later speculative synthesis all use the same boundaries.
- **History commits the chunk's `source`**, the model's own words with flush tags removed, never the voice rendering.
  - History is the model's context: "$42.50" is what was said, and "forty two dollars and fifty cents" is how a voice says it.
  - Committing renderings would also rewrite history whenever a formatter improved.

**`Chunker`** (`speech/chunker.ts`) replaces `SpeechSegmenter`.
- **Boundaries:** a configured mark followed by whitespace (CJK `。` and `，` need none), or a newline. A boundary closes a chunk only once the chunk reaches `minCharacters`.
- **Hard cap:** 400 characters, even with chunking off. It bounds voice requests, regex work, and what one playout confirmation vouches for.
- **`<flush />`**, in every documented form, is a forced boundary that ignores the minimum, and the tag is removed. A tag split across deltas is held until it resolves.
  - Inner whitespace is bounded at 8 characters so a hold always resolves. Vapi's documented pattern is unbounded.
- **Determinism:** decided from buffer content alone, and tested across 1-, 2-, 3-, 5-, 7- and 11-character delta splits.
- **Chunking disabled:** one chunk per reply, cut only by the cap. Flush tags stay text, and formatting is off, both as Vapi documents.
- **Interpretation, flagged:** the default boundaries are `. ! ? ;` plus the CJK, Arabic and Devanagari sentence marks, for every provider. Vapi says only "balanced per provider". `,` and `:` are excluded, so existing Assistants keep sentence-level prosody.

**`formatSpeakable`** (`speech/format-plan.ts`) follows Vapi's order:
1. Angle-bracket removal, keeping `<break>`, `<spell>` and `<< >>`.
2. Markdown.
3. Asterisk phrases.
4. Quotes.
5. Dashes.
6. Newlines.
7. Colons (sparing times and URLs).
8. Acronyms.
9. Dollar amounts.
10. Emails.
11. Dates.
12. Times.
13. Distances.
14. Units.
15. Percentages.
16. Phone numbers.
17. Numbers: words up to the cutoff, digits above it, and paired year style for 1100–9999.
18. Stray asterisks.
19. Replacements.

`formattersEnabled` limits which steps run.
- **Interpretation, flagged:** the word-rendering formatters (steps 8–17) apply only to an English or unset language. Structural steps and replacements apply in every language.
- **Deliberately stricter than Vapi:** markup is stripped even with formatting disabled, so model-injected SSML never reaches a provider.
- **Replacements:**
  - Exact replacements change the first match only, unless `replaceAllEnabled` is set.
  - Regex replacements honour `ignore-case`, `whole-word` and `multi-line`, and support `$1` groups.
  - A result longer than twice the input plus 256 characters is dropped.

**Configuration**, landing with its adapter:
- `VoiceConfigSchema` gains `chunkPlan` (with `formatPlan`). Every voice choice, primary and fallback, gains `cachingEnabled`. The Zod schemas are strict and use Vapi's ranges.
- **Save-time regex safety.** A pattern must be ≤ 500 characters and compile with `u`. Nested unbounded quantifiers and repeated alternations are refused, so an unsafe pattern is never stored, and the runtime re-checks before running any pattern.
  - **Flagged:** JavaScript has no regex timeout, so this is a layered heuristic. A guarantee needs RE2, which is a dependency choice for the owner.
- **OpenAPI:** `VoiceConfig` and `VoiceConfigPatch` gain the new `VoiceChunkPlan` and `VoiceFormatPlan`.
- **Frontend:** the `VoiceConfig` type gains them too, so the persistence allowlist keeps them.
- `mergeVoicePatch` keeps them across a provider switch, since they apply to any voice.
- No dashboard controls yet (no redesign); they land with M12.

**The session** resolves the active voice's plan per use (`resolveSpeechPlan`: Vapi defaults, formatting forced off without chunking), because a Squad handoff changes the active voice.
- Streamed and whole replies are chunked by that plan.
- The voice receives `speakable`, and history commits `source`.
- A chunk that renders to nothing is never spoken, so it is never heard or committed.

**Fixtures:** the default minimum is now Vapi's 30 (it was 20). Two session fixtures used a 29-character first sentence and were lengthened. Their truth assertions are unchanged.

**Two defects found by the mutation run, both fixed in this slice:**
1. **The chunker was not deterministic around a held `<`.** Mutation C2 (remove the partial-tag hold) failed no test.
   - Cause: the held region's end was treated as a bound, so a streamed "…that.<" cut at "that.", while the same text delivered whole did not ("." before "<" is not a boundary).
   - Fix: a region is bounded only by a real tag or the end of the reply.
   - Two determinism tests now pin it: a mark before a `<` that is not a tag, and a flush tag straddling the hard cap.
2. **The regex-guard test hung the suite instead of failing.** With the guard removed (F2), it ran `(a+)+$` against 40 `a`s plus `b`, which is catastrophic backtracking that blocks the event loop, exactly as it would on a live call.
   - Fix: the test uses a refused pattern that matches instantly, so a missing guard fails fast.

**A defect found by the local frontend CI run, also fixed in this slice:**
3. **The new voice fields were typed but not persisted in the browser.** The first head (`df77759`) failed `persisted-store-coverage.test.mjs`: `PERSISTABLE_ASSISTANTS` did not declare `voice.cachingEnabled`, `voice.chunkPlan` or its nested format and replacement fields, so the fail-closed browser store would have silently dropped a configured plan.
   - Fix: every field is declared in `use-assistants.ts`.
   - The same test exposed a type error: fallback voices were typed as able to carry a `chunkPlan`, which the backend schema does not accept (the plan belongs to the voice as a whole). The fallback type is now `Omit<VoiceConfig, "fallbackPlan" | "chunkPlan">`.

| Check | Result |
| --- | --- |
| New chunker spec (18): boundaries, minimum, CJK, `\|\|`, newline, cap, delta-split determinism, every flush form, split tag, a `<` that is not a tag, a tag straddling the cap, repeated tags, chunking disabled | executed-pass |
| New format-plan spec (34): each formatter, pipeline order, cutoff, language gating, disabled formatting, replacement semantics, regex safety, number words | executed-pass |
| New voice schema spec: Vapi's full shape accepted, 11 refusals, merge keeps the plan, resolver defaults | executed-pass |
| New session tests (6): voice gets the rendering while history keeps the source; the voice's minimum; flush; markup-only chunk; chunking disabled; formatting disabled | executed-pass |
| Backend contract (103), backend and frontend typecheck, lint | executed-pass |
| Frontend structure `persisted-store-coverage` (every new voice field persisted; fallback voices carry no chunk plan) | first head executed-fail (defect 3); after the fix, executed-pass |
| Frontend behavior (41 files, 459 tests) | executed-pass |
| Mutation S1: voice gets the raw chunk | executed-fail as intended (2 tests) |
| Mutation S2: history commits the rendering | executed-fail as intended (1 test) |
| Mutation S3: voice chunk plan ignored | executed-fail as intended (3 tests) |
| Mutation S4: an empty rendering is still spoken | executed-fail as intended (1 test) |
| Mutation C1: flush is not a boundary | executed-fail as intended (4 tests) |
| Mutation C2: partial tag not held | first run survived (defect 1); after the fix, executed-fail as intended (1 test) |
| Mutation C3: minimum ignored | executed-fail as intended (1 test) |
| Mutation C4: held text treated as a bound (defect 1 reintroduced) | executed-fail as intended (1 test) |
| Mutation F1: replace-all ignored | executed-fail as intended (1 test) |
| Mutation F2: regex safety off | first run hung (defect 2); after the test fix, executed-fail as intended (at least 6 tests, no hang) |
| Mutation F3: numbers formatted before currency | executed-fail as intended (2 tests) |
| Mutation F4: disabled formatting still formats | executed-fail as intended (3 tests) |
| Mutation P1: formatting survives disabled chunking | executed-fail as intended (2 tests) |

### M3C2: the production TTS cache

**Scope.** Audio for one speakable chunk (M3C1's `speakable`) is reused across Calls of one organization. It sits in front of every synthesis attempt, fallback voices included. The rule throughout: the cache may only make speech faster. It must never make speech wrong, leak it, or fail it.

**Keys and values** (`speech/tts-cache.ts`):
- **Key.** An HMAC-SHA256 under a purpose-derived secret: `EncryptionService.deriveKey("tts-cache-key.v1")`, HKDF-SHA256 over the active credential key, never the master key itself.
  - It covers the format version, organization, provider, the synthesizing **account**, voice id, model, speed, stability, similarity boost, language and the speakable text. These are encoded as a JSON array, so no field can shift into another.
  - The key version is part of the Redis key (`acalys:tts-cache:v1:k<version>:<hex>`), so a rotation is a clean miss, never a wrong hit.
  - Nothing readable (text, voice, organization) appears in Redis.
- **Account.** A frozen organization credential appears as `organization:<credentialId>:<secretVersion>`, the platform as `platform:<account>`. So platform-billed audio never serves a Call on the organization's own key or the reverse, and rotating a credential starts a fresh cache.
- **Organization.** No audio is shared across organizations, even for identical text; a cross-org hit would reveal what another organization says.
- **Value.** AES-256-GCM through `EncryptionService.encrypt`, with the cache key as associated data, so an entry cannot be replayed under another key.
  - Every entry expires (`EX`).
  - Chunks above the byte cap are never stored.

**Failure policy:**
- A read that errors, exceeds its budget, fails authentication, names an unknown key version, or yields a malformed entry or invalid frame is a **miss**.
- A failed write is dropped.
- Faults are reported operationally (operation and reason only) and never reach the Call.

**When a chunk may use the cache** (decided once per reply in the session, plus the voice's own setting per attempt):
- A cache is configured, and `TTS_CACHE_ENABLED` is set.
- The organization's `complianceMode` is exactly `"off"`. HIPAA never uses the cache, and neither does a mode that was not frozen, which is unknown and so treated as not allowed.
- The active member is not in privacy mode.
- The reply is not a voicemail message, which is left once on a recording.
- The chosen voice (primary or fallback) does not set `cachingEnabled: false`.

**Truth.** A hit is published and playout-confirmed exactly like live audio, and history still commits only confirmed chunks. Only a chunk synthesized to completion, unaborted, with every frame valid, is written, and the write is fire-and-forget.

**Compliance freeze.** The execution claim reads the organization's compliance mode inside the claim transaction and freezes it into the admission.
- The worker never queries it mid-call.
- A Call keeps the mode it was claimed under.
- A recovered execution reads the new mode.

**Wiring:**
- `RuntimeWorkerModule` registers `RedisModule` and `SecurityModule`, following the Structured Output worker's precedent; `DashboardOriginGuard` reads config per request, so it is inert there.
- The worker builds one `TtsCache` per job when enabled.
- Env bounds: `TTS_CACHE_ENABLED` (default true), `TTS_CACHE_TTL_SECONDS` (60 s–30 d, default 7 d), `TTS_CACHE_MAX_ENTRY_BYTES` (1 KiB–8 MiB, default 1 MiB), `TTS_CACHE_READ_BUDGET_MS` (5–1000, default 50). These are documented in `.env.example`.
- `voice.synthesis.completed` gains `cacheHits`, a count that is allowlisted. A later metering round can use it to avoid billing characters that were never synthesized.

| Check | Result |
| --- | --- |
| New cache spec (16): byte-exact round trip with TTL, nothing readable in Redis, no hit across organization, account, voice, model, speed, language or text, field-shift resistance, clean miss after rotation, tampered and replayed entries missed, a failing or slow store never fails or delays speech, oversized, empty and invalid chunks never stored, Redis `EX`, derived-key properties | executed-pass |
| New session tests (7): an identical chunk served from cache on the next reply and still committed only once heard; never used when the voice disables caching, under HIPAA, with the mode not frozen, or for a privacy member; a barge-in-truncated chunk never written; an unreadable cache falls through to live synthesis | executed-pass |
| New voicemail test: an ordinary reply does use the cache (not vacuous), a voicemail message never reads or writes it | executed-pass |
| New real-Redis integration spec (4): round trip with expiry, nothing readable, no cross-org hit, clean miss after rotation | executed-pass |
| New claim integration spec: mode frozen at claim, unchanged for the running execution, re-read on recovery (the switch is attributed, as the `organizations_compliance_mode_attribution_chk` constraint requires) | executed-pass |
| Mutation E1: the claim does not read the organization's mode | executed-fail as intended (1 test) |
| Full backend unit suite (127 files, 1650 tests), typecheck, lint | executed-pass |
| Mutation T1: compliance mode ignored | executed-fail as intended (2 tests) |
| Mutation T2: privacy mode ignored | executed-fail as intended (1 test) |
| Mutation T3: the voice's `cachingEnabled` ignored | executed-fail as intended (1 test) |
| Mutation T4: partial chunk written during synthesis | executed-fail as intended (2 tests) |
| Mutation T5: voicemail no-cache ignored | first run survived (no test covered it); after adding the voicemail test, executed-fail as intended (1 test) |
| Mutation K1: organization missing from the key | executed-fail as intended (1 test) |
| Mutation K2: ciphertext not bound to its key | executed-fail as intended (1 test) |
| Mutation K3: read budget ignored | executed-fail as intended (1 test, by the suite's 30 s timeout) |
| Mutation K4: account missing from the key | executed-fail as intended (1 test) |
| Mutation K5: entry size cap ignored | executed-fail as intended (1 test) |

## M2F: every member a Call can reach is judged at admission, and adapters follow the active member

**Owner direction (14 September 2026):** after M3C, close the remaining M2 admission and schema correctness, then return to M3B latency.

### What the code actually did (verified before changing anything)

1. **Executability was judged for the entry version only.** `assertExecutablePipeline` had exactly two callers:
   - `CallService.assertTargetExecutableTx`, for a lone target or a campaign;
   - `RuntimeProvisioningService.claim`, for the Call's resolved Assistant version.

   No saved Squad member, inline (transient) member, or member of an inline Squad was judged. A handoff to one this deployment cannot run was discovered mid-call.
2. **Inline members skipped every publish gate.** They are never published, so the model, transcriber and voice catalogue checks and `MODEL_PARAMETER_OUT_OF_RANGE` never ran on them. Admission only schema-parsed them and judged HIPAA provider compliance.
3. **A handoff did not change adapters. This was a runtime defect.** `applyTransfer` swapped the active snapshot, but:
   - `respond()` synthesized the primary voice through `this.adapters.voice`, which is built for the entry member's provider;
   - `runTurn` always called `this.adapters.model`;
   - a transcriber change reopened through the entry provider's adapter.

   Today one model provider (`openai`) and one transcriber (`deepgram`) are executable, so the live defect was voice. An OpenAI-voice entry handing off to a Deepgram-voice member asked the OpenAI adapter for a Deepgram voice id. No test handed off across providers.
4. **Dynamic (routing-server) destinations** resolve to a member only at arrival, so admission cannot see them.
5. **Unchanged, as already recorded.** Model, voice and transcriber keys in `assistantOverrides` are stored and compliance-judged but not applied at runtime, because the effective-member resolver has no runtime caller. The catalogue gate for override-contributed fields lands when that resolver is wired.

### What changes

- **(A) Admission judges every reachable member.**
  - `executablePipelineIssues(snapshot)` returns the unsupported record; `assertExecutablePipeline` keeps its contract on top of it.
  - `assertExecutableMembers(members)` issues one 409 `RUNTIME_PIPELINE_UNSUPPORTED` naming every offending member, as `{ members: { billing: { voice: "cartesia" } } }`. It carries member and provider names only.
  - It is called in Squad graph admission, for saved members' published snapshots and inline members' parsed snapshots. It is also called in inline-Squad normalization, for every member of an inline Squad.
  - `assertMemberConfigurationPublishable(memberName, snapshot)` runs the four publish gates on an inline member, with the same codes and details and the member named in `details`, never in the message.
  - An inline member that does not parse is left to the existing refusal where it is resolved.
- **(B) Adapters follow the active member.**
  - The session's adapters gain `modelFor` and `transcriberFor` beside `voiceFor`, and the worker supplies them from the same factory and secrets.
  - The model, the primary voice and the transcriber are chosen by the active member's provider. The entry provider keeps the worker's adapters, and another provider gets its own, built once per Call.
  - The transcriber also reopens on a provider change, not only a model or language change.
  - A missing factory for a different provider is refused rather than guessed.
- **(C) A destination this deployment cannot run is a failed handoff.** It is judged in `performHandoff` after resolution and before the arrival freeze. The result is `handoff.failed` with `handoff_destination_unexecutable`, the failure line is spoken, and the source continues.

**Testing note.** This deployment drives one model and one transcriber provider, so a handoff between two executable providers of those kinds cannot be expressed with the real registry. The handoff spec wraps `providerIsExecutable` so a test can mark `model:anthropic` or `transcriber:gladia` executable. The mark is cleared after every test, so every other test judges against the real registry. This proves the mechanism now, before M7 adds the providers that need it.

| Check | Result |
| --- | --- |
| New member-gate spec (6): single-version contract unchanged, all-executable Squad accepted, one refusal naming every offending member, inline member accepted, and refused for an unlisted model, an out-of-range setting or an unlisted Deepgram voice, with the member in details only | executed-pass |
| New handoff tests (4): the arriving member's voice provider used (red before the fix), its model provider, a provider-only transcriber change reopened through its own provider, and an unexecutable destination that fails the handoff while the source carries on | executed-pass |
| Full backend unit suite (128 files, 1662 tests), typecheck, lint | executed-pass |
| Mutation R1: voice back to the entry adapter | executed-fail as intended (1 test) |
| Mutation R2: `modelFor` ignored | executed-fail as intended (1 test) |
| Mutation R3: transcriber reopen ignores a provider change | first run survived (the test also changed the model); after making the test change the provider only, executed-fail as intended (1 test) |
| Mutation R4: transcriber reopen through the entry adapter | executed-fail as intended (1 test) |
| Mutation C1: arrival executability check removed | executed-fail as intended (1 test) |
| New admission integration spec (4): an all-executable Squad admitted; a non-entry `cartesia` member refused, naming the member; an inline member with an unlisted model refused with `MODEL_NOT_IN_CATALOG`; a valid inline member admitted | executed-pass |
| Mutation A1: saved-Squad member gate removed | executed-fail as intended (1 test: the Call with a `cartesia` member was admitted with 201) |

**Not in M2F, flagged for the owner:**
- **`MODEL_RETIRED` at admission.** There is no lifecycle data source: the reference spec carries no retired or deprecated state, so a gate built now would be empty machinery. A code-owned lifecycle table must come first.
- **The Vapi field-coverage test and the import converter.** These are schema breadth rather than admission correctness; they are the next M2 slice.

## M2G: every reference inventory field has exactly one classified home

**Rule enforced:** configuration design rule 1. Every inventory field has exactly one home in the Acalys shape, and a contract test fails on any field with no mapping.

**Interpretation, flagged for the owner.** Acalys implements a small part of the 1018-field floor today, so "a mapping" means exactly one of these:
- **implemented** at an Acalys path;
- **deferred** to a named round, with a reason;
- **excluded**, with a reason.

Only an unclassified field fails. A deferral is a decision recorded in code, not a gap passed silently.

### What changes

- **The generator emits the field list as data.**
  - `scripts/generate-vapi-model-inventory.mjs` collects every rendered row and writes `backend/src/modules/model-catalog/reference-fields.generated.ts` (section, schema, field, required).
  - It records a digest of that data in the Markdown header, the same way the catalogue data is digested.
  - It was regenerated from the saved spec, whose SHA-256 matches the recorded one (`cdbbb874…`). The only diffs are the retrieval date and the new digest line; `reference-catalog.generated.ts` is byte-identical.
- **`reference-field-coverage.ts` classifies each field.**
  - Field by field for the schemas Acalys implements: OpenAI model, Deepgram transcriber, the OpenAI, Deepgram and ElevenLabs voices and their fallbacks, the fallback plan, and the M3C chunk, format and replacement plans. Every field of those schemas is listed.
  - By an explicit schema-name rule for everything else.
  - There are no regex catch-alls. A schema added to a newer spec is unclassified and fails. A new field on a field-level schema has no rule behind it, so it fails too. A new field on a wholly deferred provider schema is covered by that provider's deferral.
- **`reference-field-coverage.spec.ts` checks that:**
  - every field is classified;
  - the digest matches both the data and the Markdown;
  - every implemented home resolves by walking the real Zod schemas (`model`, `transcriber`, `voice`, the credential create schema and the version snapshot), through optional, default, pipe, union and array wrappers, so a home cannot be invented;
  - every deferral names a known round with a reason;
  - no explicit key or named schema is stale;
  - each schema is classified one way only.
- **Rename table:** two rows added, `model.messages` and credential `provider`.

### Coverage today

| Status | Fields |
| --- | --- |
| Implemented | 99 |
| Deferred | 878: M7e 268, M6 134, M7a 125, M7d 105, M5 103, M4 46, M7b 39, M7f 25, M7c 16, M11 16, M2-import 1 |
| Excluded | 41: the reference platform's managed model, transcriber and voice (and their pronunciation dictionaries), plus storage bucket configuration |
| Unclassified | 0 |

These numbers are a map of the remaining work, not a score. Each deferral names the round that gives the field its home.

| Check | Result |
| --- | --- |
| New coverage spec (8) | executed-pass |
| Backend typecheck and lint on the new files | executed-pass |
| Mutation G1: an implemented mapping dropped (`OpenAIVoice.speed`) | executed-fail as intended (2 tests) |
| Mutation G2: an invented home (`voice.chunkPlan.minChars`) | executed-fail as intended (1 test) |
| Mutation G3: generated field list tampered | executed-fail as intended (4 tests, including the digest) |
| Mutation G4: stale explicit key | executed-fail as intended (1 test) |
| Mutation G5: a provider schema dropped from its rule (`CartesiaVoice`) | executed-fail as intended (3 tests) |
| Mutation G6: an implemented schema also named in a schema rule | executed-fail as intended (1 test) |
| Mutation G7: schema drift, `cachingEnabled` removed from the real voice schema | executed-fail as intended (1 test) |

**Not in M2G:** the import converter, which is the one M2-import deferral (tool references by name), plus the region-suffix and renamed-key conversions in the rename table. It is the next M2 slice.

## M2H: an authoritative model lifecycle registry, and `MODEL_RETIRED`

### Owner decisions (14 September 2026)

**The registry**
- States: `active`, `deprecated`, `retired`, `unknown`.
- Each record carries provenance, timestamps and an optional replacement.

**Rules**
- Only authoritative provider data, or an audited operator override, may mark a model retired.
- Unknown lifecycle never blocks.
- A known-retired model is refused on a new publish and at admission.
- Retirement is never inferred from catalogue absence or from provider errors.

**Override mechanism.** An operator-only database record, written through an operator CLI or a migration and never a customer API. Each change stores who, when, why and the source reference.

**Also decided:**
- The Vapi import converter is deferred until after M3B latency.
- M3B's held speech follows the trusted-preamble-lane rule, recorded with that round.

### What changes

- **Migration `0090_model_lifecycle_registry.sql`: `model_lifecycle_records`, append-only.**
  - Its composite foreign key requires a provider the catalogue knows for that kind.
  - CHECK constraints refuse an unknown state or source, an empty model id, reference or operator identity, an operator override without a reason, provider data without an `https://` reference, and a replacement on anything but a deprecated or retired record, or naming the model itself.
  - A trigger refuses every UPDATE and DELETE, so a correction is always a new record.
  - Global rather than per organization: a provider retires a model for everyone, and `audit_events` is organization-scoped.
- **`model-lifecycle.ts`**
  - `resolveLifecycle` orders records by when they were recorded, so a later correction supersedes, whatever dates it carries. The current state is the newest record already in effect.
  - A newer record that takes effect later, such as a retirement announced for a future date, is reported as `pending` and refuses nothing yet.
  - No record in effect means `unknown`.
  - `assertModelsNotRetiredTx` reads every selected model in one query, resolves against database time, and raises 422 `MODEL_RETIRED`. Its details carry member, provider, model, replacement, effective date and source kind. They never carry the operator's reason or identity.
- **Where it is judged**
  - **New publish:** at the three `AssistantVersionService` sites (new version, first publication of a checkpoint, historical restore).
  - **Admission:** for the lone or campaign target in `resolveProviderAccountsTx`, including versions published before the retirement; every reachable saved or inline Squad member; and every member of an inline Squad.
  - **Not judged:** save, so a draft can always be switched to a current model, and repointing to an already-current version, since admission refuses at call time anyway.
- **Operator CLI (`src/bin/model-lifecycle.ts`)**
  - Verbs: `show`, `list [--state]` and `record`. There is no edit or delete verb; withdrawing an override means recording `unknown` or `active` with a reason.
  - `record` validates input with the same rules as the CHECKs before touching the database.

**Not in M2H:**
- **Catalogue exposure of lifecycle** (`GET /catalog/models` showing state and replacement). It changes the public contract, so it lands with M12's dashboard catalogue work.
- **Dynamic destinations judged at arrival.** Lifecycle needs the database, and arrival is judged in the worker session.
- **Automatic provider lifecycle sync.** That is M10. Until then, provider data enters through the CLI with its `https://` source.

| Check | Result |
| --- | --- |
| New lifecycle unit spec (14): unknown never blocks, newest effective record wins, a future retirement is pending, withdrawal restores, ordering by recorded time, issues name only providers, models and the replacement, and CLI input validation | executed-pass |
| Backend typecheck, lint, and the full unit suite (130 files, 1684 tests) | executed-pass |
| Mutation L1: a future-dated retirement treated as effective | executed-fail as intended (1 test) |
| Mutation L2: unknown lifecycle blocks | executed-fail as intended (2 tests) |
| Mutation L3: records ordered by the date they carry | executed-fail as intended (1 test) |
| Mutation L4: provider data accepted without an `https://` source | executed-fail as intended (1 test) |
| New integration spec (11): append-only trigger and CHECKs; unknown, deprecated and future-dated retirements not blocking publish; a retired model refused with the replacement named and restored by a withdrawal; an already-published Assistant refused at admission; a retired Squad member refused, naming the member; a CLI record then show round trip | executed-pass |
| Mutation H1: publish gate removed | executed-fail as intended (1 test: the retired model published with 200) |
| Mutation H2: lone-target admission gate removed | executed-fail as intended (1 test: the Call was admitted with 201) |
| Mutation H3: Squad member gate removed | executed-fail as intended (1 test: the Squad Call was admitted with 201) |
| Mutation H4: append-only trigger dropped from the migration | executed-fail as intended (1 test: the UPDATE succeeded) |

## M3B slice 4: speculative model speech and the Tool's trusted lane

**Owner decision (14 September 2026):**
- **Speculative speech.** While an unresolved `after-result` Tool could still be selected, arbitrary model speech is speculative: it may be produced, but it cannot enter playout.
- **Immediate speech.** Only a deterministic, speech-safe source owned by the Tool or the runtime may speak at once.
- **Release or discard.** If the model finishes without calling the Tool, the held speech is released immediately. If it calls the Tool, the speculative words are discarded and the Tool's lifecycle speech is used instead.
- **No inference.** Safety is never inferred from stream position or from phrase classification.
- **Handoffs.** They keep their own protocol (slice 3).

This supersedes slice 2's "after-result words play after the result".

**What the code did before (verified):**
- **No streaming.** Any advertised HTTP Tool held the whole turn on `generate()`, even on turns that never called it.
- **No Tool lifecycle speech.**
  - `ToolMessageInputSchema` stored `request-start`, `request-complete`, `request-failed` and `request-response-delayed` messages.
  - Tool versions froze them.
  - But `ResolvedRuntimeTool` did not carry them, and nothing in the runtime ever spoke one.

**What changes:**
- **Frozen at resolution.** `ResolvedRuntimeTool` gains `async` and `messages`.
  - A message with broken Liquid is refused at resolution: `tool_message_template_invalid`.
  - So is a condition whose parameter can never be read: `tool_message_condition_invalid`.
  - The refusal comes from the same function admission uses, so the Call never starts, rather than speaking raw template text to a caller.
- **`runtime-tool-messages.ts` is the pure planner**, following the reference semantics:
  - **`request-start`**
    - With no start message, it speaks a reference filler ("Hold on a sec", "One moment", "Just a sec", "Give me a moment", "This'll just take a sec").
    - `default` speaks a filler, `none` is silence, `custom` speaks its content, and variant mode picks one variant.
    - `waitForSpoken` means blocking. An async Tool has no start line.
  - **`request-response-delayed`**
    - Messages with the same timing are variants of one line; different timings are staged lines, in order.
  - **`request-complete` / `request-failed`**
    - A configured line is an exclusive OR with the model's response.
    - `aiGenerated` is the reference `role: system`: a hint the model acts on, which never ends the Call itself.
    - An async Tool has no failed line.
  - **Conditions**
    - They read the call's own arguments (own properties only), and all must hold.
    - Numbers compare as numbers. Otherwise only `==` and `!=` apply, as exact text.
    - A missing or non-plain argument satisfies no condition, `!=` included.
  - **Acalys choice: fillers are English**, spoken only when the caller's language is English or unset. This is the same rule as M3C's word formatters, because an English filler on a Spanish call is a defect, not a default.
- **The speech gate has three states.**
  - `open`: unchanged.
  - `speculative`: an after-result Tool is advertised. The turn streams, the segments are held (the handoff boundary and guard apply unchanged), and the stream's end decides: no after-result call selected means released at once, before any safe-preamble Tool runs; one selected means discarded unheard.
  - `hold`: an exclusive (voicemail) or undeclared Tool is advertised. Unchanged, not streamed.
  - A non-streaming adapter discards the words beside a selected after-result Tool in the same way.
- **The session speaks the trusted lane around each Tool call:**
  - the start line, before execution when blocking, or alongside it;
  - delayed lines while the result is pending;
  - after the result, the complete or failed line. A spoken line is recorded as what the Assistant said, `endCallAfterSpoken` is applied, and when every call in the response spoke one, the model is not asked again. A hint enters history as a `user` turn captured as `system`, the same as a handoff's.
  - Start and delayed lines are lifecycle lines: never recorded as the model's reply, the same as handoff lines.
- **One delayed-line mechanism.** `scheduleDelayedLines` replaces the handoff-only scheduler and serves both handoffs and Tools.
  - Staged lines play one at a time, behind the start line.
  - Settle suppresses every line whose first frame has not been published, including one queued behind a playing line, and waits for one already playing.
  - The race-free argument from the slice 3 follow-up holds per line.

**Not in this slice:**
- **Speculative synthesis.** Held chunks are synthesized ahead of the release but not published (design L2, next slice). Until then, a speculative turn's first audio still waits for the stream to end.
- **Async Tool execution.** The runtime still awaits every Tool. Only the lifecycle-speech consequence of `async` is honoured.
- **Tool lifecycle speech for inline Squad Tool overrides.** Those build no HTTP Tools today.

| Check | Result |
| --- | --- |
| New planner unit spec (20): fillers and language, none/custom/variants, blocking, conditions (numeric, text, missing, prototype, unparseable), staged and variant delayed lines, exclusive complete/failed, hint, async, freeze refusals | executed-pass |
| New session spec (15): a speculative turn streams and releases; nothing is published while selection is unresolved; selected-Tool words discarded (streaming and not) with the filler spoken and history holding only what was heard; a safe-preamble farewell released; blocking and non-blocking start; complete line in place of the model, with end-call; failed line; AI hint; delayed line spoken while pending, suppressed when the result arrives first, and staged lines queued with the queued one suppressed; no English filler in Spanish | executed-pass |
| Existing runtime session, handoff (shared delayed-line scheduler), voicemail and HTTP Tool specs (155), typecheck and lint | executed-pass |
| Mutation M1: held words released even when the after-result Tool was selected | executed-fail as intended (1 test) |
| Mutation M2: speculative turn plays as open | executed-fail as intended (2 tests) |
| Mutation M3: non-streaming words not discarded | executed-fail as intended (2 tests) |
| Mutation M4: settle never suppresses a delayed line | executed-fail as intended (3 tests, across Tool and handoff specs) |
| Mutation M5: no exclusive OR (the model asked again after a spoken outcome line) | executed-fail as intended (2 tests) |
| Mutation M6: blocking start ignored | executed-fail as intended (1 test) |
| Mutation M7: AI-generated line spoken instead of given as a hint | executed-fail as intended (1 test) |

## M3B slice 5: speculative synthesis

The latency half of the owner decision. Slice 4 decided when speculative speech may play; this slice starts synthesizing it before that decision, and before the previous chunk has finished playing.

**What cost latency before (verified):**
- `respond()` synthesized chunk N+1 only after chunk N's playout was confirmed, so every chunk boundary added the provider's time to first byte to the silence.
- A speculative turn synthesized nothing until the stream ended.

**What changes:**
- **`speech/speculative-synthesis.ts`**
  - It reads the reply's segments eagerly and starts synthesis for the chunk about to play plus `SPECULATIVE_SYNTHESIS_LOOKAHEAD` (2) after it.
  - Frames go into per-attempt buffers that it never publishes.
  - A retry or fallback is a new attempt. `restartAfter` restarts every later chunk already synthesizing in another voice.
  - A source (model) failure surfaces only after the chunks produced before it.
  - Abort and `close()` stop every attempt.
- **`respond()` is the only consumer.** It alone publishes, confirms playout, commits and decides recovery, because only it knows whether anything of the reply was published.
  - `hasEmittedAudio` still counts published frames only.
  - The cache is written only for a chunk that was synthesized to completion and published. A chunk synthesized ahead and never played is never cached.
- **A speculative turn passes `release`.** Synthesis runs while the stream is read; nothing publishes until the stream's end releases it, and a discard never publishes.
  - The handoff boundary is unchanged: reading ahead never yields a segment from after the handoff call.
- **An interrupted reply is recorded as aborted.** When the chunks run out because the reply was interrupted, `respond()` throws an abort so the existing abort log runs. Without this, a barge-in while waiting for the model's next segment would have logged a successful synthesis.
- **Call log.**
  - **Removed on self-review:** a draft `speculativeDiscardedChunks` count. The only event it was attached to is reached after every chunk has been consumed, so the count could never be non-zero. Pricing wasted synthesis belongs to M8, which will design the event it needs.
  - **Existing gap closed:** `segmentCount`, `voiceProvider` and `fallbackDepth` were already sent but were not allowlisted, so the sanitizer silently dropped them, and the log could not say which voice spoke after a fallback. They are now allowlisted and contract-tested.
- **Mutation-driven simplification.** A per-chunk "restart if synthesized in another voice" check before publishing could never decide anything: every attempt starts in the current voice, and a fallback restarts the current chunk and every later one. It was removed rather than kept as untested code.

| Check | Result |
| --- | --- |
| New class unit spec (8): lookahead bound; order, with chunks that render to nothing never synthesized; buffered then live frames; attempt failure and silent completion; restart in a new voice abandoning the old attempt; source failure after earlier chunks; abort; close | executed-pass |
| New session spec (6): a reply interrupted while waiting for the model's next chunk is logged as aborted, not completed; later chunks synthesized while the first plays, with none synthesized twice; a barge-in publishes, commits and caches nothing past the cleared chunk and aborts synthesis still in flight; a failure on a chunk synthesized ahead after the first played ends the reply there; a transient failure retries as a new synthesis in the same voice; a fallback with chunks synthesized ahead publishes every chunk in the fallback voice | executed-pass |
| Updated: slice 4's speculative test asserts synthesis starts while nothing publishes; its helper reads published audio, not synthesis calls. The session barge-in test asserts publishes instead of synthesis calls | executed-pass |
| New contract test: the synthesis log keeps segment count, voice provider and fallback depth | executed-pass |
| Runtime session, handoff, voicemail, lifecycle speech and TTS cache specs, typecheck and lint | executed-pass |
| Mutation S1: lookahead ignored | executed-fail as intended (1 test) |
| Mutation S2: a chunk cached as soon as it is synthesized, played or not | executed-fail as intended (1 test) |
| Mutation S3: a fallback does not restart later chunks | executed-fail as intended (1 test: a chunk published in the failed voice) |
| Mutation S4: no wait for release | executed-fail as intended (2 tests) |
| Mutation S5: a fallback does not restart the failing chunk | executed-fail as intended (1 test, after the fallback test was changed from a retryable 503, which masked it behind a retry, to a non-retryable 401) |
| Mutation S6: `close()` never called | executed-fail as intended (1 test) |
| Mutation S7: an abort does not stop attempts | executed-fail as intended (1 test) |
| Mutation S8: a retry re-reads the failed attempt instead of starting a new one | executed-fail as intended (1 test, added after this mutation survived) |
| Mutation S9: an interrupted reply falls through to the completed log | executed-fail as intended (1 test) |

## M2-import I1: every Vapi Assistant field classified, and the pure converter

**Owner decisions (14 September 2026):**
- The Vapi import is a one-way "switching from Vapi" door covering the whole Assistant.
- The preview always succeeds with a complete field-by-field report.
- An omission is blocking or acknowledgeable.
- Secrets and inline credentials are never imported.
- The design must be unique, and give every field a home.

The destination for every field is `docs/VAPI_IMPORT_DESTINATION_MAP.md`, accepted by the owner along with these decisions:
- inline Tools become reusable Tools;
- handoff Tools import as a Squad;
- hooks fold into existing concepts;
- Workflows and code-running Tools are excluded;
- the blocking policy stands as drafted.

**What changes:**
- **`scripts/generate-vapi-assistant-import-inventory.mjs`.**
  - A separate generator, so the model-layer inventory and its digests never change underneath it.
  - It walks every field reachable from `CreateAssistantDTO` with no expansion filter: 319 schemas and 1,780 fields.
  - For each field it records references, enums and union discriminators.
  - It records the reference default from both the `default` keyword and `@default` description tags: 278 readable, 27 prose-only and never compared.
- **`vapi-import-classification.ts`.** Each field gets exactly one of four statuses:
  - `implemented`: a real Acalys home, checked against the create schemas;
  - `designed`: a named home plus its round;
  - `excluded`: with an Acalys reason;
  - `secret`: never imported.

  Blocking is `always`, `when-set` or `never`. Model-layer fields reuse the M2G table. Context overrides give shared shapes their home per top-level field; for example, `Server` under `server` is the Runtime Server, while under a custom voice it stays M7f.
- **`vapi-assistant-converter.ts`.** Pure and bounded.
  - Every present field gets one report entry.
  - The rename table is applied: provider aliases, `firstMessageMode`, success rubrics, and server message types mapped to the Acalys runtime message catalogue.
  - A silence hook that only ends the call converts to `advanced.silenceTimeoutSeconds`.
  - A value is written only through its classified home, and a converted entry that was not written is downgraded.
  - The real `CreateAssistantSchema` has the last word on each converted value.
  - Secret values never appear in the report; a server whose auth headers were dropped blocks.
  - A HIPAA Assistant blocks for a non-HIPAA organization, and the import never changes the organization's mode.
  - A Vapi region suffix on the model id blocks, pending M6.

**Not in I1:**
- The preview and apply endpoints, the acknowledgement protocol and audit (I2).
- Tools and Squads conversion (I3).

| Check | Result |
| --- | --- |
| Classification spec (9): all 1,780 fields classified under every top-level field that reaches them; every implemented home resolves; rounds and reasons present; no secret or credential importable; stale-key and override checks; owner decisions | executed-pass |
| Converter spec (13): plain Assistant into the create shape; secrets and header dependency; unknown field; default versus changed designed field; Tools and Vapi ids; region suffix; HIPAA per organization mode; analysis and structured outputs; silence hook; server message mapping; code Tools; unrecognised shapes and depth bound; schema refusal on its source path | executed-pass |
| Typecheck and lint | executed-pass |
| Mutations C1-C5 (classification: rule removed, home misspelled, `headers` not secret, stale key, context ignored) | executed-fail as intended (each 1-3 tests) |
| Mutations V1-V11 (converter: header dependency, aliases, when-set default, HIPAA check, schema check, unknown field, silence hook, request messages, multi-plan order, secret value in report) | executed-fail as intended (each 1-2 tests) |

## M2-import I2: preview and apply endpoints

**Routes.** The same two routes exist on both surfaces:

| Surface | Preview | Apply |
| --- | --- | --- |
| Dashboard (session) | `POST /dashboard/v1/assistants/import/vapi/preview` | `POST /dashboard/v1/assistants/import/vapi` |
| Public (API key) | `POST /assistant/import/vapi/preview` | `POST /assistant/import/vapi` |

Both need `assistant:write`. Assistant-restricted API keys are refused, as on Assistant create.

**What changes:**
- **Preview.** Always 200, for any content.
  - The source is typed `unknown`, so a wrong type, an unknown field or a nesting bomb is reported, not refused.
  - Only the envelope is validated, and the global 1 MiB body limit bounds its size.
- **Apply.** Never trusts a client-sent conversion.
  - It converts the source again against the organization's compliance mode as it is now.
  - It refuses with 422 `IMPORT_BLOCKED` while any path blocks.
  - It refuses with 422 `IMPORT_ACKNOWLEDGEMENT_REQUIRED` unless `acknowledgedOmissions` is exactly the acknowledgeable set. A missing path is an omission nobody accepted; an extra one is a stale acknowledgement that could hide a changed source.
  - The Assistant is then created through the ordinary create path, so every create rule, compliance included, still applies.
  - It returns `assistantId`, `revision` and the report, with `ETag` and `Location`.
- **Audit.** `AssistantService.create` gains an audit-only metadata parameter. The import's record (source, converted count, acknowledged omissions and the paths of secrets not imported) goes on the creation's audit row in the same transaction. It never reaches the platform event, whose payload is a registered, customer-visible shape.
- **Idempotency.** It hashes the source and the acknowledgements, so a reused key with a different source conflicts. Only the hash is stored, so the pasted source, secrets included, never reaches a row.
- **Defaults the create path would otherwise invent.** A plain create gives an Assistant an end-call Tool, a greeting, an Acalys prompt and a default model, voice and transcriber. An import must not silently gain those, so the converter now:
  - sets `tools: []`;
  - blocks when the source has no model or no voice;
  - requires acknowledgement of a default transcriber and of the default post-call analysis;
  - with no opening line, waits for the caller as the reference does: `user-speaks-first` with an empty message;
  - uses an empty system prompt, not the Acalys one.

  Each of these is reported on a `$defaults.*` path.

**Not in I2:**
- Tools and Squads conversion (I3).
- The dashboard import screen (M12).

| Check | Result |
| --- | --- |
| New integration spec (7): preview reports every field and never echoes a secret; a non-Assistant source still gets a report; apply refuses blocking fields; apply refuses missing and extra acknowledgements; a successful import reads back through GET with `tools: []`, the audit row carries the import record, and no Assistant, audit, idempotency or outbox row contains the secret; idempotent replay returns the same Assistant and a reused key with another source conflicts; public API preview and apply; restricted keys refused | executed-pass |
| Converter spec (14): new test that the create path's defaults never silently change an import | executed-pass |
| Contract suite (104), including OpenAPI route coverage for the four routes; typecheck and lint | executed-pass |
| Mutation A1: apply ignores blocking paths | executed-fail as intended (1 test) |
| Mutation A2: extra acknowledgements accepted | executed-fail as intended (1 test) |
| Mutation A3: missing acknowledgements accepted | executed-fail as intended (1 test) |
| Mutation A4: import record dropped from the audit row | executed-fail as intended (1 test) |
| Mutation A5: idempotency hash ignores the source | executed-fail as intended (1 test: the reused key replayed instead of conflicting) |
| Mutation A6: restricted keys allowed to import | executed-fail as intended (1 test) |
| Mutation A7: the create path's default Tools kept | executed-fail as intended (1 test) |

## Function Tool parity P1a: tool-call envelope codecs and a least-privilege context

**Why.** The reference Function Tool POSTs a tool-call envelope and reads `results[]`. Acalys sent only the arguments. Per `docs/FUNCTION_TOOL_PARITY_AUDIT.md` and the owner decisions of 15 September 2026, this is a missing Function Tool capability, not an import workaround.

**What changes:**
- **Protocol per Tool.** `fn.protocol` is `direct` (absent means direct), `tool-call-envelope` (native) or `compatible-tool-call-envelope`. No product concept is named after a vendor.
  - Every protocol shares one runtime path: validation, static fields, encryption, credentials, SSRF-pinned transport and idempotency.
  - Only the framing differs, in the pure module `runtime/tool-call-codecs.ts`.
  - An envelope is always POSTed to the Tool's Server URL. A direct Tool keeps its request URL, method and output exactly as before.
- **Context.** Execution identity is always sent: the call's id, type and status, and the Assistant's name and version.
  - `fn.sharedContext` holds per-Tool opt-ins for customer, phone number, conversation and variables; absent means none.
  - Each opt-in also needs organization policy: compliance mode `off` and privacy mode off. An unknown compliance mode shares nothing.
  - Customer and phone-number fields are allowlisted.
  - The conversation carries only non-empty user and assistant words, with no system prompt and no raw tool output.
  - Variables never carry the protected roots (`call`, `assistant`, `customer`, `phoneNumber`, `transport`).
  - Every section has a hard limit. When the whole envelope is too large, conversational sections are shed before the call fails; the tool call itself is never cut.
- **Decode.** A result or error is taken only from the entry whose `toolCallId` matches this call. A non-2xx, truncated or non-JSON response, or one with no entry, becomes an error the model is told about, never a guessed result.
  - Response variables are extracted from the returned result, not the envelope around it.
  - A server spoken line replaces the configured complete or failed line, but only when its type matches the outcome.
- **Publish.** A synchronous Function or API request Tool waits at most 60 seconds (async allows up to 300 when P2 lands).
  - An envelope needs a Function Tool with a Server URL.
  - The compatible envelope refuses the variables opt-in, because its schema has no field for variables.
- **Integrity.** Both new fields are optional with no default, so the parsed-snapshot hash of every existing version is unchanged.
- **Dashboard.** Server Settings gains a request-format selector and context opt-ins (Function Tools only). The timeout slider caps at 60 seconds unless the Tool is async.

**Not in P1a:**
- The destination fallback chain (P1b).
- Async execution (P2).
- Retry policy (P3).
- Nested schemas and alias expressions (P4).
- Rejection plans (P5).

| Check | Result |
| --- | --- |
| Codec spec (11): native and compatible shapes; allowlists; policy denial under HIPAA, privacy mode and unknown compliance; per-section limits keep the newest messages; shedding; decode by `toolCallId`; outcome-matched spoken lines; unreadable responses never guessed | executed-pass |
| Runtime envelope spec (6): POST with credentials, idempotency and static fields; error with server line; variables from the result; non-2xx; no context without a session; direct Tool unchanged | executed-pass |
| Publish validation spec (4) and session spec (2): server line replaces the configured line and ends the turn; the session hands the call's context | executed-pass |
| Integrity: a version without a protocol verifies unchanged and gains no field | executed-pass |
| Backend unit suite (1778 tests), backend and frontend typecheck | executed-pass |
| Mutations M1–M12 (policy gate, protected roots, `toolCallId` match, non-2xx, spoken-line type match, customer allowlist, shedding, system-hint end call, 60-second cap, compatible variables, server-line precedence, blank history) | executed-fail as intended (each) |
| Mutation M13: envelope dispatch skipped | executed-fail as intended |
| Resolution integration spec (33, 2 new): an envelope Tool resolves to its Server URL with its protocol and shared context while a direct Tool keeps its request URL and shares nothing; publish refuses a synchronous Tool over 60 seconds and an envelope Tool with no Server URL | executed-pass |
| Mutation M14: envelope Tools resolve to the request URL | executed-fail as intended (1 test) |
| Contract suite (104), including OpenAPI coverage of `ToolSharedContext` and the protocol fields | executed-pass |

## Function Tool parity P1b: destination precedence, frozen at admission

**Owner decisions (15 September 2026).** The canonical precedence for a Function Tool that sends a tool-call envelope:

```
Tool Server → Assistant Runtime Server → Call Phone Number Server → Refusal
```

Inherited destinations need an explicit subscription. Authentication is destination-scoped. Routing is frozen at admission, and security and secrets are revalidated before delivery. The design is recorded in `docs/FUNCTION_TOOL_PARITY_AUDIT.md` under *P1b*.

**What changes:**
- **Routing.** A pure module, `runtime/tool-call-routing.ts`, picks the destination.
  - A Tool with its own Server URL uses it.
  - Otherwise the Assistant Runtime Server is used, then the Call's phone number server, each only if it subscribes to `runtime.tool.calls.requested`.
  - Direct and non-Function Tools are not routed.
- **Admission.** All four admission paths (create, both dispatcher paths, inbound) freeze `route: { destination, urlHash }` onto each envelope Tool entry.
  - The Assistant Runtime Server subscription comes from the admitted version's snapshot. The phone number server's comes from its current configuration.
  - Campaign preflight judges routability through every number the campaign dials.
- **Migration 0091.**
  - `validate_call_runtime_resolution` is replaced in place. Its tool-entry allowlist admits `route` as exactly a known destination and a 64-hex hash, never a URL. It refuses a phone number route on a Call with no phone number.
  - `acalys_phone_number_server_is_valid` is replaced in place and accepts an optional, bounded `messages` array. It refuses a subscription with no URL. Rows written before this change stay valid.
- **Worker resolution.**
  - An envelope Tool with no route is `no_tool_call_destination`. A Call admitted before routes existed falls back to the Tool's own Server URL.
  - For an inherited route, the destination's current URL must hash to the frozen value (`tool_call_destination_changed`) and must still subscribe (`tool_call_destination_unsubscribed`).
  - The destination's own header values, credential and (for the Assistant) signing secret are decrypted and re-checked. The Tool's own headers, credential and encrypted paths are never used there (`encrypted_paths_require_tool_server`).
  - A synchronous call is capped at 60 seconds, whatever the destination allows.
- **Delivery.** A call to an inherited Assistant Runtime Server carries `x-acalys-runtime-signature: t=…,v1=HMAC-SHA256(secret, "t.body")`. The header name is reserved against configured headers.
- **Phone numbers.** The server gains a `messages` subscription: API schema, stored shape, tolerant read, and OpenAPI.
- **Tool publish.** An envelope Tool no longer needs its own Server URL, because the Call supplies the destination.
- **Dashboard.** The Assistant Webhook Server section and the phone number Server URL section each gain a "Receive tool calls" toggle.

**Stricter than the pre-delivery Runtime Server note.** Secrets are only ever sent to the URL the destination is configured for now. A Call pinned to an older Assistant version whose Runtime Server has since moved is refused, not sent the new secrets at the old URL.

**Not in P1b:**
- Binding the Assistant "Server Messages" picker to the runtime message catalog. It still keeps local state and external wire names.
- Async execution (P2), retry (P3), nested schemas and alias expressions (P4), rejection plans (P5).

| Check | Result |
| --- | --- |
| Routing spec (6): precedence, subscription required, blank URL, direct/non-Function not routed, stable hash with no URL stored | executed-pass |
| Phone number server spec (subscriptions: catalog types only, URL required, catalog order, tolerant read, patch keeps or replaces) and management spec fixture | executed-pass |
| Envelope spec: an inherited Runtime Server call is signed over the exact bytes sent; the secret is never sent; no signature without a secret | executed-pass |
| Migration contract (0091): route shape, phone route on a phone-less Call, every 0058 rule kept, phone server floor kept whole plus bounded subscriptions | executed-pass |
| Resolution integration (38, 5 new): encrypted paths at an inherited destination are `encrypted_paths_require_tool_server`; inherits a subscribed Runtime Server with its own headers and signing secret, never the Tool's credential; the route is frozen with no URL stored; an unsubscribed Runtime Server is `no_tool_call_destination`; a Runtime Server moved and republished after admission is `tool_call_destination_changed`; the phone number server is the last fallback with the 60 s cap, and unsubscribing is `tool_call_destination_unsubscribed` | executed-pass |
| SQL invariants integration (16): a route carrying a URL, a non-hash, an unknown destination or a non-object is refused by the route check; a phone number route on a web Call is refused. The route cases bind a real array, since a JSON string would be refused earlier by the array check and prove nothing | executed-pass |
| Phone number management integration (14), against the replaced store-time floor | executed-pass |
| Backend unit suite (1792), backend and frontend typecheck, phone number detail behaviour (20, 2 new), frontend behaviour suite (461) | executed-pass |
| Mutations R1–R7, R9–R13: routing ignores the subscription; the Runtime Server step skipped; the signature dropped; a subscription allowed without a URL; the URL hash not revalidated; the subscription not revalidated; the Tool's credential used at an inherited destination; the destination's headers dropped; the 60 s cap removed; the route not frozen at admission; a phone number route allowed on a phone-less Call (database); the signing secret not delivered | executed-fail as intended (each) |
| Mutation R8: encrypted request paths allowed at an inherited destination | executed-fail as intended (1 test) |

## Function Tool parity P2: durable async execution

**Owner decisions (15 September 2026).** An async Function Tool acknowledges the model immediately. Its result is recorded in the Call log and never enters the conversation. An async Tool cannot declare response variables or aliases. Every async version is honoured.

On Call end the owner's design is detached and durable: *once Acalys tells the model an async action was accepted, ending the Call cannot revoke that acceptance.* Aborting a client socket cannot undo a side effect that already reached the destination. The design is recorded in `docs/FUNCTION_TOOL_PARITY_AUDIT.md` under *P2*.

**What changes:**
- **Live session.**
  - Arguments are validated and static fields applied before anything is stored.
  - The execution is persisted through a durable acceptor, and only then is the model told "started … will not be reported".
  - Nothing is sent from the session.
  - Without an acceptor, an async Tool refuses rather than running synchronously.
  - The session records `tool.execution.accepted`.
- **Shared request path.** `sendToolRequest` covers request-field encryption, direct or envelope framing, idempotency, authentication, signing, sending and envelope decode. Synchronous calls and the executor both use it, so neither has a second copy of the transport rules.
- **Migration 0092: `tool_executions`.**
  - Each execution moves `accepted → dispatching → succeeded | failed | timed_out`, with one row per model call id.
  - The deadline is acceptance plus the Tool's budget, at most 300 seconds, enforced by a check.
  - At most one dispatch attempt.
  - The request envelope is whole or absent. A terminal row holds no request, and a lease exists only while dispatching.
  - Outcome codes come from a closed vocabulary.
  - The Call log event-type check gains `tool.execution.accepted` and `tool.execution.timed_out`, and reserved execution attempt 1001 is admitted for detached writers.
- **Stored request.** It holds the arguments after static fields, the context sections allowed at acceptance, and the non-sensitive identity: never a URL, header or credential. It is AES-GCM encrypted under an AAD binding organization, Call and execution, registered for key rotation, and purged at any terminal state.
- **Executor** (`ToolExecutionService`, `tool-execution-worker`):
  - It claims with `SKIP LOCKED` and hashed leases, and re-resolves the Tool through the live resolver, so P1b route revalidation and destination-scoped authentication apply.
  - It dispatches once within what is left of the budget, through the pinned client with a 300-second ceiling, and completes by compare-and-swap.
  - Lease recovery: if nothing was sent, the execution is released to `accepted`; if dispatch had begun, it is `failed` (`executor_lost`) and never sent again.
  - Accepted work past its deadline becomes `timed_out` without being sent.
  - The terminal event goes under reserved attempt 1001, and only when the member active at acceptance had logging on.
- **Publish and admission.** Response variables and aliases on an async Tool are refused at publish. An already-published async version that has them is unresolvable (`async_tool_response_contract`). An inherited destination's timeout is capped at 300 seconds for async and 60 for synchronous.
- **Deployment.** The executor is a separate process: `npm run tool-execution:worker` (development) or `tool-execution:worker:start` (built). The backend image's default command starts only the API, as for every other worker, so a deployment must run this worker for async Tools to be carried out.

**Not in P2:** retries (P3); a platform or admin cancellation surface, and with it `aborted`; organization-fair claiming across tenants within one tick.

| Check | Result |
| --- | --- |
| Async module spec (8): deadline and ceiling, remaining budget, acknowledgement text, dispatch classification, closed outcome vocabulary | executed-pass |
| Acceptance spec (7): persists and acknowledges without sending; stores only policy-allowed sections and no configuration or secret (nothing under HIPAA, nothing for a direct Tool); refuses without an acceptor; surfaces a persistence failure; validates before persisting; synchronous Tools unchanged | executed-pass |
| Publish spec: async Tools refuse response variables and aliases; synchronous keep them | executed-pass |
| Migration contract (0092) and Call log taxonomy contract, which now reads the latest migration defining the constraint | executed-pass |
| Durable execution integration (8): persisted before anyone is told, encrypted, with the database deadline; a repeated call id is the same execution; dispatched exactly once within budget, request purged, terminal event under attempt 1001; nothing logged when logging was off at acceptance; spent budget `timed_out`, error status `failed`; a vanished worker never causes a second send and unsent work is released; overdue work times out unsent; a Tool the Call does not resolve is refused unsent; the database refuses a finished row holding its request and a deadline beyond 300 seconds | executed-pass |
| Encryption rotation integration (12) with the new domain; Call log artifact integration (14) | executed-pass |
| Backend unit suite (1814), typecheck, lint; runtime Tool specs unchanged across the shared-path refactor (70) | executed-pass |
| Mutations P2-1–P2-11 (integration baseline passed first): an async Tool runs in the session; no durable acceptor required; context policy ignored at acceptance; publish allows a response contract on an async Tool; claiming ignores the deadline; recovery re-sends dispatched work; an unresolvable Tool is dispatched; the logging-off gate removed; the 300 s ceiling not passed to the transport; a spent budget misclassified; a repeated call id creates a second execution | executed-fail as intended (each) |
| Dashboard: an async Function Tool's editor says response variables and aliases do not apply and that publishing refuses them, and keeps both sections editable so existing entries can be removed; a synchronous Tool shows no note (behaviour, 2) | executed-pass |
| Not yet test-covered: the resolver's `async_tool_response_contract` refusal (publish refuses such versions, so one cannot be created through the API); the session's `tool.execution.accepted` log event; the HTTP client's raised ceiling (the pinned client cannot reach a local server) | unverified |

## Function Tool parity P3: retry policy

**Owner decisions (15 September 2026):**
- A Function Tool uses `fn.retryPolicy`, the Runtime Server shape, so Acalys has one retry vocabulary.
- A synchronous Tool's retries share its timeout (at most 60 seconds).
- Only a request that provably never reached the server, or a 429/5xx not listed as non-retryable, is retried. A timeout or a dropped connection after sending, and any other 4xx, never is.
- Async executions retry by the same policy within their 300-second budget, and an execution whose outcome is unknown is never re-sent.

The design is recorded in `docs/FUNCTION_TOOL_PARITY_AUDIT.md` under *P3*.

**What changes:**
- **Schema.** `RetryPolicySchema` is exported from the Runtime Server schema and reused as the optional `fn.retryPolicy`. It has no default, so every existing version's snapshot hash is unchanged; absent means no retries.
- **Transport evidence.** The pinned client marks a failure `notSent` only when it happened before a TLS connection was established (resolution, connect or handshake). A reused keep-alive socket counts as connected from the moment it is assigned. Retry eligibility is decided from that fact, never from an error message.
- **Retry decision** (`runtime/tool-retry.ts`, pure): which failures retry, fixed or exponential delay capped at `maxDelaySeconds`, and no retry whose delay plus a one-second attempt would not fit in what is left of the budget.
- **Synchronous path.** Attempts and delays share the Tool's timeout, and each attempt gets only the time left. Every attempt carries the same idempotency key. A refused request (encryption, framing or authentication) is configuration and is never retried.
- **Async executor.** It applies the same decision within the execution deadline and records each retry's attempt number only while it still holds a live lease. Migration 0093 widens `tool_executions_attempts_chk` to 0–11. An unknown outcome and `executor_lost` are never re-sent.
- **OpenAPI.** A `ToolRetryPolicy` component, referenced by the Function config, the version snapshot and the patch.
- **Dashboard.** Server Settings gains retry controls: on/off (starting from two short fixed retries), strategy, maximum retries, delay, the ceiling for an exponential schedule, and non-retryable statuses. The hint says the caller never waits longer.

**Not in P3:** honouring a server's `Retry-After` header (the transport does not surface response headers).

| Check | Result |
| --- | --- |
| Retry decision spec (9): retryable failures, never an unknown outcome or a 4xx other than 429, the non-retryable list, fixed and exponential delays under the ceiling, the retry count, a retry that does not fit the budget, no policy | executed-pass |
| Synchronous retry spec (9): a 5xx retried to success under one idempotency key; never-sent retried; a timeout after sending never retried; 404 and a listed status never retried; the retry count; a retry that does not fit the timeout; each attempt gets only the time left; no policy; an envelope Tool's 5xx retried before decode | executed-pass |
| HTTP client spec: a destination refused before connecting is `notSent`; a request refused for its own shape is not | executed-pass |
| Durable execution integration (11, 3 new): a 5xx retried within the budget to success under one idempotency key (attempts 2); never-sent requests retried to success (attempts 3); an unknown outcome is never re-sent (attempts 1) | executed-pass |
| Contract suite (104) with the `ToolRetryPolicy` component; migration contract (0093); backend typecheck | executed-pass |
| Dashboard retry controls (behaviour, 3): turning retries on starts from the default policy; turning them off removes it; a synchronous Tool's hint says the caller never waits longer; the ceiling control appears only for exponential backoff | executed-pass |
| Backend unit suite (1835), lint; frontend behaviour suite (466), typecheck and lint | executed-pass |
| Mutations P3-1–P3-6: an unknown outcome retried; a 4xx retried; the non-retryable list ignored; a retry that does not fit the budget started; exponential delay without its ceiling; every transport failure treated as never sent (caught by the synchronous spec and the executor integration) | executed-fail as intended (each) |
| Not test-covered: the pinned client's `notSent` for a connection or handshake failure against a real server (the client refuses every local address), and the executor's lease check between retries | unverified |

## Function Tool parity P4: nested parameters and alias expressions

**Owner decisions (15 September 2026):**
- Nested parameters are stored as builder rows, with a JSON Schema import onto those rows and an export of what the model receives.
- The runtime enforces structure (types, requirements, undeclared keys under strict, integer enums) plus a bounded `pattern`. `format` is only advertised to the model.
- An alias expression renders strictly to a string.

The design is recorded in `docs/FUNCTION_TOOL_PARITY_AUDIT.md` under *P4*.

**What changes:**
- **Schema.** A property row gains optional `properties` (objects), `items` (arrays), `pattern` and `format`. `integer` is now accepted: the dashboard already offered it and the backend refused it. An alias gains optional `expression`. None of the new fields has a default, so every existing version's snapshot hash is unchanged.
- **Parameter schema** (`tools/parameter-schema.ts`):
  - At most five levels of properties (an array's item definition counts as a level) and 250 nodes.
  - A flat block builds exactly the schema it always did, and the Tool's `strict` flag closes every level.
  - Publish refuses a pattern with backreferences, lookbehind, a quantified group containing a quantifier, or quantified alternation. At runtime a pattern is tested only against inputs of at most 10,000 characters.
- **Runtime.** The model's arguments are checked at every level before anything is sent.
  - An expression alias renders through the strict template engine over the variables extracted from this response only.
  - A value the response did not provide fails the extraction, and so does a result over 4,000 characters.
- **Publish.**
  - `parameters` issue: a schema the runtime cannot build.
  - `fn.aliases.<i>.expression` issue: an invalid expression, or one naming anything but this response's variables.
  - `sip.headers` issue: nested SIP headers.
- **Ids.** Nested rows and item definitions get server-owned ids at every level, and an id copied onto two rows is kept only once.
- **OpenAPI.** The `ToolSchemaProperty` component is recursive and gains `integer`, `properties`, `items`, `pattern` and `format`; `ToolResponseAlias` gains `expression`.
- **Dashboard.**
  - Parameters nest objects and array items and show a pattern and a format on strings.
  - Changing a property's type drops the fields only the old type carried.
  - The JSON tab used to parse and then discard what was pasted. It now shows the published schema, imports a pasted one onto builder rows, and lists by path any keyword it cannot hold, applying only after confirmation.
  - Aliases switch per row between a path and an expression; Function and API Request Tools share one Aliases card.
  - SIP headers and the API Request body stay flat.

| Check | Result |
| --- | --- |
| Parameter schema spec: flat schema unchanged, nesting, integer enum, pattern and format, refusals, bounded patterns, five levels publish and a sixth does not, argument checks at every depth | executed-pass |
| Alias expression spec; runtime spec (4): nested arguments sent, four nested violations refused before sending, an expression composed from this response, a missing value fails the extraction | executed-pass |
| Publish spec (9): nested shapes accepted; five unbounded or invalid patterns refused; five levels and a sixth, with array items as a level; a non-integer integer enum; flat SIP headers; expressions over this response's variables only; nested ids replaced, kept and never duplicated | executed-pass |
| Resolution integration (40, 2 new): a strict nested Tool with an expression alias publishes and resolves `additionalProperties: false` at every level; an unbounded pattern and an expression over a Call variable are refused at publish with 422 | executed-pass |
| Dashboard (behaviour, 10): a child property added to an object; a type change drops pattern and format; the JSON tab shows the published schema and imports nested array items; unsupported keywords listed and applied only on confirmation; invalid JSON refused; alias path and expression switching; import depth matches publish | executed-pass |
| Contract suite (104); backend typecheck and lint; frontend behaviour suite (476), typecheck and lint | executed-pass |
| Mutations P4-1 to P4-7, each caught: an unbounded pattern accepted; a sixth level accepted; nested object children unchecked; array items unchecked; an expression over unknown variables accepted; nested client ids kept; the import dropping unsupported keywords without confirmation | executed-fail as intended (each) |
| Not test-covered: the pattern boundedness check is a heuristic, not a proof of linear-time matching, and the 10,000-character input cap is what bounds the rest | unverified |

## Function Tool parity P5: rejection plans on reusable Tools

**Owner decisions (15 September 2026):**
- **A rejection is a decision, not a failure.**
  - Nothing is sent, accepted or left on a mailbox.
  - The model gets the stable `tool_call_rejected` result, never naming the matched condition.
  - An authored line plays in the trusted lane.
  - No `request-failed` line plays, and the Call log records the rejection apart from failures.
- **Reuse the Acalys rejection plan, with its condition promoted to one shared primitive.** For parity, regex conditions gain integer message positions and Liquid conditions gain `messages` and `now`.
- **Every reusable Tool** (Function, API Request, Voicemail) honours its plan: after argument validation, before the first effect.
- **A reusable condition tree builder**, with JSON import and export of the same tree.

The design is recorded in `docs/FUNCTION_TOOL_PARITY_AUDIT.md` under *P5*.

**What changes:**
- **Shared condition primitive** (`conditions/condition.schemas.ts`):
  - `RuntimeCondition` and `RejectionPlanSchema` move out of the Squad schemas, which re-export them under their old names.
  - Regex `position` accepts an integer from -200 to 199.
  - The evaluator indexes within the targeted role, and an index past the transcript is unmet.
  - Template conditions render over the variables plus `messages` and `now`, and the runtime names win.
  - Stored handoff plans parse unchanged.
- **Tool document.** Optional `rejectionPlan` with no default, so snapshot hashes are unchanged. A PATCH replaces it whole, and `null` removes it.
  - The response and publish-validation entities, which list fields one by one, now carry it.
- **Publish.** A plan is refused on a Tool type that does not honour it, and so are unbounded patterns (by path, nested groups included) and Liquid that does not parse, in a condition or the message.
- **Resolution.** The plan is frozen on resolved HTTP and voicemail Tools only when it can refuse, so a Tool without one resolves exactly as before. A stored plan that no longer parses is `invalid_rejection_plan`.
- **Runtime.**
  - `RuntimeToolSet.rejection(call, context)` decides a call. An invalid call is not a rejection, and a match returns the stable result plus an optional rendered line.
  - The session asks before lifecycle speech. On a rejection it logs `tool.execution.rejected` (outcome `rejected`), commits the result, speaks the line, and skips the call.
  - Squad tool overrides forward the decision.
- **Migration 0094.** The Call log event-type constraint gains `tool.execution.rejected`.
- **OpenAPI.**
  - A shared `RuntimeCondition` component.
  - `RejectionPlan` now documents the condition tree; it wrongly described a single `condition` string before.
  - `rejectionPlan` is added on the Tool document, snapshot and patch.
- **Dashboard.** A Rejection Plan card on Function, API Request and Voicemail Tools, holding:
  - the on/off switch and the ALL/ANY operator;
  - the `ConditionTreeBuilder`, with regex rows (pattern, role, position including by index, negate), Liquid rows and nested groups to depth 4;
  - the message;
  - a JSON tab that reads and writes the same tree.

  The plan is saved only once the server would accept it, so an unfinished pattern never fails the Tool's autosave. Turning the plan off sends `null` so the saved plan is really removed.

**Not in P5:**
- Applying the bounded-pattern publish check to Squad handoff plans. It would refuse existing drafts at their next publish, so it needs its own decision.
- Moving the Squad handoff inspector onto the builder.
- The I3 mapping of Vapi `regex`/`liquid`/`group` conditions, with `IMPORT_BLOCKED` beyond the bounds.

| Check | Result |
| --- | --- |
| Condition parity spec (10): integer positions from either end, within a role, past the transcript, named positions unchanged, index bounds; `messages` and `now` in templates, variables unable to shadow them; a stored handoff plan parses unchanged; on-condition without conditions and never with conditions refused | executed-pass |
| Existing condition, handoff and Squad specs (24 files, 268) against the moved primitive | executed-pass |
| Runtime rejection spec (9): stable result that never names the match; no request; an authored line rendered over variables; invalid arguments not a rejection; async never accepted; no plan, never plan or unknown name never refuses; voicemail refused before anything is left, or left when unmatched; frozen plans and `invalid` | executed-pass |
| Session gate spec (4): decided from the transcript; never started, lifecycle speech never planned, never executed; logged as rejected, not started or failed; stable result committed and the model answers; an authored line spoken instead; an unmatched call runs as before | executed-pass |
| Publish spec (4): a bounded plan accepted on Function, API Request and Voicemail; refused on other Tool types; unbounded patterns refused by path in nested groups; invalid Liquid in a condition and the message | executed-pass |
| Resolution integration (42, 2 new): a published plan with an integer position and a `messages` template is frozen for the runtime and returned by the API, and PATCH `null` removes it; an unbounded pattern is refused at publish with 422 | executed-pass |
| Dashboard (behaviour, 10): condition checks mirror the server; five levels refused; JSON round-trip, defaults filled, out-of-shape input refused with the reason; an unfinished condition not saved; a nested group and an index position saved; turning it off sends `null`; a pasted plan applied onto the tree | executed-pass |
| Contract suite (104) with the 0094 taxonomy and OpenAPI components; backend unit suite (1892), typecheck and lint; frontend behaviour suite (486), typecheck and lint | executed-pass |
| Mutations P5-1 to P5-10, each caught: the session never consulting the plan; a rejection logged as a failure; rejection before argument validation; an unparseable plan frozen as none; a negative index off by one; variables shadowing `messages`/`now`; unbounded patterns published; a plan published on a non-enforcing type; the card saving an unfinished plan; turning it off sending `undefined` | executed-fail as intended (each) |
| Not test-covered: the session driving the real resolved Tool set end to end (the gate is tested with an injected set, and the Tool set's decision separately) | unverified |
