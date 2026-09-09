# PHASE 3A.1 — CLOSED

**Canonical baseline: `ddfdb28a1cae614936909069fe9a5aab10d9c471`** (merge of PR #27 into `main`,
9 September 2026). Every round below is on that commit. Canonical GitHub Actions CI was green on
the exact head SHA `2ea95bc298e10c58d1c3c8948dbeb238767ec56b` before merge: `repository-hygiene`,
`frontend`, `backend`, `playwright-e2e`, `production-boot-gateway-smoke`, `containers`.

Counts at close: **997 integration · 1102 unit · 103 contract.**

The phase is closed. The two items below are follow-up GATES tracked against later work, not
reopened rounds -- neither is a defect in what shipped, and both are stated in the code and in
this ledger rather than implied.

| Gate | What is missing | Why it is a gate, not a bug |
| --- | --- | --- |
| **LiveKit provider-side validation** | Whether a stored LiveKit key/secret is actually valid AT LiveKit is unchecked. Only whether the deployment can serve the project is. | LiveKit signs a JWT from the key AND secret together while a verification probe receives only the secret, so the existing probe contract structurally cannot mint one. The registry records this in `unverifiableReason` and the verifier reports such a credential as INCONCLUSIVE, never verified -- so nothing claims a check that did not happen. Closing it needs a credential-aware probe, which is its own slice. |
| **Worker-fleet provisioning** | Serving an organization's LiveKit project still requires an operator to run a media worker registered with that project and list it in `LIVEKIT_ADDITIONAL_SERVED_PROJECT_URLS`. Nothing provisions that. | A worker connects outward to exactly one LiveKit server at startup, so this is a deployment-topology concern rather than a code path. The dangerous case is already unconfigurable: a project the deployment cannot serve is refused when the credential is saved, and again at provisioning. |

---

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
| **1** | Provider registry, provider-family credentials, capability derivation, verification on save | **ACCEPTED** — canonical CI green |
| 2 | Selection policy + resolution frozen at Call admission | **ACCEPTED** — canonical CI green |
| 3A | Worker-side decryption boundary | **ACCEPTED** — merged in PR #23 |
| 3B | Provider error normalization | **ACCEPTED** — merged in PR #23 |
| 3C | Voice failure falls back instead of ending the Call | **ACCEPTED** — merged in PR #23 |
| 3D | Tool-header / key-rotation incompatibility | **ACCEPTED** — merged in PR #23 |
| 4A | Usage recording and cost attribution | **ACCEPTED** — merged in PR #26 |
| 4B | Per-organization quotas and their enforcement | **ACCEPTED** — merged in PR #26 |
| 5 | Provider breadth: ElevenLabs voice | **ACCEPTED** — merged in PR #27 |
| 5b | LiveKit per-organization credentials | **ACCEPTED** — merged in PR #27 |
| 6 | Per-organization Knowledge Base embedding credentials | **ACCEPTED** — merged in PR #25 |

