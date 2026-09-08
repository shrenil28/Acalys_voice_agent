# Phase 3A.1 — per-organization provider credentials

Opened 8 September 2026. Branch `slice/3b1-squads-persistence`.

Read this before touching `provider_catalog_entries`, `organization_credentials`, or anything
that hands an API key to a runtime adapter.

---

## The defect this phase closes

Every provider secret the voice runtime uses is **platform-level**, read from process
environment variables at worker boot:

```text
backend/src/bin/runtime-worker.ts:250   deepgramApiKey: config.DEEPGRAM_API_KEY
backend/src/bin/runtime-worker.ts:251   openaiApiKey:   config.OPENAI_API_KEY
backend/src/modules/runtime/adapters/livekit-room-adapter.ts:20  config.LIVEKIT_API_KEY
```

One Deepgram account, one OpenAI account, one LiveKit project, shared by every organization on
the deployment. Consequences, all of them real today:

- an organization cannot bring its own provider account, which is table stakes for the category;
- provider spend cannot be attributed to the organization that caused it, so usage and cost
  accounting has no correct denominator;
- one organization's traffic consumes another's rate limit, and there is no per-organization
  quota that could stop it;
- a provider key compromise is deployment-wide rather than tenant-wide.

`organization_credentials` already has the `provider` family, `provider_key`, a typed capability
model and AES-256-GCM storage — all of which landed in Phase 3A.1A (migration `0031`). What it
does not have is a way to *create* a provider credential, anything that *derives* a provider
capability, or any *consumer* that resolves one. The provider half was deliberately modelled and
left inert:

```text
credential-policy.ts:79    KINDS_BY_FAMILY.provider = []          <- nothing can be created
credential-policy.ts:108   capabilitiesFor(provider) -> []        <- and would grant nothing
credential.service.ts:118  family: "server_auth"  (hardcoded)     <- the only create path
```

## Scope decision, 8 September 2026

The maintainer's direction is explicit that this is **P0 and includes runtime consumption**, not
only storage: resolve at Call admission, decrypt only inside the worker, never expose a provider
secret to logs, transcripts, audit, webhooks/outbox or the frontend, plus fallback/selection
policy, per-organization quotas, provider-specific error normalization, and usage/cost
attribution to the correct organization.

That is a program, not a slice. It is decomposed below and executed **one round at a time**,
each round accepted before the next begins, per the depth-first rule in the constitution.

Verification-on-save is in scope from Round 1 by explicit direction: a stored key that was never
checked is a Call that fails in front of a customer.

---

## Round decomposition

| Round | Boundary | Status |
|---|---|---|
| **1** | Provider registry, provider-family credentials, capability derivation, verification on save | **COMPLETE (local); canonical CI pending** |
| 2 | Selection policy + resolution frozen at Call admission | not started |
| 3 | Worker-side decryption boundary and provider error normalization | not started |
| 4 | Per-organization quotas, usage and cost attribution | not started |
| 5 | LiveKit and remaining provider breadth | not started |

The ordering is forced, not preferential. Round 2 cannot resolve a credential that Round 1 has
no way to create; Round 4 cannot attribute cost to an account Round 2 has not yet selected.

### Why LiveKit is Round 5 and not Round 1

LiveKit is infrastructure Acalys operates, not a provider the customer chooses per Assistant. Its
credential is a `(url, key, secret)` triple that provisions rooms, and a per-organization
LiveKit project changes where the media plane lives — which is the reserved customer-hosted
runtime differentiator the constitution says must not be built early. Round 1 models the shape so
Round 5 needs no second credential redesign, and creates none.

---

# ROUND 1 — provider registry and credential capability foundation

## 1.1 The registry is code, and the table is its projection

`provider_catalog_entries` (migration `0003`) is a seeded table with a free-form `capabilities`
jsonb blob — `{"supportsCustomCredentials": true}`, `{"managed": true}` — that
`ProviderCatalogService.list` passes straight through to the dashboard. Nothing in it says what a
provider *needs* in order to be usable, so nothing can validate a provider credential against the
provider it claims to be for.

Worse, there are **three disagreeing sources of provider truth**:

```text
provider_catalog_entries          26 rows, advertised to the dashboard
runtime-pipeline-support.ts:11    3 providers the adapters can actually drive
assistant.schemas.ts:7,27         the z.enum() a customer may actually select
```

