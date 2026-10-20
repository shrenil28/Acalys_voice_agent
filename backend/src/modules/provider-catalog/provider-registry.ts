/**
 * Every third-party provider Acalys knows about, and what each one requires.
 *
 * This file is authoritative. `provider_catalog_entries` is its serving projection, and a
 * completeness test proves the two agree -- the same arrangement `encrypted-domain-registry.ts`
 * uses, and for the same reason: a fact restated in two places drifts, and the drift is only
 * discovered by the customer.
 *
 * Before this registry there were THREE disagreeing sources of provider truth:
 *
 *   provider_catalog_entries        27 rows, advertised to the dashboard
 *   runtime-pipeline-support.ts     3 providers the adapters can actually drive
 *   assistant.schemas.ts            the z.enum() a customer may actually select
 *
 * A customer could configure a provider from the catalogue and discover at Call admission that
 * this deployment cannot execute it; `acalys` was selectable as a voice provider while being
 * absent from the catalogue entirely. Each entry below declares all three facts together, and
 * tests hold the projections to them.
 *
 * A credential belongs to a provider ACCOUNT, not to a provider kind. Deepgram serves both
 * transcription and speech; OpenAI serves models, speech AND transcription; one key covers all
 * of them in each case. That is why entries are keyed by `providerKey` with a SET of kinds, and
 * why the catalogue table -- keyed `(kind, provider_key)` -- is a projection of this rather than
 * the other way round.
 *
 * ## Inventory source
 *
 * The provider inventory was taken from the reference platform's own documentation index
 * (`docs.vapi.ai/llms.txt`, retrieved 8 September 2026) so that no customer capability is
 * missed. It is a capability floor, not an architecture: the shape below is Acalys'.
 *
 * That comparison found Acalys short by 29 providers and two whole categories:
 *
 *   transcriber   had 5 of 12      missing openai, google, azure, elevenlabs, cartesia,
 *                                          soniox, talkscriber, xai
 *   model         had 6 of 18      missing gemini, mistral, deepseek, openrouter, perplexity,
 *                                          cerebras, deepinfra, xai, azure-openai,
 *                                          anthropic-bedrock, inflection-ai, minimax
 *   voice         had 9 of 18      missing hume, inworld, microsoft, minimax, neuphonic,
 *                                          sesame, smallest-ai, wellsaid, xai
 *   cloud         had 0 of 4       s3, gcp, cloudflare, supabase -- the kind did not exist
 *   observability had 0 of 1       langfuse -- the kind did not exist
 */
import {
  phoneNumberCapabilitiesFor,
  type PhoneNumberProviderCapabilities,
} from "../telephony/providers/telephony-provider-specs.js";

/**
 * The provider categories.
 *
 * `cloud` and `observability` are new: the catalogue's kind CHECK admitted only the first four,
 * so recording-storage and tracing providers had nowhere to live even though the dashboard's
 * Integrations page already renders sections for both.
 */
export const PROVIDER_KINDS = ["transcriber", "model", "voice", "phone", "cloud", "observability"] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

/**
 * One field a provider's credential collects.
 *
 * `secret: true` fields are encrypted and never read back out. Non-secret fields are stored as
 * plain provider configuration, because an account id or a region is not a secret and hiding it
 * would only stop an operator diagnosing which account a Call actually used.
 */
export type ProviderCredentialField = {
  readonly name: string;
  readonly label: string;
  readonly secret: boolean;
  readonly required: boolean;
  readonly maxLength: number;
};

/**
 * How a verification probe presents a credential to its provider.
 *
 * A function rather than a header template, because the shapes genuinely differ: a raw key with
 * no prefix (AssemblyAI), a non-standard scheme name (Deepgram's `Token`), a bespoke header
 * (ElevenLabs' `xi-api-key`, Google's `x-goog-api-key`), and a required API-version header
 * alongside the key (Anthropic, Cartesia). Encoding those as a template needs a template
 * language, and a template language is a worse thing to own than eleven small functions.
 */
export type ProviderVerificationProbe = {
  /**
   * The absolute HTTPS URL to probe.
   *
   * A CONSTANT, and structurally so. Nothing in a request may influence it: a
   * customer-supplied verification target would be an SSRF primitive that helpfully
   * authenticates with the customer's own key on the way out.
   */
  readonly url: string;
  readonly method: "GET";
  readonly headers: (secret: string, config: Readonly<Record<string, string>>) => Record<string, string>;
  /**
   * What a 403 from THIS probe actually proves.
   *
   * Required, with no default, so adding a provider forces the decision to be made and cited
   * rather than inherited. 401 is near-universally "this key is not valid"; 403 is not, and
   * treating it as such tells a customer their working key is broken.
   *
   * `authoritative`  the provider documents 403 as meaning the credential itself is invalid
   * `inconclusive`   403 can mean a VALID key lacking permission for this particular endpoint
   *
   * Every provider below is currently `inconclusive`, and two of them document the reason
   * explicitly. That is a finding, not a default: a key entitled to run inference but not to
   * list account resources is an ordinary, correct configuration, and this probe reads exactly
   * that as a failure.
   */
  readonly forbidden: "authoritative" | "inconclusive";
  /** Where the endpoint came from, so a later reader can re-verify it rather than trust it. */
  readonly documentedAt: string;
};

/**
 * Whether an organization may hold a credential for this provider, and why not when it may not.
 *
 * `reason` is required on the unsupported branch on purpose. An unsupported provider with no
 * recorded reason is indistinguishable from one somebody forgot, and the next reader has to
 * re-derive the decision -- or, more likely, guess at it.
 */