Rounds 3A-3D merged in [PR #23](https://github.com/shrenil28/Acalys_voice_agent/pull/23), and
Files/KB in [PR #24](https://github.com/shrenil28/Acalys_voice_agent/pull/24), which together
unblocked Round 6. "Green on a PR" is not "accepted": accepted means merged to `main`.

The ordering is forced, not preferential. Round 2 cannot resolve a credential that Round 1 has
no way to create; Round 4 cannot attribute cost to an account Round 2 has not yet selected.

### Why LiveKit is Round 5 and not Round 1

LiveKit is infrastructure Acalys operates, not a provider the customer chooses per Assistant. Its
credential is a `(url, key, secret)` triple that provisions rooms, and a per-organization
LiveKit project changes where the media plane lives. Round 1 models the shape so a later round
needs no second credential redesign, and creates none.

**Correction, 9 September 2026.** This paragraph previously said per-organization LiveKit was
"the reserved customer-hosted runtime differentiator the constitution says must not be built
early". `ENGINEERING_CONSTITUTION.md` was searched for that reservation and it is not there:
§10 selects LiveKit as the media layer and holds that PostgreSQL, not LiveKit, is authoritative
for Calls, but reserves nothing about per-organization projects. The deferral is a PROJECT
decision -- moving the media plane per organization is a large architectural commitment that
should be taken deliberately -- and is recorded as one here rather than attributed to a
document that does not say it.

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

---

# ROUND 2 — selection policy, and the account frozen at admission

## 2.1 The question this round answers

*Which provider account does this Call bill?*

Today there is only one possible answer, so nothing had to ask: the worker reads
`config.OPENAI_API_KEY` and `config.DEEPGRAM_API_KEY` at boot. Round 1 made a second answer
possible without making anything ask for it.

## 2.2 The reference is frozen; the material never is

The invariant Round 1 handed over, and the one this round is built to satisfy:

```text
frozen at admission:   credentialId, secretVersion, source
NEVER frozen:          ciphertext, IV, tag, key version, plaintext
```

Freezing material would put a provider key in durable Call history, where it would survive
rotation, deletion and the customer's own attempt to revoke it. The reference is enough: the
worker resolves the secret at execution time (Round 3), so a rotation performed during a Call
takes effect on the next provider connection — which is the entire point of rotating a
compromised key. `secretVersion` records which secret was current at admission, so attribution
can still say "admitted under v2" when execution used v3.

`call_runtime_resolutions` is already immutable (its trigger refuses every UPDATE) and already
enforces a closed key allowlist on `tool_versions`, precisely so executable configuration and
secrets cannot be stored there. The provider entries follow the same pattern, and the same
allowlist test.

## 2.3 Selection policy

For a provider P and organization O, at admission:

```text
1. O's DEFAULT credential for P        -> source = "organization"
2. else the platform account for P     -> source = "platform"
3. else                                -> REFUSE ADMISSION
```

There is deliberately **no per-Assistant credential reference**. Adding one would be new
versioned Assistant configuration, and inventing that surface is not what this round is for.
Step 1 is unambiguous because Round 1's partial unique index permits exactly one default per
`(organization, provider)` — the ambiguity was designed out rather than resolved here.

**Platform fallback is not a courtesy, it is the compatibility path.** Every existing
organization has no provider credential at all, so a policy without step 2 would refuse every
Call on the deployment the moment it shipped. The fallback is recorded explicitly in the freeze
rather than left implicit, so "which account did this Call bill" is answerable for a Call that
used Acalys' own.

### The managed voice is not the customer's Deepgram account

`ProviderVoiceAdapter` synthesizes the `acalys` managed voice through Deepgram TTS using the
platform key. An organization that brings its own Deepgram credential must **not** have it
used for the managed voice: that voice is Acalys' product, billed by Acalys, on Acalys'
account.

This falls out of Round 1's registry rather than needing a special case — `acalys` declares no
credential support, so it can never resolve to an organization credential. It is called out
here because it is the one place where "the customer brought a Deepgram key" and "this Call
uses Deepgram" are both true and must still resolve differently.

## 2.4 What is frozen, and why it is not the snapshot's three providers

The freeze records the organization's account selection for **every credential-bearing provider
this deployment can execute**, not the three providers the admitted snapshot happens to name.

The reason is Squads. A Call admits an entry Assistant, but a handoff can move it to a member
with a different voice or model provider, and those member snapshots are frozen by a different
service into a different table. Freezing only the entry Assistant's providers would leave a
handoff target with no frozen account to resolve against. Freezing the organization's whole
selection is complete across every reachable member, deterministic, and requires no snapshot
traversal at all.

Refusal is still driven by the admitted snapshot, because that is what decides whether a
missing account actually stops this Call.

## 2.5 Verification state at admission

```text
credential verification_status = 'verified'    -> admit
                                'unverified'   -> admit, with a durable warning
                                'failed'       -> REFUSE ADMISSION
```

`failed` means the provider positively rejected that key. Starting a Call on it puts the
failure in front of a customer mid-sentence. `unverified` is an absence of evidence — often a
provider outage during onboarding — and refusing it would make Round 1's whole
store-unverified-rather-than-block policy pointless.

The warning goes in the resolution's existing `warnings` array, whose codes AND exact messages
are pinned by the database allowlist, so migration 0058 extends that allowlist rather than
loosening it.

## 2.6 Not in Round 2

- **The worker still reads the platform key.** Round 2 decides and records the account; Round 3
  makes the worker resolve it. Splitting there keeps the admission change reviewable on its own
  and keeps a half-wired decryption path out of the runtime.
- **Per-Assistant credential selection** — new versioned Assistant surface, not this round.
- **Quotas and cost attribution** — Round 4, which consumes this freeze.

## Round 2 result

Executed locally on Node 24 / PostgreSQL 18.6 on 8 September 2026.

```text
backend lint / typecheck / build   clean
unit + contract                    1057/1057  (97 files)
integration                        849/849    (68 files; 1 new file, 23 assertions)
migration 0058 forward             applied onto a populated database already at 0057, in 272 ms,
                                   adding NO new trigger -- the validator is replaced in place
```

### Defects found inside this round

**1. I coupled the control plane to the media worker's secrets.**

The first version decided platform-account *availability* by reading `OPENAI_API_KEY` and
`DEEPGRAM_API_KEY` in the API process. That refused Call creation on every deployment that does
not put the worker's secrets in the API — including the test suite, which failed instantly.

`runtimeWorkerEnv()` already states the rule this broke, in its own words: deployment-only
runtime secrets are validated *"when the media worker starts, not when a control-plane-only API
process boots... this keeps the two deployables independent."* The platform account is now a
registry fact; whether its key is present stays the worker's fail-closed concern, and the worker
already refuses to accept a single job without it.

**2. Fourteen "the database refuses this" tests were passing for the wrong reason.**

The helper created an ordinary Call and deleted its resolution before inserting its own.
`reject_call_dispatch_history_delete` refuses that outright, so every rejection was the DELETE
failing and *none of them reached the validator*. The suite looked like thorough adversarial
coverage and tested nothing.

It was caught by the one test written as a counterweight — "accepts the shape the application
actually writes" — which failed because the same DELETE blocked the permitted case too. Without
that positive control the whole group would have stayed green and hollow.

Rebuilt on SCHEDULED Calls, which are the one admission path that creates no resolution of its
own. Every rejection now also asserts WHICH rule fired, so a rejection-for-the-wrong-reason
fails loudly instead of reading as coverage.

**3. A cascading fixture failure, again.** A failing assertion left a rejected credential as the
organization's default, so every later test in the file failed for an unrelated reason. Cleanup
moved into `finally`. This is the second time in this phase; it is written down here because the
pattern — shared mutable fixture state plus a mid-test failure — will keep recurring otherwise.

**4. One misdiagnosis, corrected rather than shipped.** A test that inserted a resolution and
read it back found nothing, and I attributed it to `expect(sql\`...\`).resolves` not executing
postgres.js's lazy thenables. A probe disproved that — the pattern executes. The assertion now
uses `RETURNING` (which removes the read-after-write question entirely) and the comment states
what is actually true rather than the theory I had first.

### What Round 3 inherits

- Every admitted Call carries the account it bills, per provider, as a reference.
- `PROVIDER_CREDENTIAL_UNVERIFIED` is durable on the resolution, so the runtime does not have to
  re-derive whether a credential was ever confirmed.
- A revoked credential stops the Call at admission — at creation as a 422, and in the dispatcher
  as a dead-letter carrying `PROVIDER_CREDENTIAL_REJECTED` rather than an exception escaping the
  claim loop.

Round 3 makes the worker resolve `credentialId` to a secret inside the runtime process, decrypt
it there and nowhere else, and normalize provider errors. **The worker still reads the platform
key today** — Round 2 decided and recorded the account; it did not change what the worker does
with it.

---

# ROUND 3A — the worker decrypts, and nothing else does

Round 3 is split. The decryption boundary and provider error normalization share a round in the
original plan but not a design: one is about where a secret may exist, the other is about what a
Call reports when a provider refuses it. Taking them together would have meant shipping half of
each, so 3A closes the boundary and 3B is stated below with its own scope.

## 3A.1 Where a provider secret is allowed to exist

```text
control plane   decides WHICH account a Call bills          (Round 2)   never sees a key
worker          turns that reference into a secret          (Round 3A)  the only plaintext
adapter         is handed the secret and drives a provider              holds it, logs nothing
```

The control plane never needed the key to choose the account, which is why Round 2's resolver
was corrected to stop reading `OPENAI_API_KEY` in the API process. `RuntimeProviderSecretsService`
lives in the runtime module and is invoked from `runtime-worker.ts`, so plaintext exists only in
the media worker, only between resolution and an adapter constructor.

**Resolved eagerly, before the session starts.** A key that cannot be resolved must stop the
Call before a caller is connected, not part-way through a sentence when the voice adapter first
needs one — the same reasoning that puts `assertExecutablePipeline` at admission.

**Held as a lookup function, not a record.** `RuntimeProviderSecrets` exposes `forProvider()`
and nothing else, so `JSON.stringify` of a session, an admission or an adapter finds no key
material to sweep up, and there is no object to `console.log` or spread into a diagnostic. A
contract test asserts the worker never stringifies, spreads or logs it, and that the resolver
itself contains no logging call at all.

## 3A.2 The case that would have billed the wrong party

`acalys` and `deepgram` voices are both synthesized through Deepgram. An organization that
brings its own Deepgram key must have it used for a `deepgram` voice and **not** for the managed
`acalys` voice, which is Acalys' product on Acalys' account.

`ProviderVoiceAdapter` previously took `{ deepgramApiKey, openaiApiKey }`. That shape cannot
express this: one field would have to serve both providers, and whichever way it was set, one of
the two would bill the wrong party. It now takes a per-provider lookup and asks for its own
provider key by name — `acalys` asks for `acalys`, which the resolver routes to the platform
account because the registry says `acalys` accepts no customer credential.

## 3A.3 What a failure may say

Every refusal names the provider and nothing else. A decrypt failure's own message can quote
ciphertext, so no branch passes the cause through:

```text
RUNTIME_PROVIDER_SECRET_UNAVAILABLE          no account of any kind backs this provider
RUNTIME_PROVIDER_CREDENTIAL_GONE             deleted between admission and execution
RUNTIME_PROVIDER_CREDENTIAL_KEY_UNAVAILABLE  this worker does not hold the encryption key
RUNTIME_PROVIDER_CREDENTIAL_UNDECRYPTABLE    the ciphertext failed authentication
```

A deleted credential is **refused, not fallen back on**. Silently using the platform account
instead would mean a customer who revoked a key has Acalys quietly pay for the traffic.

## 3A.4 Rotation during a Call

The reference is frozen; the material is not. A Call already running keeps the secret it
resolved at start, and the next Call — or the next resolution — picks up the rotated one. That
is the behaviour a compromised key requires, and it is proven both ways in the integration
suite: a rotation is visible to a new resolution and invisible to an already-resolved bundle.

## 3A.5 Deliberately unchanged

`runtimeWorkerEnv()` still requires `OPENAI_API_KEY` and `DEEPGRAM_API_KEY` before the worker
accepts a job. That is correct while the platform account is the fallback for every organization
that brings no credential. A deployment where every tenant brings their own keys could drop
them, and that is a Round 5 question, not one to answer by relaxing a fail-closed check now.

---

# ROUND 3B — provider error normalization

## 3B.1 What it replaced

Every adapter failure became one flat `runtime_execution_failed`, and the only distinguishing
detail was sanitized provider text. `sanitizeDiagnosticMessage` makes the case against that
itself, in its own docstring: *"security-sensitive failure paths should prefer a stable code
over raw third-party text whenever possible."*

Two things were wrong with it:

- the text is third-party and only best-effort redacted, and it reaches a **customer-visible**
  `endedReason` through `runtime_failed:<failureCode>`;
- an operator had nothing stable to alert on. "A Call failed" could not be told apart from
  "this organization's OpenAI key was revoked" — different incidents, different owners,
  different fixes.

## 3B.2 The taxonomy is organized by WHO HAS THE PROBLEM

That is the question both an operator and a customer are actually asking:

| owner | codes |
|---|---|
| `customer` | `provider_credential_rejected`, `provider_permission_denied`, `provider_quota_exhausted` |
| `provider` | `provider_rate_limited`, `provider_unavailable`, `provider_timed_out` |
| `acalys` | `provider_rejected_request`, `provider_failed` |

**An unrecognized failure is owned by Acalys, never by the customer.** Getting that default
backwards is the most damaging possible error here: it would tell a customer their provider
account is broken every time this build met something it had not seen, and they would re-issue
a working key to fix a problem that was ours.

**A 429 is not a quota failure.** They read alike and have opposite owners — one is the provider
throttling us, the other is the customer's credit running out. Only 402, which is unambiguous,
claims the latter.

## 3B.3 Classification reads structure, never prose

Status is read from `status`, `statusCode` or `httpStatus` (SDKs disagree about the spelling),
and connection failures from Node's string `code`. Anything else is unclassified.

Deliberately **no message scanning**. Matching "unauthorized" in free text would classify a
provider that merely mentioned the word in an unrelated sentence, and a wrong owner sends the
wrong person to fix it. A test pins this: `new Error("401 Unauthorized: invalid api key")`
classifies as unclassified, not as a rejected credential.

## 3B.4 What the failure now records

The role is bound at handler REGISTRATION rather than inferred, because that is the only place
it is known without guessing which adapter threw. The provider is read from the ACTIVE member,
so a Squad handoff means the failure names the provider actually in use rather than the one the
Call was admitted with. The realtime transport names no provider at all — LiveKit is Acalys'
own infrastructure, not an account the customer holds, and naming one would invent a party.

The durable code is minted inside the bounds `runtime_sessions.failure_code` and the
provisioning path already enforce (`[A-Za-z0-9._:-]`, 128 characters), so it can never be
mangled on its way to a customer-visible `endedReason`.

## 3B.5 Deliberately not changed: mid-Call retry policy

The original Round 3 scope named "which classes are retryable mid-Call versus terminal". This
round classifies and records; it does not change what the runtime DOES about a failure. Every
provider failure still terminalizes the session exactly as before.

That is a behavioural change with real risk — retrying a TTS request inside a live turn changes
timing a caller hears — and it needs its own evidence about which failures are actually
transient in production. Classification is the prerequisite: there was previously no way even to
express "retry a rate limit but not a revoked key". Making the change without observed data
would be guessing with a caller on the line.

---

## Canonical CI acceptance — Rounds 1 and 2

**GitHub Actions run `34185369638` on `main` at `67b8c8c`: all six jobs green** —
`repository-hygiene`, `frontend`, `backend`, `playwright-e2e`,
`production-boot-gateway-smoke`, `containers`.

That run covers both rounds together. PR #22 was merged on the maintainer's explicit
instruction before Round 2 had ever been through canonical CI, which was flagged at the time as
the one consequence of pushing Round 2 onto the open PR branch; `backend` passing on `main` is
what closes it. Nothing needed fixing after the merge.

The two jobs that cannot be run locally — `production-boot-gateway-smoke` and the container
builds — passed here for the first time on this code.

## Round 3B result

```text
backend lint / typecheck / build   clean
unit + contract                    1098/1098  (99 files)
integration                         855/855   (69 files)
```

No migration: the taxonomy is a code-level closed set written into an existing free-text
column, minted inside the bounds that column's consumers already enforce.

### One defect, in the test rather than the code

A 418 was listed among the "unrecognized" cases expecting `provider_failed`. It correctly
classifies as `provider_rejected_request` — a 4xx nobody enumerated still means the provider
refused ACALYS' request. The code was right and the assertion was wrong. Replaced with a sweep
over every status from 400 to 599 asserting that **no** status outside 401, 402 and 403 can ever
be attributed to the customer, which is the property actually worth pinning.

### What remains open in this phase

- **Mid-Call retry policy** (3B.5): classification exists, reaction does not.
- **Round 4** — per-organization quotas, usage and cost attribution, which consumes Round 2's
  frozen accounts and Round 3B's owner classification.
- **Round 5** — LiveKit per-organization credentials, and provider breadth beyond the four
  executable pairs.

---

# ROUND 3C — provider retry and voice fallback

Closes the item 3B left open: classification existed, reaction did not.

## 3C.1 The capability floor

Retrieved from `docs.vapi.ai` on 8 September 2026:

| Capability | Reference platform | Acalys |
|---|---|---|
| Voice fallback | `voice.fallbackPlan.voices[]`, ordered, tried in order | implemented |
| Transcriber fallback | `transcriber.fallbackPlan.transcribers[]` + `autoFallback` | NOT implemented — see 3C.5 |
| Model fallback | not offered | not offered |
| No plan configured | the Call ends with an error | same, deliberately |

## 3C.2 Two things the reference platform's documentation does not decide

**Retry is decided by OWNERSHIP, not by "a failure happened".** Round 3B classified every
provider failure by who owns it, and that turns out to be exactly the question retry depends on:

```text
owner = provider   rate limit, outage, timeout   -> one 150ms retry; a moment later is a
                                                    different moment
owner = customer   revoked key, no quota          -> never retried; the same key cannot start
                                                    working, and the retry costs a caller
                                                    silence to learn nothing
owner = acalys     bad request, unrecognized      -> never retried; repeating it changes nothing
```

A different PROVIDER is still worth trying for a customer-owned failure — a revoked ElevenLabs
key says nothing about whether the Cartesia account works — so a credential failure falls
straight through to the next entry in the plan rather than ending the Call.

**The budget is the caller's silence, not an attempt count.** `RECOVERY_BUDGET_MS = 1200` is a
deadline: past it recovery stops even with untried alternatives left, because the person has
been listening to nothing for over a second and has probably started talking again. A retry
pause is not even started if it would overshoot the deadline. A test walks a fifty-entry plan
and proves the budget terminates it.

## 3C.3 The constraint nobody's documentation mentions

**Recovery is refused once audio has reached the caller.** Both a retry and a fallback restart
the utterance, and neither can resume mid-word. Half a sentence followed by silence is bad;
half a sentence followed by the whole sentence again is worse, and unmistakably a bug.

`hasEmittedAudio` is therefore checked FIRST, ahead of both the budget and retryability — a
restart is audible regardless of how much budget is left or how transient the failure was.

## 3C.4 A real gap found while wiring it

A fallback voice comes from customer configuration, and the Assistant schema accepts ten voice
providers while three have adapters. `assertExecutablePipeline` judged the PRIMARY voice only,
so an ElevenLabs fallback would have been discovered at the worst possible moment: exactly when
the primary had already failed, mid-Call, with a caller waiting.

Admission now refuses an unexecutable fallback plan and names the providers, which is the same
trade the primary check already made. `assertExecutableVoiceProvider` is the boundary that
makes that refusal load-bearing rather than conventional — the worker previously cast the
provider name without checking it.

## 3C.5 Transcriber fallback is NOT implemented, and why

This deployment drives exactly ONE transcriber provider (`deepgram`). A transcriber fallback
list could therefore only name the provider that just failed, which is a retry wearing a
fallback's clothes.

Shipping the configuration anyway would be inert surface — a setting a customer could fill in
that the runtime can never honour, which is the defect class this repository keeps finding in
the cloned dashboard. The registry already tracks when this unblocks: the moment a second
`transcriber` entry gains an `executableKinds` value, the plan becomes implementable and the
policy in `runtime-provider-recovery.ts` applies unchanged.

The retry half of the policy DOES apply to the transcriber today, because retrying a transient
Deepgram failure against Deepgram is meaningful.

## 3C.6 Result

```text
backend lint / typecheck / build   clean
unit + contract                    1115/1115  (100 files)
integration                         855/855   (69 files)
```

No migration: `fallbackPlan` is optional configuration inside the existing Assistant
`configuration` and version-snapshot JSON, so published versions that predate it parse
unchanged and no snapshot hash moves.

---

# ROUND 4A — what an organization used, and whose account paid for it

## A standing instruction was overridden, deliberately

`KNOWLEDGE_BASE_SOURCES_PLAN.md` §12 records "Usage metering -- excluded by standing
instruction". That exclusion was raised before this round started and the decision was to build
**full Round 4 including metering**. Recorded here so a later reader finds a decision rather
than what looks like drift, and so the plan document's exclusion is known to be superseded
rather than forgotten.

Round 4 is taken in slices, as Rounds 3A-3D were, because it bundles three separable things.
4A is the recording primitive the rest consumes.

## The gap

Rounds 1, 2, 3A and 6 decided WHICH account a unit of work authenticates against. Nothing
recorded the consequence, so a deployment could answer "whose key ran this" but neither "how
much has this organization used" nor "what is Acalys paying for on behalf of customers who
brought no key". Migration `0065` adds `provider_usage_events`.

## Two questions, one row

```text
usage  -- how much did this organization consume   (always recorded)
cost   -- whose provider account bore it           (recorded when there IS an account)
```

They diverge, which is why `account_kind` has three values rather than two. A deployment whose
embedding provider runs locally bills nobody, but the organization still consumed work a quota
must be able to stop. Recording usage only where money changed hands would make such a
deployment **unlimited** -- the opposite of what a quota is for -- so `none` records the
consumption and positively states that no account bore it.

## Decisions that are easy to get wrong

- **`credential_id` is not a foreign key.** A credential is deleted when a customer revokes it,
  and an accounting row that vanishes with it cannot be reconciled against a provider invoice.
- **`null` tokens is not zero.** The OpenAI response carries `usage.total_tokens`, which was
  being discarded; it is now parsed defensively. A provider that reports nothing records
  `requests` instead, because a fabricated zero would make real work look free to every quota
  and every reconciliation reading that total.
- **`numeric`, not floating point.** A month's sum must not depend on the order rows were added.
- **Immutable by trigger.** A correction is a new row. A record that can be rewritten is not
  evidence.
- **The account travels with the credential.** Attribution reads what the request actually
  used rather than resolving again; a rotation landing in between would otherwise attribute
  work to a credential that did not pay for it.

## Counting once

Every producer retries. An ingestion job that embedded successfully and then failed before
committing runs again and re-reports. Uniqueness is `(org_id, resource_kind, resource_id, unit)`
and is enforced by the DATABASE, not by a check-then-insert -- two workers racing the same job
would both pass a check. The duplicate is swallowed rather than raised, because the second
report is not an error; raising would fail a job that had genuinely succeeded, which would then
retry and fail again.

The `unit` in that key is load-bearing: one unit of work may be measured two ways (a Call
records seconds and requests), and a key without it would keep only the first.

## Mutation results

| Mutation | Result |
| --- | --- |
| dedupe key drops `unit` (index and service aligned) | 1 failure, the units test |
| uniqueness and conflict guard removed entirely | 1 failure, the double-count test |
| dedupe key drops `unit` in the index only | 7 failures -- detected, but a loud break rather than a precise one |

## The dedupe key was wrong, and building Calls found it

The key shipped first as `(org_id, resource_kind, resource_id, unit)`, which permits exactly one
`seconds` row per Call. A Call runs a model, a voice and a transcriber concurrently and each
charges for the same wall clock, so that key would have kept whichever provider reported first
and silently discarded the rest -- an under-billing with no symptom, surfacing only as Call
recording quietly losing rows.

It is now `(org_id, provider_key, resource_kind, resource_id, unit)`. All three of provider,
resource and unit are load-bearing: one unit of work may be measured two ways AND billed by
several providers.

## Calls

Recorded in the terminal transaction, so a usage row commits with the state change or not at
all. Outside it, a row could survive a rolled-back end and bill for a Call that never finished;
after it, a row would be lost whenever the worker died between the two.

Attribution reads the FROZEN resolution -- what the Call was admitted against and what the
worker authenticated with -- never current configuration. A Call that never became active bills
nothing, because before `activeAt` no provider was engaged.

`UsageModule` exists because three processes record usage (API, ingestion worker, media worker)
and no existing module sits in all three trees. Hanging it off the Knowledge Base module would
have made the media worker import embeddings and a vector index to write one accounting row.

## Not in 4A

- **Quota enforcement** -- 4B, now built.
- **A price.** Rows carry quantities, not currency. What a provider charges per unit is
  operator configuration that changes independently of the work, and freezing a rate into an
  accounting row would make a later correction unrepresentable.

---

# ROUND 5b — an organization may bring its own LiveKit project

## The real blocker, which was not the one recorded

The ledger deferred this citing a constitutional reservation that does not exist (corrected
above). Building it found the actual constraint, which is stronger and technical:

**A media worker connects OUTWARD to exactly one LiveKit server when it starts**
(`ServerOptions.wsURL`), so it can only answer rooms in that server's project. A room created
in a project no Acalys worker is registered with is a room nothing ever joins -- the Call rings
forever and no exception is raised anywhere.

Silence is the worst available failure, and everything in this round exists to make it
impossible to configure.

## What was built

| | |
| --- | --- |
| registry | `livekit` as a `cloud` provider with a three-field credential |
| credential | `url` + `apiKey` as config, `apiSecret` encrypted -- Round 1's model already supported this |
| catalogue | migration `0067`; migration 0031's trigger requires a catalogued provider before a credential may name it |
| policy | the deployment declares served projects; an unserved one is refused when the credential is SAVED |

Refused at save time, not at admission. A customer finds out while configuring rather than when
their Calls stop.

## Decisions that are easy to get wrong

- **Projects compare by ORIGIN, not by string.** A trailing slash is the same server, and
  treating the two as different would silently un-serve a deployment that listed its own
  project the other way round.
- **An unreadable entry in operator configuration narrows the served set, never widens it.**
  Narrowing fails loudly at save time; widening produces the silent ringing failure.
- **The served list is never echoed to a customer.** It is operator configuration, and
  returning it would disclose which other deployments exist to anyone submitting a wrong URL.
- **An invalid address and an unserved project are different errors.** Same report would send
  someone to check their typing when the address was fine.

## A type change, and what it caught

`ProviderCredentialSupport` gained a third variant: supported, but not probe-verifiable, with a
REQUIRED reason. LiveKit signs a JWT from the key AND secret together while a probe receives
only the secret, so it structurally cannot mint one.

Making the reason mandatory means "no probe" can never read as "somebody forgot a probe". The
compiler then forced every consumer to handle the case, which is what surfaced the verifier
needing to report such a credential as INCONCLUSIVE rather than verified -- a green tick beside
a key nothing had tested.

This is also the first place Round 1's rule bends: a provider was to be enabled only with a
documented authenticated verification endpoint. Migration `0067` says so in its own words
rather than letting a later reader assume LiveKit was checked like the other ten.

## Mutation results

| Mutation | Result |
| --- | --- |
| compare raw URL strings instead of origins | 3 failures |
| echo the served project list back to the customer | 1 failure, the disclosure test |

## Routing the media plane

`LiveKitProjectResolver` answers with the organization's project or the deployment's, and the
room adapter is built for ONE project and cached by URL. The project is frozen on the session
(migration `0068`) and made immutable by trigger: a room cannot move, so every later reach for
it -- a reconnect, a browser re-fetching connection details, a dispatcher retry -- addresses the
server it was created on.

Serveability is re-checked at provisioning as well as at save. The two are separated by time:
an operator can remove a project from the served list after a credential naming it was stored,
and trusting the earlier check would then create rooms nothing answers.

### Two bugs this surfaced

- **Participant tokens were signed with the DEPLOYMENT's key** (`this.config.LIVEKIT_API_KEY`).
  For a room in a customer's project that token is rejected at connect: the browser fails to
  join a room that exists. The adapter now signs with the project's own pair.
- **Cleanup addressed the wrong project**, which would silently leave a customer's room and
  agent dispatch behind, holding their LiveKit capacity for a Call that had ended.

Both share the round's central shape: nothing throws where the mistake is, and the symptom
appears somewhere unrelated.

### A release-blocking defect found in review, and a wrong justification withdrawn

The first version keyed the adapter cache on the project URL alone. That is not an identity:
two organizations can legitimately hold DIFFERENT LiveKit key/secret pairs for the SAME server
-- a self-hosted deployment serving several tenants, or two keys issued on one project -- so
whichever populated the cache first supplied its signing pair, its `RoomServiceClient` and its
`AgentDispatchClient` to the other. One customer's rooms created and signed with another
customer's credential. CI could not have caught it: the test deployment served one project, so
the discriminating case could not be expressed.

The key is now `source · credentialId · secretVersion · url`. No secret material is in it.
`secretVersion` advances on every rotation and only on a rotation, enforced in both directions
by 0057's trigger, so a rotated credential yields a new adapter.

**The earlier justification for that cache was false.** It claimed the cache avoided "a decrypt
and a query per admission". Resolution runs BEFORE the cache lookup and always costs both; the
cache saves client construction only. The worker restart previously "stated rather than hidden"
was therefore a cost accepted for a benefit that did not exist. A rotation now takes effect on
the next admission.

### Freezing an address was not enough either

`forFrozenProject` resolved the organization's CURRENT default and compared its URL to the
frozen one. A session provisioned under P1 then became unreachable the moment the organization
changed its default to P2 -- even though its frozen truth was intact and the room was exactly
where the session said.

Migration `0069` freezes the ACCOUNT as well: the source, and for an organization source the
credential id. An identifier only; never plaintext, never ciphertext. Resolution now reads that
exact credential, org-scoped, so naming a foreign id resolves nothing.

Every failure is explicit -- revoked (`LIVEKIT_PROJECT_CREDENTIAL_GONE`), unserved, undecryptable,
or moved (`LIVEKIT_PROJECT_MOVED`). None falls back to the current default or to the platform
project, because both would sign with a key holding no authority over the room and the symptom
would be a participant that never arrives.

**The URL check is kept alongside the identity, not replaced by it.** The platform project's
address comes from `LIVEKIT_URL` in the environment, so an operator editing it moves that
project with no credential changing at all. Identity alone would then hand back the new server
for a session frozen on the old one.

### Mutation results

| Mutation | Result |
| --- | --- |
| cache by URL only (the original defect) | 2 failures |
| resolve the current default instead of the frozen credential | 5 failures |
| trigger never fires | 1 failure, the freeze test |

## Not in 5b

- **Provider-side key verification.** Whether the key and secret are actually valid at LiveKit
  is unchecked; only whether the project can be served is.
- **A worker fleet manager.** Serving an organization's project still means an operator runs a
  worker registered with it and lists it. Nothing here provisions that.

---

# ROUND 5 — a fifth provider this deployment can actually drive

Round 5 was specified as "LiveKit per-organization credentials, and provider breadth beyond the
four executable pairs". Those are independent, and only the second was built. The first is
deferred deliberately (see the correction above).

## The gap breadth actually closes

The registry catalogues 57 providers. Before this round exactly three had any executable kind:

```text
openai      model, voice
deepgram    transcriber, voice
acalys      voice  (managed, billed to Acalys' own Deepgram account)
```

ElevenLabs was already catalogued, credential-bearing with a verification probe, and
SELECTABLE by customers -- so an organization could store an ElevenLabs key, configure an
ElevenLabs voice, and have the Call refused at admission. That refusal was correct: there was
no adapter. Round 5 supplies one.

Voice ONLY. ElevenLabs is catalogued as a transcriber too, and claiming that kind without an
STT adapter would admit Calls this deployment could not finish. A mutation adding
`transcriber` fails the registry test.

## Why this provider, and not Anthropic

`@livekit/agents-plugin-elevenlabs` publishes `1.5.0`, matching the pinned `@livekit/agents`
core. `@livekit/agents-plugin-anthropic` does not publish `1.5.0` at all, so adding a model
provider would have forced a core upgrade -- a change with its own risk that should not ride
along inside a provider round.

## The invariant this round broke, on purpose

A unit test asserted that EVERY selectable provider account has a platform account to fall back
to. That held only while the executable set was OpenAI and Deepgram, both of which Acalys has
its own account for. Acalys has no ElevenLabs account, and inventing one would be a lie in the
registry.

The invariant is restated rather than relaxed:

| | |
| --- | --- |
| with a platform account | a Call proceeds even if the organization brought no key |
| without a platform account | the organization MUST bring one, or admission refuses |

**The second case needed no new code.** `assertProviderAccounts` already refuses at admission
with a 422 naming the provider, because Round 1 designed for a provider whose credential is
mandatory even though none existed yet. The alternative would have been a 500 from the media
worker part-way through a Call, when synthesis first reached for a key that was never there.

## An adapter difference worth knowing

This plugin's `synthesize` takes no abort signal, unlike the OpenAI and Deepgram ones. An abort
therefore stops CONSUMPTION at the next frame boundary rather than cancelling the request in
flight. Audibly identical -- nothing further is emitted -- but a barge-in still costs the
characters already sent. Recorded because it is a real difference in what an interruption costs.

## Mutation results

| Mutation | Result |
| --- | --- |
| adapter reads the `deepgram` key for an ElevenLabs voice | 1 failure, the attribution test |
| registry claims `transcriber` with no STT adapter | 1 failure, the adapter-truth test |

## Not in Round 5

- **LiveKit per-organization credentials** -- deferred as a project decision, above.
- **ElevenLabs as a transcriber** -- no STT adapter, so the kind is not claimed.
- **Anthropic and the other 50 catalogued providers** -- each is an adapter, not a registry
  edit, and each should carry its own version-compatibility check.

---

# ROUND 4B — a limit an organization cannot exceed

4A recorded what was used; nothing stopped it. Where the account bearing the cost is the
deployment's own -- every organization that has brought no key -- unbounded use lands on Acalys
with no ceiling and no signal until an invoice arrives. Migration `0066` adds
`organization_provider_quotas`.

## Two states that must not collapse into one

| | Meaning |
| --- | --- |
| no row | no limit |
| a row saying `0` | stopped entirely |

No row means no limit for the same reason the platform credential fallback exists: every
organization predating the table has none, and a default applied to all of them would be an
outage dressed as a feature. Zero is a real limit -- it is what suspending an organization
looks like -- which is why the two cannot be the same state. A mutation treating zero as
unlimited fails two tests.

## A different exhaustion from the provider's

`provider_quota_exhausted` in the runtime taxonomy means the customer's account with the
PROVIDER ran out, and the remedy is to top that account up. `ORGANIZATION_QUOTA_EXHAUSTED` is a
limit Acalys imposes, and the remedy is a different conversation. Reporting one as the other
sends a customer to fix something that is not broken.

The refusal carries `limit` and `consumed`. Withholding them would make the limit impossible to
plan against, and neither is secret: both are the organization's own numbers.

## Calendar windows, not rolling

A rolling window resists bursts better but cannot be explained without describing an algorithm,
and never resets at a moment anyone can point to. A calendar month is what an invoice uses and
what "your limit resets on the 1st" means. `windowStart` is exported and asserted directly,
because an off-by-one there silently widens or narrows every limit on the deployment.

## An ordering bug the tests found

The check was first placed after `query()`'s empty-file-set early return. An organization over
its limit would have received an empty result rather than a refusal -- indistinguishable from
"your documents are still processing", which sends someone to investigate ingestion for a
billing problem. It now runs before the file set is resolved, which is both honest and cheaper.

## What this deliberately does NOT promise

Exactness under concurrency. Two requests that both check while under the limit both proceed,
so a limit can be exceeded by the work already in flight. Closing that would mean holding a
lock across the work itself -- seconds for an embedding batch, minutes for a Call -- which
would serialise an organization's traffic to make an accounting total exact. The overshoot is
bounded by concurrency, and is stated in the service rather than left to be discovered in a
reconciliation.

## Mutation results

| Mutation | Result |
| --- | --- |
| zero limit treated as unlimited | 2 failures |
| only the first configured unit checked | 1 failure, the multi-unit test |
| window ignored, all time counted | 1 failure, the window test |

## Not in 4B

- **Call admission.** Ingestion and retrieval refuse; a Call is not yet stopped at admission.
  Admission has its own frozen-resolution transaction and belongs in its own slice.
- **An operator surface.** Quotas are set in the database; there is no endpoint to manage them.

---

# ROUND 6 — per-organization Knowledge Base embedding credentials (not started)

Found on 8 September 2026 while checking whether the Files/KB work in the
`slice/files-kb-production` worktree should be folded into this phase. It should not be merged
here — it is an independent slice, and both branches merge clean against `main` and each other
— but it contains the same defect this phase exists to close, in a new domain.

## The defect

`backend/src/modules/knowledge-bases/knowledge-base-core.module.ts`:

```ts
return new OpenAiEmbeddingProvider(..., { apiKey: config.OPENAI_API_KEY, ... });
```

**Every organization's Knowledge Base embeddings bill Acalys' own OpenAI account.** Both the
ingestion path (`FileIngestionService.embedChunks`) and the query path
(`KnowledgeBaseRetrievalService.query`) run through it.

This is not an oversight by whoever wrote it: when that code was written there was no
per-organization provider credential to use. Round 1 created one, Round 2 decided which account
a unit of work bills, and Round 3A built the decryption boundary — so the fix is now possible
and was not before.

## Why it is structurally harder than the runtime case was

The provider is a `@Global` singleton constructed once at boot from environment configuration.
It cannot take a per-organization credential while it holds a baked key, which is exactly the
shape `ProviderVoiceAdapter` had before Round 3A changed it from a key bag to a per-provider
lookup. The same transformation applies here: deployment configuration (model, dimensions,
batch size) stays on the singleton; the KEY becomes per call.

## What makes it tractable

- `KnowledgeBaseRetrievalService.query(orgId, input)` already receives `orgId`.
- `FileIngestionService` carries `orgId` throughout; only the private `embedChunks` helper
  drops it, so threading it through is local.
- `ProviderAccountResolverService` (Round 2) already answers "which account does this
  organization use for `openai`", including the platform fallback and the refusal rules.
- `RuntimeProviderSecretsService` (Round 3A) already decrypts a frozen account reference.
- A customer key lacking embeddings entitlement produces a 403, which Round 3B classifies as
  `provider_permission_denied` owned by the customer — the correct answer, already built.

## One property that must be preserved

Embeddings are stored with a `modelKey` and a query must use the same model as ingestion. The
MODEL is deployment configuration and does not change with the account, so switching an
organization from the platform account to its own does NOT invalidate its existing index — only
who pays changes. Any design that made the model per-organization would silently orphan every
vector already stored, and must not be adopted without an index migration.

## Sequencing

Blocked on Files/KB landing, and on PR #23, because the fix needs
`RuntimeProviderSecretsService` from Round 3A. Order: merge PR #23, merge Files/KB, then this
round on a branch off the merged `main`. Writing it before either would mean writing against
modules that are not on `main`.

**Both prerequisites merged on 8 September 2026** (PR #23, then PR #24), and this round was
built on the merged `main`. It required no migration: the credential it reads is the one Round 1
already stores.

## What it changed

The key left the singleton. `EmbeddingProvider.embed` takes an `EmbeddingCredential` per call,
and the provider is constructed from deployment configuration alone -- model, dimensions, batch
size, endpoint. `EmbeddingCredentialService` resolves the account per request, following Round
2's order exactly: organization default, then platform, then refusal, with a provider-rejected
credential refused rather than quietly paid for.

The credential is a function rather than a record, for the same reason `RuntimeProviderSecrets`
is: a diagnostic that walks an ingestion job must not be able to sweep a customer's key up with
it.

## A defect this round introduced, and the test that caught it

The first implementation resolved an OpenAI account unconditionally. A deployment configured
with the deterministic embedding provider -- which hashes locally, performs no request and
bills no one -- was then refused ingestion for want of a key it never needed. Nine files sat in
`processing`, and most of the rest of the suite failed behind them.

Billing now follows the provider actually in use: `billingProviderKey` is `null` for a provider
that talks to nothing, and its credential's `secret()` THROWS rather than returning `""`. An
empty string would travel into an Authorization header and surface much later as a provider
authentication failure with nothing pointing back here.

## Mutation results

| Mutation | Detected by |
| --- | --- |
| service always returns the platform account | 2 service tests |
| ingestion call site bypasses the resolver | the path test |
| query call site bypasses the resolver | the path test |

The first mutation did NOT fail the path test, because the container's service holds an empty
platform account under test, which makes that mutation inert for it. That is why the call sites
were mutated separately rather than the service alone being trusted to stand for them.

---

# ROUND 3D — key rotation and published Tool headers stop being mutually exclusive

Closes the pre-existing defect Round 1 found and recorded rather than fixed.

## 3D.1 It was worse than recorded

Round 1 described this as a RUNTIME problem: the frozen version snapshot records an
`encryptedValueHash` per header, computed over the ciphertext, IV, tag and key version, and
`runtime-tool-resolution.service.ts` compared it against the live envelope. Re-encryption
changes all four, so a published Tool version would reject its own headers.

Fixing that alone did nothing, because a real rotation never got that far:

```text
Caused by: PostgresError: tool version header rows are immutable
```

Migration `0005` made `tool_version_http_headers` refuse EVERY update. `ENCRYPTED_DOMAINS` has
listed the table as a rotation domain since the rotation tooling was written, so the preflight
counted rows needing the old key and the worker failed on the first one. **Key rotation against
a deployment holding published Tool headers never completed at all.**

That only surfaced because the fix was tested by running an actual rotation against a real
database rather than by reasoning about the hash. The Round 1 write-up, which was reasoned from
reading the code, described the shallower half.

## 3D.2 Removing a security check required proving nothing was lost

The envelope comparison was removed, so the burden was to show it defended nothing that
`toolVersionHeaderAad` does not. The AAD names the organization, the Tool, the VERSION and the
header row, and AES-GCM authenticates it. Every tamper the comparison claimed to catch is
attempted in `tests/unit/tool-version-header-binding.spec.ts`:

```text
moved to another organization        -> authentication fails
moved to another Tool                -> authentication fails
moved to another VERSION             -> authentication fails
moved to another header row          -> authentication fails
ciphertext altered in place          -> authentication fails
tag or IV lifted from another seal   -> authentication fails
```

What the comparison DID stop was someone holding the encryption key re-sealing a different
value under the same AAD. It stopped them badly: the hash lived in a snapshot protected by an
unkeyed SHA-256 the same actor could recompute, and anyone holding the key can read every
secret here directly. It bought nothing and cost rotation entirely.

The row-against-snapshot comparison is KEPT. Neither side of it moves during re-encryption, so
it still detects a row disagreeing with the version that published it.

## 3D.3 The immutability rule is narrowed, not lifted

Migration `0059` permits exactly one update shape, identified structurally:

```text
may move together:  value_ciphertext, value_iv, value_tag, key_version
must change:        key_version
must not change:    id, org_id, tool_id, version_id, name, position, created_at,
                    encrypted_value_hash
```

The must-change condition on `key_version` is load-bearing: without it, someone holding the key
could re-seal their own value under the SAME version and leave the frozen version none the
wiser, which is precisely the in-place secret swap the original rule existed to prevent.
`encrypted_value_hash` stays immutable because it is the one remaining thing binding a row to
the snapshot that published it.

## 3D.4 The four remaining key-version guards are gone

`ToolService`, `ToolVersionService` (x2) and `RuntimeToolResolutionService` each rejected
`keyVersion !== 1`. They were the third mechanism keeping rotation broken, and the keyring
already raises for a version the deployment does not hold. Removing the other two mechanisms
while leaving these would have left rotation broken for a different reason -- which is exactly
why Round 1 declined to remove them in isolation.

## 3D.5 Result

```text
backend lint / typecheck / build   clean
unit + contract                    1129/1129  (101 files)
integration                         857/857   (69 files)
migration 0059 forward              applied onto a 0058 database, 144 ms
```

Rotation is now proven end to end: a published Tool version header is re-encrypted onto a new
key, still decrypts to the same plaintext under the same AAD, and still agrees with its
snapshot -- and every non-rotation rewrite of that row is still refused.