A customer can therefore configure ElevenLabs from the catalogue and discover at Call admission
that this deployment cannot execute it — and, in the other direction, `acalys` was **selectable
and executable while absent from the catalogue entirely**, so the one voice provider this
deployment can actually drive was the one it never advertised.

Round 1 makes a typed, code-owned registry authoritative, and the table its serving projection,
proven identical by test. This follows the existing `encrypted-domain-registry.ts` idiom, which
exists for exactly the same reason: one declaration, cross-checked against the schema, rather
than a fact restated in several places that drift.

**A credential belongs to a provider account, not to a provider kind.** The table's primary key
is `(kind, provider_key)`, so Deepgram appears twice (transcriber and voice) and OpenAI twice
(model and voice). One Deepgram key serves both. The registry is therefore keyed by
`providerKey` with a set of kinds, and the projection expands to rows — which is also what makes
`capabilitiesFor()` able to return `["provider_transcriber", "provider_voice"]` for a single
Deepgram credential.

## 1.2 The inventory, and which providers may hold a credential

The provider inventory was taken from the reference platform's own documentation index
(`docs.vapi.ai/llms.txt`, retrieved 8 September 2026) so that no customer capability is missed.
That comparison found Acalys short by **29 providers and two entire categories**:

```text
transcriber     5 of 12   missing openai, google, azure, elevenlabs, cartesia, soniox,
                                  talkscriber, xai
model           6 of 18   missing gemini, mistral, deepseek, openrouter, perplexity, cerebras,
                                  deepinfra, xai, azure-openai, anthropic-bedrock,
                                  inflection-ai, minimax
voice           9 of 18   missing hume, inworld, microsoft, minimax, neuphonic, sesame,
                                  smallest-ai, wellsaid, xai
cloud           0 of  4   s3, gcp, cloudflare, supabase -- the kind did not exist
observability   0 of  1   langfuse                      -- the kind did not exist
```

The dashboard's Integrations page already rendered Cloud and Observability sections against a
catalogue whose `kind` CHECK admitted neither, so those providers had nowhere to live at all.



Verification-on-save means a provider can only be enabled if there is a **documented,
authenticated, side-effect-free endpoint** to verify a key against. Endpoints below were
retrieved from each provider's own documentation on 8 September 2026, not from memory.

| Provider | Kinds | Probe | Auth |
|---|---|---|---|
| `openai` | model, voice, transcriber | `GET https://api.openai.com/v1/models` | `Authorization: Bearer` |
| `anthropic` | model | `GET https://api.anthropic.com/v1/models` | `x-api-key` + `anthropic-version: 2023-06-01` |
| `groq` | model | `GET https://api.groq.com/openai/v1/models` | `Authorization: Bearer` |
| `gemini` | model | `GET https://generativelanguage.googleapis.com/v1beta/models` | `x-goog-api-key` |
| `mistral` | model | `GET https://api.mistral.ai/v1/models` | `Authorization: Bearer` |
| `openrouter` | model | `GET https://openrouter.ai/api/v1/key` | `Authorization: Bearer` |
| `deepgram` | transcriber, voice | `GET https://api.deepgram.com/v1/projects` | `Authorization: Token` |
| `assembly-ai` | transcriber | `GET https://api.assemblyai.com/v2/transcript` | `Authorization` (raw key, no prefix) |
| `elevenlabs` | voice, transcriber | `GET https://api.elevenlabs.io/v1/models` | `xi-api-key` |
| `cartesia` | voice, transcriber | `GET https://api.cartesia.ai/voices` | `Authorization: Bearer` + `Cartesia-Version` |

Two of these needed a decision rather than a lookup:

- **Gemini** documents both `?key=` and an `x-goog-api-key` header. The query form is not an
  option: a secret in a URL is written to our outbound logs, Google's access logs and every
  proxy in between, none of which redact query strings. A test asserts no probe URL can carry
  the secret.
- **OpenRouter's** models list is **public**, so probing it would return 200 for any string and
  report every key as valid. The key-introspection endpoint is the authenticated one.

`xai` was checked and deliberately left unsupported: its API reference documents only the
`/v1/responses` family, with no models-list or key-introspection endpoint, so there is nothing
read-only to verify a key against.

Every other catalogue provider declares **no credential support**, each with a recorded reason
rather than an omission:

- `whisper` — not a distinct provider account; it is a model served by another provider's key.
  Inventing a "Whisper account" endpoint would be fabricating a surface.
- `vapi` (displayed *Acalys*), `acalys`, `acalys-sip` — platform-managed. There is no customer
  account to hold a key for.