export type ProviderCredentialSupport =
  | {
      readonly supported: true;
      readonly fields: readonly ProviderCredentialField[];
      readonly probe: ProviderVerificationProbe;
    }
  | {
      /**
       * A credential this deployment stores but cannot verify with a static-header probe.
       *
       * Distinct from `supported: false`, which means the credential cannot be held at all.
       * Here it can: the value is real and is used. What is absent is the probe, and the
       * reason is required so this can never be a quiet omission -- a provider whose key is
       * accepted unverified is a provider whose misconfiguration surfaces later, and the
       * reader deserves to know which one they are looking at.
       */
      readonly supported: true;
      readonly fields: readonly ProviderCredentialField[];
      readonly probe?: undefined;
      readonly unverifiableReason: string;
    }
  | { readonly supported: false; readonly reason: string };

/**
 * The phone matrix is owned by the typed telephony registry and derived from it below, so the
 * catalogue and the services that enforce it cannot disagree. Re-exported for existing importers.
 */
export type { PhoneNumberRegistrationUnavailableReason } from "../telephony/providers/telephony-capabilities.js";
export type { PhoneNumberProviderCapabilities } from "../telephony/providers/telephony-provider-specs.js";

export type ProviderRegistryEntry = {
  readonly providerKey: string;
  readonly displayName: string;
  /** The catalogue rows this provider produces, with the order each kind lists it in. */
  readonly kinds: readonly { readonly kind: ProviderKind; readonly sortOrder: number }[];
  readonly credential: ProviderCredentialSupport;
  /**
   * The kinds THIS deployment's adapters can actually drive.
   *
   * Kept beside the advertisement so the two cannot disagree. A provider may be catalogued and
   * credential-bearing while remaining unexecutable: holding an ElevenLabs key is meaningful
   * before an ElevenLabs adapter exists, but admission must still refuse the Call rather than
   * start one it cannot finish.
   */
  readonly executableKinds: readonly ProviderKind[];
  /**
   * The kinds a customer may currently select in Assistant configuration.
   *
   * Mirrors the `z.enum()`s in `assistant.schemas.ts`, held to them by test. Deliberately
   * narrower than the catalogue: cataloguing a provider says it exists, and letting an
   * Assistant name one the schema rejects would fail at save time with a validation error
   * rather than an explanation.
   */
  readonly assistantSelectableKinds: readonly ProviderKind[];
  /**
   * Whether the catalogue lists this provider to the dashboard.
   *
   * Defaults to listed. `false` is for a superseded row that must remain in the table -- stored
   * Assistant configuration still names it, and 0031's trigger requires every credential's
   * provider to exist there -- but should no longer be offered as a choice.
   */
  readonly catalogEnabled?: boolean;
  /**
   * The phone-number operation matrix. Required exactly for providers catalogued as phone;
   * unit tests enforce both directions so a new carrier cannot appear without an explicit
   * availability decision, and a non-phone provider cannot accidentally gain telephony powers.
   */
  readonly phoneNumberCapabilities?: PhoneNumberProviderCapabilities;
  /**
   * The platform-owned provider account that backs this provider when the organization brings
   * none, or when it may not bring one at all.
   *
   * Not an environment variable name: env names are a deployment detail and this value is
   * frozen into durable Call history, where a later rename would silently reinterpret past
   * records. It is the logical Acalys account that pays for the traffic.
   *
   * `acalys` names `deepgram` deliberately. The managed Acalys voice is synthesized through
   * Deepgram TTS on ACALYS' OWN account, and an organization that brings its own Deepgram key
   * must never have it billed for the managed voice -- that voice is Acalys' product. Because
   * `acalys` declares no credential support, it can never resolve to an organization
   * credential, so the rule holds without a special case anywhere else.
   */
  readonly platformAccount?: "openai" | "deepgram";
  /** Free-form catalogue metadata the dashboard already renders. Non-authoritative. */
  readonly catalogCapabilities: Readonly<Record<string, unknown>>;
};

/** A single API key, which is the shape every verifiable provider below uses. */
function apiKeyField(label = "API Key"): readonly ProviderCredentialField[] {
  return [{ name: "apiKey", label, secret: true, required: true, maxLength: 8_192 }];
}

/** Recorded once rather than restated per provider, because the reason really is identical. */
const NO_PROBE_CONFIRMED =
  "Catalogued so the capability is not missed, but no authenticated, side-effect-free verification endpoint was confirmed from the provider's documentation in Round 1. Enabling it is a probe plus a field list, not a redesign.";

const CARRIER_CREDENTIALS_LIVE_ELSEWHERE =
  "Carrier credentials belong to telephony provider accounts (migrations 0103/0104), which store them encrypted, versioned and organization/account-bound. A second store for the same secret is a divergence waiting to happen, not a feature.";

const PLATFORM_MANAGED = "Platform-managed by Acalys. There is no customer provider account to hold a key for.";

/**
 * Verification endpoints retrieved from each provider's own documentation on 8 September 2026.
 *
 * Every one is authenticated, read-only and side-effect-free: verification must never create,
 * charge or mutate anything in a customer's provider account. A probe that started a
 * transcription to prove a key works would be billing the customer to check their own key.
 */