- `custom-llm` — authenticates to the **customer's own** endpoint, which is the `server_auth`
  family's job. A second path to the same thing is how two credentials end up meaning one.
- `twilio`, `vonage`, `telnyx`, `byo-sip` — carrier credentials already have a durable home in
  the Phone Number registration domain (migration `0053`, encrypted and org/number-bound). A
  second store for the same secret is a divergence waiting to happen, not a feature.
- every other catalogued provider — `together`, `anyscale`, `deepseek`, `perplexity`,
  `cerebras`, `deepinfra`, `azure-openai`, `anthropic-bedrock`, `inflection-ai`, `minimax`,
  `xai`, `google`, `soniox`, `talkscriber`, `gladia`, `speechmatics`, `playht`, `azure`,
  `rime`, `lmnt`, `hume`, `inworld`, `microsoft`, `neuphonic`, `sesame`, `smallest-ai`,
  `wellsaid`, and the cloud and observability providers — no verification endpoint confirmed
  from documentation during this round. They are catalogued so the capability is not missed,
  and enabling one is a registry entry plus its probe, not a redesign. Four of them
  (`azure-openai`, `anthropic-bedrock`, `aws-s3`, `langfuse`) additionally need a credential
  *kind* that does not exist yet — a key pair, a SigV4 signature, or a customer-chosen host —
  which is recorded on each entry rather than forced into the api_key shape.

## 1.3 Verification policy

The decision this hinges on is what happens when the provider is simply unreachable. Refusing to
store would mean a customer cannot onboard during an ElevenLabs incident; storing silently would
present an unchecked key as if it were checked. Neither is acceptable, so the outcome is recorded
rather than collapsed:

```text
2xx                        -> stored, verification_status = 'verified'
401                        -> REJECTED 422, nothing stored
403                        -> PROVIDER-SPECIFIC (see below); inconclusive for all ten today
timeout / DNS / 5xx / 429  -> stored, verification_status = 'unverified' + failure code
any other status           -> stored, 'unverified' + failure code (our probe is wrong, not their key)
```

Only an **authoritative negative** — the provider positively stating these credentials are bad —
refuses the write. Everything else is an absence of evidence and is recorded as such.

**403 is not an authoritative negative, and treating it as one was a defect** (corrected in
review before acceptance). A provider commonly returns 403 for a *valid* key that lacks
permission for the particular read-only endpoint being probed, which is an ordinary
configuration — a key entitled to run inference but not to list account resources. Condemning
it would have the customer re-issue a credential that was never broken.

Each provider therefore declares `probe.forbidden` explicitly, with no default, so adding a
provider forces the decision to be made and cited:

| Declaration | Meaning |
|---|---|
| `authoritative` | this provider documents 403 as the credential itself being invalid |
| `inconclusive` | 403 can mean a valid key lacking permission here — store `unverified` |

All ten enabled providers are `inconclusive`, and that is a finding rather than a default.
Two document the opposite of the original rule outright:

- **Anthropic** — 401 is `authentication_error` (key malformed, revoked or expired); 403 is
  `permission_error`, *"Your API key does not have permission to use the specified resource"*.
  That is a statement about workspace scoping on `/v1/models`, not about the key.
- **Deepgram** — 401 is *"Invalid credentials"*; 403 is valid credentials with inadequate
  access rights, documented explicitly for *"when a project isn't found"* — which is precisely
  the `/v1/projects` endpoint this build probes.
- **OpenAI** uses 403 for conditions unrelated to key validity, including unsupported region.
- **Gemini's** troubleshooting guide lumps 403 with 400 without separating an invalid key from
  a permission failure. Ambiguous documentation is not authority to call a key bad.

### What `verified` does and does not claim

`verified` means the provider accepted the key **on a read-only probe**. That proves
**authentication, not entitlement**: a verified OpenAI key is not thereby entitled to every
model or voice the account may later be asked for. The API description says so explicitly, and
capability/permission failures at execution time are Round 3's problem — they are not knowable
from here, and presenting verification as "provider fully ready" would be a claim this probe
cannot support.

On **rotation** the same policy applies with one difference that matters: an authoritative
negative must not replace a working secret. The rotation is rejected and the existing ciphertext
is left untouched.

Two structural rules, each with its own test:

- **The probe URL is a registry constant and is never derived from any request field.** A
  customer-supplied verification target would be an SSRF primitive that happily authenticates
  with the customer's own key.