export const PROVIDER_REGISTRY: readonly ProviderRegistryEntry[] = [
  // ===========================================================================
  // Providers serving more than one kind. One account, one credential, several
  // capabilities -- which is the whole reason this registry is keyed by provider.
  // ===========================================================================
  {
    providerKey: "openai",
    displayName: "OpenAI",
    kinds: [
      { kind: "model", sortOrder: 10 },
      { kind: "voice", sortOrder: 70 },
      { kind: "transcriber", sortOrder: 60 },
    ],
    credential: {
      supported: true,
      fields: apiKeyField(),
      probe: {
        url: "https://api.openai.com/v1/models",
        method: "GET",
        headers: (secret) => ({ authorization: `Bearer ${secret}` }),
        // OpenAI uses 403 for conditions unrelated to key validity, including unsupported
        // country/region. A key blocked by geography is not a key the customer should replace.
        forbidden: "inconclusive",
        documentedAt: "https://developers.openai.com/api/reference/overview",
      },
    },
    executableKinds: ["model", "voice"],
    assistantSelectableKinds: ["model", "voice"],
    platformAccount: "openai",
    catalogCapabilities: { supportsCustomCredentials: true },
  },
  {
    providerKey: "deepgram",
    displayName: "Deepgram",
    kinds: [{ kind: "transcriber", sortOrder: 10 }, { kind: "voice", sortOrder: 60 }],
    credential: {
      supported: true,
      fields: apiKeyField(),
      probe: {
        url: "https://api.deepgram.com/v1/projects",
        method: "GET",
        // `Token`, not `Bearer`. Deepgram's authentication page is explicit about it, and
        // sending Bearer produces a 401 that this policy would record as "the customer's key
        // is bad" -- rejecting a perfectly good key because of our own header.
        headers: (secret) => ({ authorization: `Token ${secret}` }),
        // Deepgram documents 401 as "Invalid credentials" and 403 as valid credentials with
        // inadequate access rights -- explicitly including "when a project isn't found",
        // which is this very endpoint. A project-scoped key would 403 here while working
        // perfectly for transcription.
        forbidden: "inconclusive",
        documentedAt: "https://developers.deepgram.com/reference/manage/projects/list",
      },
    },
    executableKinds: ["transcriber", "voice"],
    assistantSelectableKinds: ["transcriber", "voice"],
    platformAccount: "deepgram",
    catalogCapabilities: { supportsLanguages: true },
  },
  {
    providerKey: "elevenlabs",
    displayName: "ElevenLabs",
    kinds: [{ kind: "voice", sortOrder: 20 }, { kind: "transcriber", sortOrder: 90 }],
    credential: {
      supported: true,
      fields: apiKeyField(),
      probe: {
        url: "https://api.elevenlabs.io/v1/models",
        method: "GET",
        headers: (secret) => ({ "xi-api-key": secret }),
        forbidden: "inconclusive",
        documentedAt: "https://elevenlabs.io/docs/api-reference/authentication",
      },
    },
    /**
     * Executable as a voice since Round 5.
     *
     * Deliberately NOT executable as a transcriber: this deployment has a TTS adapter and no
     * STT one, and claiming both would let admission accept a Call it could not finish.
     */
    executableKinds: ["voice"],
    assistantSelectableKinds: ["voice"],
    catalogCapabilities: { supportsOwnedVoices: true },
  },
  {
    providerKey: "cartesia",
    displayName: "Cartesia",
    kinds: [{ kind: "voice", sortOrder: 50 }, { kind: "transcriber", sortOrder: 100 }],
    credential: {
      supported: true,
      fields: apiKeyField(),
      probe: {
        url: "https://api.cartesia.ai/voices",
        method: "GET",
        // Cartesia rejects a request carrying no `Cartesia-Version`, so the pinned date is
        // part of the probe rather than an optional extra.
        headers: (secret) => ({ authorization: `Bearer ${secret}`, "cartesia-version": "2026-08-14" }),
        forbidden: "inconclusive",
        documentedAt: "https://docs.cartesia.ai/api-reference/voices/list",
      },
    },
    executableKinds: [],
    assistantSelectableKinds: ["voice"],
    catalogCapabilities: {},
  },
  {
    providerKey: "azure",
    displayName: "Azure",
    kinds: [{ kind: "voice", sortOrder: 40 }, { kind: "transcriber", sortOrder: 80 }],
    credential: {
      supported: false,
      reason: `${NO_PROBE_CONFIRMED} Azure additionally needs a region alongside the key, so it is also the first provider whose credential is not a single field.`,
    },
    executableKinds: [],
    assistantSelectableKinds: ["voice"],
    catalogCapabilities: {},
  },
  {
    providerKey: "xai",
    displayName: "xAI",
    kinds: [
      { kind: "model", sortOrder: 140 },
      { kind: "voice", sortOrder: 180 },
      { kind: "transcriber", sortOrder: 130 },
    ],
    credential: {
      supported: false,
      // Specifically checked rather than assumed: the xAI API reference documents only the
      // /v1/responses family, with no models-list or key-introspection endpoint.
      reason: "xAI's API reference documents no models-list or key-introspection endpoint, so there is nothing read-only to verify a key against.",
    },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: {},
  },
  {
    providerKey: "minimax",
    displayName: "MiniMax",
    kinds: [{ kind: "model", sortOrder: 180 }, { kind: "voice", sortOrder: 130 }],
    credential: { supported: false, reason: NO_PROBE_CONFIRMED },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: {},
  },

  // ===========================================================================
  // Transcriber only
  // ===========================================================================
  {
    providerKey: "assembly-ai",
    displayName: "AssemblyAI",
    kinds: [{ kind: "transcriber", sortOrder: 20 }],
    credential: {
      supported: true,
      fields: apiKeyField(),
      probe: {
        url: "https://api.assemblyai.com/v2/transcript",
        method: "GET",
        // The raw key with no scheme prefix at all -- AssemblyAI declares
        // `type: apiKey, in: header, name: Authorization` rather than an HTTP auth scheme.
        headers: (secret) => ({ authorization: secret }),
        forbidden: "inconclusive",
        documentedAt: "https://www.assemblyai.com/docs/api-reference/transcripts/list",
      },
    },
    executableKinds: [],
    assistantSelectableKinds: ["transcriber"],
    catalogCapabilities: { supportsLanguages: true },
  },
  {
    providerKey: "whisper",
    displayName: "Whisper",
    kinds: [{ kind: "transcriber", sortOrder: 30 }],
    credential: {
      supported: false,
      // The reference platform lists this capability as the `openai` transcriber, not as a
      // separate Whisper vendor -- correctly, since it is a model served under an OpenAI key.
      // The key stays because stored Assistant configuration already contains it.
      reason: "Not a distinct provider account: Whisper is a model served under another provider's key (OpenAI's), so there is no Whisper account to verify. Retained because stored Assistant configuration already selects it.",
    },
    executableKinds: [],
    assistantSelectableKinds: ["transcriber"],
    // De-listed in M1B (migration 0089): its models are catalogued as the `openai` transcriber's.
    // Still selectable, because stored Assistant configuration names it until M2 converts it.
    catalogEnabled: false,
    catalogCapabilities: { supportsLanguages: true },
  },
  {
    providerKey: "gladia",
    displayName: "Gladia",
    kinds: [{ kind: "transcriber", sortOrder: 40 }],
    credential: { supported: false, reason: NO_PROBE_CONFIRMED },
    executableKinds: [],
    assistantSelectableKinds: ["transcriber"],
    catalogCapabilities: { supportsLanguages: true },
  },
  {
    providerKey: "speechmatics",
    displayName: "Speechmatics",
    kinds: [{ kind: "transcriber", sortOrder: 50 }],
    credential: { supported: false, reason: NO_PROBE_CONFIRMED },
    executableKinds: [],
    assistantSelectableKinds: ["transcriber"],
    catalogCapabilities: { supportsLanguages: true },
  },
  {
    /**
     * One Google account, two kinds.
     *
     * The reference platform's `google` model and `google` transcriber are both Gemini models
     * behind the same single-API-key credential, so a customer holds one key for both. Before
     * M1B the model half lived under a separate `gemini` key while this row covered only the
     * transcriber, which would have made a customer store the same key twice. Migration 0089 moved
     * every stored `gemini` credential here; `gemini` is superseded below.
     */
    providerKey: "google",
    displayName: "Google",
    kinds: [{ kind: "model", sortOrder: 70 }, { kind: "transcriber", sortOrder: 70 }],
    credential: {
      supported: true,
      fields: apiKeyField(),
      probe: {
        url: "https://generativelanguage.googleapis.com/v1beta/models",
        method: "GET",
        // Google documents both `?key=` and this header. The header is the only acceptable
        // choice: a secret in a query string is written to our outbound logs, Google's access
        // logs, and any proxy in between, none of which redact URLs.
        headers: (secret) => ({ "x-goog-api-key": secret }),
        // Google's troubleshooting guide lumps 403 together with 400 as "issues like invalid
        // API keys or bad syntax" without separating an invalid key from a permission
        // failure. Ambiguous documentation is not authority to call a key bad.
        forbidden: "inconclusive",
        documentedAt: "https://ai.google.dev/gemini-api/docs/api-key",
      },
    },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: { supportsCustomCredentials: true, supportsLanguages: true },
  },
  {
    providerKey: "soniox",
    displayName: "Soniox",
    kinds: [{ kind: "transcriber", sortOrder: 110 }],
    credential: { supported: false, reason: NO_PROBE_CONFIRMED },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: {},
  },
  {
    providerKey: "talkscriber",
    displayName: "Talkscriber",
    kinds: [{ kind: "transcriber", sortOrder: 120 }],
    credential: { supported: false, reason: NO_PROBE_CONFIRMED },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: {},
  },

  // ===========================================================================
  // Model only
  // ===========================================================================
  {
    providerKey: "anthropic",
    displayName: "Anthropic",
    kinds: [{ kind: "model", sortOrder: 20 }],
    credential: {
      supported: true,
      fields: apiKeyField(),
      probe: {
        url: "https://api.anthropic.com/v1/models",
        method: "GET",
        // `anthropic-version` is required, not optional. Omitting it returns 400, which this
        // policy records as "our probe is wrong" rather than as a bad key -- correct, but it
        // would leave every Anthropic credential permanently unverified.
        headers: (secret) => ({ "x-api-key": secret, "anthropic-version": "2023-06-01" }),
        // Anthropic documents 401 as authentication_error (key malformed, revoked or expired)
        // and 403 as permission_error -- "Your API key does not have permission to use the
        // specified resource". That is a workspace scoping statement about /v1/models, not a
        // verdict on the key.
        forbidden: "inconclusive",
        documentedAt: "https://platform.claude.com/docs/en/api/models-list",
      },
    },
    executableKinds: [],
    assistantSelectableKinds: ["model"],
    catalogCapabilities: { supportsCustomCredentials: true },
  },
  {
    providerKey: "groq",
    displayName: "Groq",
    kinds: [{ kind: "model", sortOrder: 30 }],
    credential: {
      supported: true,
      fields: apiKeyField(),
      probe: {
        url: "https://api.groq.com/openai/v1/models",
        method: "GET",
        headers: (secret) => ({ authorization: `Bearer ${secret}` }),
        forbidden: "inconclusive",
        documentedAt: "https://console.groq.com/docs/api-reference",
      },
    },
    executableKinds: [],
    assistantSelectableKinds: ["model"],
    catalogCapabilities: { supportsCustomCredentials: true },
  },
  {
    providerKey: "together",
    displayName: "Together AI",
    kinds: [{ kind: "model", sortOrder: 40 }],
    // The reference platform spells this `togetherai`. Acalys' stored Assistant configuration
    // already uses `together`, and migrations are forward-only, so the existing key stands.
    credential: { supported: false, reason: NO_PROBE_CONFIRMED },
    executableKinds: [],
    assistantSelectableKinds: ["model"],
    catalogCapabilities: { supportsCustomCredentials: true },
  },
  {
    providerKey: "anyscale",
    displayName: "Anyscale",
    kinds: [{ kind: "model", sortOrder: 50 }],
    credential: { supported: false, reason: NO_PROBE_CONFIRMED },
    executableKinds: [],
    assistantSelectableKinds: ["model"],
    catalogCapabilities: { supportsCustomCredentials: true },
  },
  {
    providerKey: "custom-llm",
    displayName: "Custom LLM",
    kinds: [{ kind: "model", sortOrder: 60 }],
    credential: {
      supported: false,
      reason: "Authenticates to the CUSTOMER's own endpoint, which is the server_auth credential family's purpose. A second path to the same thing is how two credentials end up meaning one.",
    },
    executableKinds: [],
    assistantSelectableKinds: ["model"],
    catalogCapabilities: { supportsCustomEndpoint: true },
  },
  {
    providerKey: "gemini",
    displayName: "Google Gemini",
    kinds: [{ kind: "model", sortOrder: 70 }],
    credential: {
      supported: false,
      reason: "Superseded by `google`, which holds the same Gemini API key and serves both the model and the transcriber. Migration 0089 moved every stored `gemini` credential to `google`, so a second place to store one key would only let the two drift.",
    },
    executableKinds: [],
    assistantSelectableKinds: [],
    // De-listed rather than deleted, like `vapi`: historical usage rows name this key, and a
    // catalogue row keeps it resolvable for anyone reading that history.
    catalogEnabled: false,
    catalogCapabilities: { supportsCustomCredentials: true },
  },
  {
    providerKey: "mistral",
    displayName: "Mistral",
    kinds: [{ kind: "model", sortOrder: 80 }],
    credential: {
      supported: true,
      fields: apiKeyField(),
      probe: {
        url: "https://api.mistral.ai/v1/models",
        method: "GET",
        headers: (secret) => ({ authorization: `Bearer ${secret}` }),
        forbidden: "inconclusive",
        documentedAt: "https://docs.mistral.ai/api/",
      },
    },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: { supportsCustomCredentials: true },
  },
  {
    providerKey: "deepseek",
    displayName: "DeepSeek",
    kinds: [{ kind: "model", sortOrder: 90 }],
    credential: { supported: false, reason: NO_PROBE_CONFIRMED },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: { supportsCustomCredentials: true },
  },
  {
    providerKey: "openrouter",
    displayName: "OpenRouter",
    kinds: [{ kind: "model", sortOrder: 100 }],
    credential: {
      supported: true,
      fields: apiKeyField(),
      probe: {
        // OpenRouter's models list is PUBLIC, so probing it would succeed for any string and
        // report every key as valid. The key-introspection endpoint is the authenticated one.
        url: "https://openrouter.ai/api/v1/key",
        method: "GET",
        headers: (secret) => ({ authorization: `Bearer ${secret}` }),
        forbidden: "inconclusive",
        documentedAt: "https://openrouter.ai/docs/api-reference/limits",
      },
    },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: { supportsCustomCredentials: true },
  },
  {
    providerKey: "perplexity",
    displayName: "Perplexity",
    kinds: [{ kind: "model", sortOrder: 110 }],
    credential: { supported: false, reason: NO_PROBE_CONFIRMED },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: { supportsCustomCredentials: true },
  },
  {
    providerKey: "cerebras",
    displayName: "Cerebras",
    kinds: [{ kind: "model", sortOrder: 120 }],
    credential: { supported: false, reason: NO_PROBE_CONFIRMED },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: { supportsCustomCredentials: true },
  },
  {
    providerKey: "deepinfra",
    displayName: "DeepInfra",
    kinds: [{ kind: "model", sortOrder: 130 }],
    credential: { supported: false, reason: NO_PROBE_CONFIRMED },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: { supportsCustomCredentials: true },
  },
  {
    providerKey: "azure-openai",
    displayName: "Azure OpenAI",
    kinds: [{ kind: "model", sortOrder: 150 }],
    credential: {
      supported: false,
      reason: `${NO_PROBE_CONFIRMED} Azure OpenAI is additionally per-deployment: the endpoint host is the customer's own resource, so its probe URL cannot be a registry constant and needs the customer-endpoint treatment instead.`,
    },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: { supportsCustomEndpoint: true },
  },
  {
    providerKey: "anthropic-bedrock",
    displayName: "Anthropic on Bedrock",
    kinds: [{ kind: "model", sortOrder: 160 }],
    credential: {
      supported: false,
      reason: `${NO_PROBE_CONFIRMED} Bedrock authenticates with AWS SigV4 over an access key pair and a region rather than a bearer API key, so it needs a different credential kind, not another field.`,
    },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: {},
  },
  {
    providerKey: "inflection-ai",
    displayName: "Inflection AI",
    kinds: [{ kind: "model", sortOrder: 170 }],
    credential: { supported: false, reason: NO_PROBE_CONFIRMED },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: {},
  },

  // ===========================================================================
  // Voice only
  // ===========================================================================
  {
    providerKey: "vapi",
    displayName: "Acalys",
    kinds: [{ kind: "voice", sortOrder: 10 }],
    credential: { supported: false, reason: PLATFORM_MANAGED },
    /**
     * The superseded key for the managed voice. `acalys` is what the Assistant schema, the
     * runtime and `ProviderVoiceAdapter` actually use; this row predates that rename and was
     * left behind, which is why the catalogue was advertising a provider no adapter drove.
     *
     * NOT executable, which preserves exactly the previous behaviour -- the old private
     * `EXECUTABLE_VOICE_PROVIDERS` set contained `acalys`, `deepgram` and `openai`, never
     * `vapi`, so an Assistant configured with `vapi` has always been refused at admission.
     * Still selectable, because the Assistant enum still accepts it and stored configuration
     * still contains it; migrations are forward-only and rewriting customer configuration to
     * match a tidier vocabulary is not a trade worth making.
     */
    executableKinds: [],
    assistantSelectableKinds: ["voice"],
    // De-listed rather than deleted: keeping it listed beside `acalys` would show a customer
    // two identically named Acalys voice cards, one of which no Call can use.
    catalogEnabled: false,
    catalogCapabilities: { managed: true },
  },
  {
    providerKey: "playht",
    displayName: "PlayHT",
    kinds: [{ kind: "voice", sortOrder: 30 }],
    credential: {
      supported: false,
      reason: `${NO_PROBE_CONFIRMED} PlayHT also pairs a secret key with a user id, so it is a two-field credential rather than a single key.`,
    },
    executableKinds: [],
    assistantSelectableKinds: ["voice"],
    catalogCapabilities: { supportsOwnedVoices: true },
  },
  {
    providerKey: "rime",
    displayName: "Rime",
    kinds: [{ kind: "voice", sortOrder: 80 }],
    credential: { supported: false, reason: NO_PROBE_CONFIRMED },
    executableKinds: [],
    assistantSelectableKinds: ["voice"],
    catalogCapabilities: {},
  },
  {
    providerKey: "lmnt",
    displayName: "LMNT",
    kinds: [{ kind: "voice", sortOrder: 90 }],
    credential: { supported: false, reason: NO_PROBE_CONFIRMED },
    executableKinds: [],
    assistantSelectableKinds: ["voice"],
    catalogCapabilities: {},
  },
  {
    providerKey: "hume",
    displayName: "Hume",
    kinds: [{ kind: "voice", sortOrder: 100 }],
    credential: { supported: false, reason: NO_PROBE_CONFIRMED },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: {},
  },
  {
    providerKey: "inworld",
    displayName: "Inworld",
    kinds: [{ kind: "voice", sortOrder: 110 }],
    credential: { supported: false, reason: NO_PROBE_CONFIRMED },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: {},
  },
  {
    providerKey: "microsoft",
    displayName: "Microsoft",
    kinds: [{ kind: "voice", sortOrder: 120 }],
    credential: { supported: false, reason: NO_PROBE_CONFIRMED },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: {},
  },
  {
    providerKey: "neuphonic",
    displayName: "Neuphonic",
    kinds: [{ kind: "voice", sortOrder: 140 }],
    credential: { supported: false, reason: NO_PROBE_CONFIRMED },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: {},
  },
  {
    providerKey: "sesame",
    displayName: "Sesame",
    kinds: [{ kind: "voice", sortOrder: 150 }],
    credential: { supported: false, reason: NO_PROBE_CONFIRMED },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: {},
  },
  {
    providerKey: "smallest-ai",
    displayName: "Smallest AI",
    kinds: [{ kind: "voice", sortOrder: 160 }],
    credential: { supported: false, reason: NO_PROBE_CONFIRMED },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: {},
  },
  {
    providerKey: "wellsaid",
    displayName: "WellSaid",
    kinds: [{ kind: "voice", sortOrder: 170 }],
    credential: { supported: false, reason: NO_PROBE_CONFIRMED },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: {},
  },
  {
    providerKey: "tavus",
    displayName: "Tavus",
    kinds: [{ kind: "voice", sortOrder: 190 }],
    credential: { supported: false, reason: NO_PROBE_CONFIRMED },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: {},
  },
  {
    /**
     * A customer's own transcription or speech server.
     *
     * One provider across kinds, rather than a `custom-transcriber` and a `custom-voice`: the kind
     * is already the enclosing configuration object, and three spellings for one idea is exactly
     * what the configuration design rules exist to avoid. The custom MODEL is still `custom-llm`,
     * because stored Assistant configuration names it; M2 converts it and moves the kind here.
     */
    providerKey: "custom",
    displayName: "Custom",
    kinds: [{ kind: "transcriber", sortOrder: 140 }, { kind: "voice", sortOrder: 200 }],
    credential: {
      supported: false,
      reason: "Authenticates to the CUSTOMER's own server, which is the server_auth credential family's purpose. A provider-key path to the same server would be two credentials meaning one thing.",
    },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: { supportsCustomEndpoint: true },
  },

  // ===========================================================================
  // Cloud storage -- recording destinations. A new kind: the catalogue's CHECK
  // admitted only four, so these had nowhere to live despite the dashboard
  // already rendering a Cloud Providers section.
  // ===========================================================================
  {
    providerKey: "livekit",
    displayName: "LiveKit",
    kinds: [{ kind: "cloud", sortOrder: 5 }],
    credential: {
      supported: true,
      /**
       * Three fields, not one. `url` and `apiKey` identify the project and are not secret;
       * only `apiSecret` is, and it is the one the encrypted column holds.
       */
      fields: [
        { name: "url", label: "Server URL", secret: false, required: true, maxLength: 512 },
        { name: "apiKey", label: "API Key", secret: false, required: true, maxLength: 512 },
        { name: "apiSecret", label: "API Secret", secret: true, required: true, maxLength: 8_192 },
        // Optional and not secret. Indian PSTN calls are carried only by a project that says it is in India.
        { name: "region", label: "Media region (in, us, eu, ap or other)", secret: false, required: false, maxLength: 16 },
      ],
      unverifiableReason:
        "LiveKit authenticates with a JWT signed from the key AND secret together, while a probe "
        + "receives only the secret, so it cannot mint one. The failure that actually breaks a "
        + "Call is caught instead at save time: a project this deployment runs no worker for is "
        + "refused outright. Provider-side key validity is not yet checked.",
    },
    /**
     * Not `executableKinds`. A LiveKit project is where a Call's media lives, not a
     * transcriber, model or voice the pipeline drives, so it is never named in an Assistant
     * snapshot and `assertExecutablePipeline` has nothing to judge. Its selection happens at
     * provisioning instead -- see `LiveKitProjectResolver`.
     */
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: { realtimeMedia: true, bringYourOwnProject: true },
  },
  {
    providerKey: "aws-s3",
    displayName: "AWS S3",
    kinds: [{ kind: "cloud", sortOrder: 10 }],
    credential: {
      supported: false,
      reason: `${NO_PROBE_CONFIRMED} S3 authenticates with SigV4 over an access key pair, a region and a bucket, so it needs a different credential kind rather than another field. Acalys also has no recording-destination domain yet for one to attach to.`,
    },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: { storage: true },
  },
  {
    providerKey: "gcp-storage",
    displayName: "Google Cloud Storage",
    kinds: [{ kind: "cloud", sortOrder: 20 }],
    credential: {
      supported: false,
      reason: `${NO_PROBE_CONFIRMED} GCS authenticates with a service-account JSON key, which is a document rather than a key string. Acalys also has no recording-destination domain yet for one to attach to.`,
    },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: { storage: true },
  },
  {
    providerKey: "cloudflare-r2",
    displayName: "Cloudflare R2",
    kinds: [{ kind: "cloud", sortOrder: 30 }],
    credential: {
      supported: false,
      reason: `${NO_PROBE_CONFIRMED} R2 is S3-compatible and needs the same key-pair-plus-account credential kind. Acalys also has no recording-destination domain yet for one to attach to.`,
    },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: { storage: true },
  },
  {
    providerKey: "supabase",
    displayName: "Supabase",
    kinds: [{ kind: "cloud", sortOrder: 40 }],
    credential: {
      supported: false,
      reason: `${NO_PROBE_CONFIRMED} Acalys also has no recording-destination domain yet for one to attach to.`,
    },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: { storage: true },
  },

  // ===========================================================================
  // Observability -- trace destinations. Also a new kind.
  // ===========================================================================
  {
    providerKey: "langfuse",
    displayName: "Langfuse",
    kinds: [{ kind: "observability", sortOrder: 10 }],
    credential: {
      supported: false,
      reason: `${NO_PROBE_CONFIRMED} Langfuse pairs a public and a secret key against a customer-chosen host, so its probe URL cannot be a registry constant. Acalys also has no trace-export domain yet for one to attach to.`,
    },
    executableKinds: [],
    assistantSelectableKinds: [],
    catalogCapabilities: { tracing: true },
  },

  // ===========================================================================
  // Phone. Every carrier declares no credential support for one shared reason.
  // ===========================================================================
  {
    providerKey: "acalys",
    displayName: "Acalys",
    // One provider serving two kinds: the managed voice the runtime drives today, and managed
    // telephony. The voice half had no catalogue row at all -- `acalys` was selectable in the
    // Assistant schema and executable in the runtime while being absent from the catalogue,
    // which is the third of the three drifts this registry exists to close.
    kinds: [{ kind: "voice", sortOrder: 10 }, { kind: "phone", sortOrder: 10 }],
    credential: { supported: false, reason: PLATFORM_MANAGED },
    executableKinds: ["voice"],
    assistantSelectableKinds: ["voice"],
    // Synthesized through Deepgram TTS on Acalys' own account, never the customer's.
    platformAccount: "deepgram",
    phoneNumberCapabilities: phoneNumberCapabilitiesFor("acalys"),
    catalogCapabilities: { managed: true },
  },
  {
    providerKey: "acalys-sip",
    displayName: "Acalys SIP",
    kinds: [{ kind: "phone", sortOrder: 20 }],
    credential: { supported: false, reason: PLATFORM_MANAGED },
    executableKinds: [],
    assistantSelectableKinds: [],
    phoneNumberCapabilities: phoneNumberCapabilitiesFor("acalys-sip"),
    catalogCapabilities: { sip: true },
  },
  {
    providerKey: "twilio",
    displayName: "Twilio",
    kinds: [{ kind: "phone", sortOrder: 30 }],
    credential: { supported: false, reason: CARRIER_CREDENTIALS_LIVE_ELSEWHERE },
    executableKinds: [],
    assistantSelectableKinds: [],
    phoneNumberCapabilities: phoneNumberCapabilitiesFor("twilio"),
    catalogCapabilities: {},
  },
  {
    providerKey: "exotel",
    displayName: "Exotel",
    kinds: [{ kind: "phone", sortOrder: 33 }],
    credential: { supported: false, reason: CARRIER_CREDENTIALS_LIVE_ELSEWHERE },
    executableKinds: [],
    assistantSelectableKinds: [],
    phoneNumberCapabilities: phoneNumberCapabilitiesFor("exotel"),
    catalogCapabilities: {},
  },
  {
    providerKey: "vobiz",
    displayName: "Vobiz",
    kinds: [{ kind: "phone", sortOrder: 35 }],
    credential: { supported: false, reason: CARRIER_CREDENTIALS_LIVE_ELSEWHERE },
    executableKinds: [],
    assistantSelectableKinds: [],
    phoneNumberCapabilities: phoneNumberCapabilitiesFor("vobiz"),
    catalogCapabilities: {},
  },
  {
    providerKey: "plivo",
    displayName: "Plivo",
    kinds: [{ kind: "phone", sortOrder: 37 }],
    credential: { supported: false, reason: CARRIER_CREDENTIALS_LIVE_ELSEWHERE },
    executableKinds: [],
    assistantSelectableKinds: [],
    phoneNumberCapabilities: phoneNumberCapabilitiesFor("plivo"),
    catalogCapabilities: {},
  },
  {
    providerKey: "vonage",
    displayName: "Vonage",
    kinds: [{ kind: "phone", sortOrder: 40 }],
    credential: { supported: false, reason: CARRIER_CREDENTIALS_LIVE_ELSEWHERE },
    executableKinds: [],
    assistantSelectableKinds: [],
    phoneNumberCapabilities: phoneNumberCapabilitiesFor("vonage"),
    catalogCapabilities: {},
  },
  {
    providerKey: "telnyx",
    displayName: "Telnyx",
    kinds: [{ kind: "phone", sortOrder: 50 }],
    credential: { supported: false, reason: CARRIER_CREDENTIALS_LIVE_ELSEWHERE },
    executableKinds: [],
    assistantSelectableKinds: [],
    phoneNumberCapabilities: phoneNumberCapabilitiesFor("telnyx"),
    catalogCapabilities: {},
  },
  {
    providerKey: "cloudonix",
    displayName: "Cloudonix",
    kinds: [{ kind: "phone", sortOrder: 55 }],
    credential: { supported: false, reason: CARRIER_CREDENTIALS_LIVE_ELSEWHERE },
    executableKinds: [],
    assistantSelectableKinds: [],
    phoneNumberCapabilities: phoneNumberCapabilitiesFor("cloudonix"),
    catalogCapabilities: {},
  },
  {
    providerKey: "asterisk",
    displayName: "Asterisk (ARI)",
    kinds: [{ kind: "phone", sortOrder: 58 }],
    credential: { supported: false, reason: CARRIER_CREDENTIALS_LIVE_ELSEWHERE },
    executableKinds: [],
    assistantSelectableKinds: [],
    phoneNumberCapabilities: phoneNumberCapabilitiesFor("asterisk"),
    catalogCapabilities: { sip: true, managed: false },
  },
  {
    providerKey: "byo-sip",
    displayName: "Bring Your Own SIP",
    kinds: [{ kind: "phone", sortOrder: 60 }],
    credential: { supported: false, reason: CARRIER_CREDENTIALS_LIVE_ELSEWHERE },
    executableKinds: [],
    assistantSelectableKinds: [],
    phoneNumberCapabilities: phoneNumberCapabilitiesFor("byo-sip"),
    catalogCapabilities: { sip: true, managed: false },
  },
];