- Verification still goes through `resolvePublicHttpsAddresses` with the connection pinned to
  the validated address, exactly as `HttpWebhookSender` does. A hostile resolver pointing
  `api.openai.com` at an internal address is the reason that layer exists.

The verifier is an injected port with a deterministic double for tests, and **fails closed in
production** if the double is what got wired — the same guard
`CallDispatchOrchestratorService` applies to `StubCallTransportProvider`.

## 1.4 Multiple keys per provider, and which one wins

An organization may hold more than one credential for a provider — separate keys per environment
is ordinary practice. That makes "which key does a Call use?" a real question, and leaving it
implicit is how a Call quietly bills the wrong account.

Exactly one credential per `(org_id, provider_key)` may be marked default, enforced by a partial
unique index rather than by service code. Round 2's selection policy resolves an explicit
reference first and falls back to the default; with no default and no explicit reference there is
no ambiguity to resolve, because there is nothing to choose.

## 1.5 Secret versioning

Rotation today replaces ciphertext in place, so nothing downstream can say which secret a Call
actually used. Round 1 adds a monotonic `secret_version`, incremented by the rotation itself.

The secret **material** is never versioned or retained: keeping superseded provider keys would
mean a rotation performed after a compromise leaves the compromised key in the database. The
version is an identifier for attribution and support, not a history of secrets.

## 1.6 The key-version defect, fixed at its root

`docs/BACKEND_INTEGRATION_STATUS_2026-09-06.md` records this as an unfixed release risk:

```text
credential.service.ts:343   if (row.keyVersion !== 1) throw ...
```

The check is wrong, not merely strict. `EncryptionKeyring.keyFor` already raises
`UnknownKeyVersionError` for a version the deployment does not hold, and never tries other keys —
so the guard adds nothing except rejecting a legitimately rotated credential that this deployment
*can* decrypt. It is removed here, in the service this round owns, and the operational condition
is surfaced from the keyring where it is actually known.

**The identical checks in `ToolService`, `ToolVersionService` and `RuntimeToolResolutionService`
are deliberately NOT touched in this round,** because tracing them found a second, worse defect
that needs its own slice:

> `toolVersionEnvelopeHash` (`tool-version-integrity.ts:54`) hashes the ciphertext, IV, tag and
> key version, and a published Tool version's immutable snapshot records that hash per header
> (`runtime-tool-resolution.service.ts:202`). Re-encrypting a Tool header under a new key
> therefore **invalidates the frozen version that references it** — key rotation and published
> Tool headers are currently incompatible. Removing the `!== 1` guards there without fixing the
> binding would convert a clean refusal into a broken execution path.

The comment on the `tool_version_http_headers` entry in `encrypted-domain-registry.ts` asserts the
opposite — *"their integrity hash covers the snapshot JSON and not these header rows, so
re-encrypting a header cannot invalidate a version"* — and is factually wrong. Corrected in place
so the next reader is not misled; the defect itself is recorded here for its own slice.

## 1.7 What Round 1 does NOT do

Stated so that absence is not later read as oversight:

- **No runtime consumption.** The worker still uses the platform key. Round 2 owns admission.
- **No frontend.** The Integrations cards stay inert. Making them a real connect dialog needs
  the registry's field descriptors, which is why it follows rather than leads.
- **No quotas or cost attribution.** Round 4.
- **No provider credential deletion cascade into Calls.** Nothing references one yet.

---

## Round 1 result

Executed locally on Node 24 / PostgreSQL 18.6 on 8 September 2026.

Two measured baselines, because a review correction landed after the first commit.

**At `5744c3c`** (the tree as first committed and pushed), re-measured rather than recalled:

```text
backend lint            clean
backend typecheck       clean
backend build           clean
unit                     930/930    (84 files)
contract                 103/103    (12 files)
integration              825/825    (67 files; 1 new file, 46 assertions)
migration 0057 forward  applied onto a populated database already at 0056, in 160 ms
```

**After the 403 correction** (defect 4 below), which added three tests and no migration:

```text
unit + contract         1035/1035   (96 files)
integration              826/826    (67 files)
```

The provider inventory comparison is what the round actually turned on. Acalys' catalogue
carried 26 rows; the registry now projects **61**, across two categories the schema previously
could not store:

```text
transcriber    5 -> 13      model  6 -> 18      voice  9 -> 19
cloud          0 ->  4      observability 0 -> 1     phone 6 -> 6 (unchanged)
credential-bearing rows: 15, covering 10 provider accounts
```

> **Count correction.** An earlier draft of this entry recorded `823/823` integration. The
> exact figure at commit `5744c3c` is **825**, re-measured on that tree rather than recalled:
> the 823 was written before the final two registry-projection tests were added and was never
> updated. The commit message's 825 was correct. Test counts are checkpoint evidence here, so
> the discrepancy is recorded rather than silently overwritten.

### Defects found and fixed inside this round

Three found during implementation, none of them noticed by reading the code, plus one found in
review:

1. **The managed voice provider was the wrong one.** The registry initially declared `vapi`
   executable for voice. `ProviderVoiceAdapter`'s union is `"acalys" | "deepgram" | "openai"`,
   and the private set this round replaced contained `acalys`, never `vapi` — so the change
   would have admitted Calls the adapter cannot synthesize a single frame for. Caught by
   `runtime-pipeline-support.spec.ts` the moment the private set was removed, which is the
   argument for removing it. The registry now records `acalys` as canonical and `vapi` as a
   superseded, de-listed catalogue row, and a test pins both.

   This also surfaced the third source of drift: `acalys` was **selectable in the Assistant
   schema and executable in the runtime while absent from the catalogue entirely**. The
   catalogue never listed the one voice provider this deployment can actually drive.

2. **The capability filter generated invalid SQL.** Drizzle expands a JS array in a `sql`
   template into a row constructor, so `= ANY(${providers})` became `= ANY(($1, $2))` and every
   `?capability=provider_*` request returned 500. Caught by the integration suite, not by
   typecheck — the template accepts the array happily. Replaced with `or(...)`/`inArray(...)`.

3. **The secret-version trigger broke encryption key rotation.** `EncryptionRotationService`
   re-encrypts the same plaintext under a new key, so the ciphertext changes while the secret
   does not — and the trigger's "ciphertext replaced ⇒ version must advance" rule refused the
   backfill outright. Caught by `encryption-rotation.e2e.spec.ts`. The rule now exempts exactly
   the re-encryption shape (key version moves, `secret_rotated_at` does not), and a test proves
   a secret swap cannot hide behind a key-version change to reach the exemption.

   One fixture in that suite was rewriting a secret in place to model a mid-window interloper.
   It now writes the way the system actually writes — ciphertext plus version — which makes the
   test more faithful, not less.

4. **403 was treated as an authoritative rejection for every provider** (found in review, not
   by a test — no test could have caught it, because the policy was self-consistent and simply
   wrong about the outside world). Corrected to a required per-provider declaration, evidenced
   from each provider's own error documentation. See the verification policy section above.

### A pre-existing defect this round found and did NOT fix

**Encryption key rotation currently breaks published Tool version headers.**

`toolVersionEnvelopeHash` hashes the ciphertext, IV, tag and key version, and a published Tool
version's immutable snapshot records that hash per header (`tool-version.service.ts:931`,
checked at `runtime-tool-resolution.service.ts:202`). Re-encrypting a header changes all four,
so the frozen version stops matching its own headers and the runtime refuses to execute the
Tool.

The comment on the `tool_version_http_headers` entry in `encrypted-domain-registry.ts` asserted
the opposite — *"their integrity hash covers the snapshot JSON and not these header rows, so
re-encrypting a header cannot invalidate a version"* — and has been corrected in place, with a
warning not to rotate keys against a deployment holding published Tool headers.

The fix is to bind the snapshot to the **plaintext** (a keyed digest that survives
re-encryption) rather than to the envelope. That needs its own slice and a migration for
existing snapshots, so it is recorded rather than attempted here. This is also why the
identical `keyVersion !== 1` guards in `ToolService`, `ToolVersionService` and
`RuntimeToolResolutionService` were left in place: removing them without fixing the binding
would convert a clean refusal into a broken execution path.

The same guard in `CredentialService` — the one this round owns — **is** removed, closing the
release risk recorded in `docs/BACKEND_INTEGRATION_STATUS_2026-09-06.md` for that service.

### What Round 2 inherits

- `organization_credentials` can hold a verified, versioned, defaulted provider key per
  organization, and the database enforces every rule the service relies on.
- `capabilitiesFor` answers "what may this credential authenticate" for provider keys.
- `providersWithCapability` answers the query direction, so selection can be resolved in SQL.
- `CredentialService.decryptSecret` is the single decryption boundary, key-version correct.

Round 2 adds selection policy and freezes the resolved credential reference — **the reference,
never the material** — at Call admission.