const BY_KEY: ReadonlyMap<string, ProviderRegistryEntry> = new Map(
  PROVIDER_REGISTRY.map((entry) => [entry.providerKey, entry]),
);

export function providerEntry(providerKey: string): ProviderRegistryEntry | undefined {
  return BY_KEY.get(providerKey);
}

export function phoneNumberProviderCapabilities(
  providerKey: string,
): PhoneNumberProviderCapabilities | undefined {
  return providerEntry(providerKey)?.phoneNumberCapabilities;
}

export function providerSupportsPhoneNumberRegistration(providerKey: string): boolean {
  return phoneNumberProviderCapabilities(providerKey)?.registration.available === true;
}

/** Whether an organization may hold a credential for this provider at all. */
export function providerAcceptsCredential(providerKey: string): boolean {
  return providerEntry(providerKey)?.credential.supported === true;
}

/**
 * The providers a credential may be created for.
 *
 * The query side of `providerAcceptsCredential`, so a picker and the create path answer from
 * one declaration rather than two lists that agree until one of them is edited.
 */
export function credentialBearingProviders(): readonly ProviderRegistryEntry[] {
  return PROVIDER_REGISTRY.filter((entry) => entry.credential.supported);
}

/** Whether this deployment's adapters can drive `providerKey` as `kind`. */
export function providerIsExecutable(providerKey: string, kind: ProviderKind): boolean {
  return providerEntry(providerKey)?.executableKinds.includes(kind) === true;
}

/**
 * The catalogue rows this registry implies, in the order the table declares them.
 *
 * Used by the serving projection and by the test proving the table has not drifted from this
 * file. Ids follow migration 0003's convention so the two are comparable row for row.
 */
export type ProjectedCatalogRow = {
  readonly id: string;
  readonly kind: ProviderKind;
  readonly providerKey: string;
  readonly displayName: string;
  readonly sortOrder: number;
  readonly enabled: boolean;
  readonly acceptsCredential: boolean;
  readonly capabilities: Readonly<Record<string, unknown>>;
};

export function projectedCatalogRows(): readonly ProjectedCatalogRow[] {
  return PROVIDER_REGISTRY.flatMap((entry) =>
    entry.kinds.map((kind) => ({
      id: `provider_${kind.kind}_${entry.providerKey.replace(/-/g, "_")}`,
      kind: kind.kind,
      providerKey: entry.providerKey,
      displayName: entry.displayName,
      sortOrder: kind.sortOrder,
      enabled: entry.catalogEnabled ?? true,
      acceptsCredential: entry.credential.supported,
      capabilities: entry.catalogCapabilities,
    })),
  );
}

/**
 * The provider keys a customer may select for a kind in Assistant configuration.
 *
 * Held equal to `assistant.schemas.ts`'s enums by test. That test is the point: it is what
 * stops the catalogue advertising a provider the Assistant schema would reject at save time.
 */
export function assistantSelectableProviders(kind: ProviderKind): readonly string[] {
  return PROVIDER_REGISTRY
    .filter((entry) => entry.assistantSelectableKinds.includes(kind))
    .map((entry) => entry.providerKey);
}

/**
 * Providers whose account a Call must have resolved before it can run.
 *
 * Executable AND credential-bearing: a provider this deployment cannot drive needs no account
 * because no Call using it will ever start, and a provider that accepts no customer credential
 * has no selection to make. This is the set the admission freeze records.
 */
export function selectableProviderAccounts(): readonly ProviderRegistryEntry[] {
  return PROVIDER_REGISTRY.filter(
    (entry) => entry.credential.supported && entry.executableKinds.length > 0,
  );
}
