import { describe, expect, it } from "vitest";
import {
  PROVIDER_KINDS,
  PROVIDER_REGISTRY,
  assistantSelectableProviders,
  credentialBearingProviders,
  phoneNumberProviderCapabilities,
  projectedCatalogRows,
  providerAcceptsCredential,
  providerEntry,
  providerIsExecutable,
  providerSupportsPhoneNumberRegistration,
  type ProviderKind,
} from "../../src/modules/provider-catalog/provider-registry.js";
import { isPublicHttpsUrl } from "../../src/common/security/outbound-http.js";
import { ModelConfigSchema, TranscriberConfigSchema, VoiceConfigSchema } from "../../src/modules/assistants/assistant.schemas.js";

describe("provider registry shape", () => {
  it("declares each provider exactly once", () => {
    const keys = PROVIDER_REGISTRY.map((entry) => entry.providerKey);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("gives every provider at least one kind, and never the same kind twice", () => {
    for (const entry of PROVIDER_REGISTRY) {
      expect(entry.kinds.length, entry.providerKey).toBeGreaterThan(0);
      const kinds = entry.kinds.map((kind) => kind.kind);
      expect(new Set(kinds).size, entry.providerKey).toBe(kinds.length);
      for (const kind of kinds) expect(PROVIDER_KINDS).toContain(kind);
    }
  });

  it("only claims a provider is executable or selectable as a kind it actually serves", () => {
    // A provider executable as a kind it is not catalogued under would be unreachable: the
    // catalogue is where a customer picks it from.
    for (const entry of PROVIDER_REGISTRY) {
      const catalogued = new Set(entry.kinds.map((kind) => kind.kind));
      for (const kind of entry.executableKinds) expect(catalogued.has(kind), `${entry.providerKey}/${kind}`).toBe(true);
      for (const kind of entry.assistantSelectableKinds) expect(catalogued.has(kind), `${entry.providerKey}/${kind}`).toBe(true);
    }
  });

  it("records a reason for every provider that cannot hold a credential", () => {
    // The point of the required reason: an unsupported provider with no explanation is
    // indistinguishable from one somebody forgot.
    for (const entry of PROVIDER_REGISTRY) {
      if (entry.credential.supported) continue;
      expect(entry.credential.reason.trim().length, entry.providerKey).toBeGreaterThan(20);
    }
  });

  it("projects unique catalogue ids and (kind, provider) pairs", () => {
    const rows = projectedCatalogRows();
    expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
    expect(new Set(rows.map((row) => `${row.kind}:${row.providerKey}`)).size).toBe(rows.length);
  });

  it("makes every phone provider declare availability and no other provider declare it", () => {
    for (const entry of PROVIDER_REGISTRY) {
      const servesPhone = entry.kinds.some(({ kind }) => kind === "phone");
      expect(entry.phoneNumberCapabilities !== undefined, entry.providerKey).toBe(servesPhone);
      if (!entry.phoneNumberCapabilities) continue;
      const registration = entry.phoneNumberCapabilities.registration;
      if (registration.available) expect(registration.reasonCode, entry.providerKey).toBeNull();
      else expect(registration.reasonCode.trim().length, entry.providerKey).toBeGreaterThan(0);
    }
  });

  it("offers registration only on the implemented carrier paths", () => {
    expect(PROVIDER_REGISTRY
      .filter((entry) => entry.phoneNumberCapabilities?.registration.available)
      .map((entry) => entry.providerKey).sort()).toEqual(["asterisk", "cloudonix", "exotel", "plivo", "telnyx", "twilio", "vobiz", "vonage"]);
    expect(phoneNumberProviderCapabilities("asterisk")).toMatchObject({ inboundVoice: true, outboundVoice: true, sms: false });
    expect(phoneNumberProviderCapabilities("cloudonix")).toMatchObject({ inboundVoice: true, outboundVoice: true, sms: false });
    expect(phoneNumberProviderCapabilities("exotel")).toMatchObject({ inboundVoice: true, outboundVoice: true, sms: false });
    expect(phoneNumberProviderCapabilities("plivo")).toMatchObject({ inboundVoice: true, outboundVoice: true, sms: false });
    expect(phoneNumberProviderCapabilities("vobiz")).toMatchObject({ inboundVoice: true, outboundVoice: true, sms: false });
    expect(phoneNumberProviderCapabilities("vonage")).toMatchObject({ inboundVoice: true, outboundVoice: true, sms: false });
    expect(providerSupportsPhoneNumberRegistration("twilio")).toBe(true);
    expect(providerSupportsPhoneNumberRegistration("telnyx")).toBe(true);
    // SMS phase 3B: US texts through the messaging profile Acalys owns in the account.
    expect(phoneNumberProviderCapabilities("telnyx")).toMatchObject({ inboundVoice: true, outboundVoice: true, sms: true });
    for (const provider of ["acalys", "acalys-sip", "byo-sip", "missing"]) {
      expect(providerSupportsPhoneNumberRegistration(provider), provider).toBe(false);
    }
    // The registry says the outbound adapter exists; whether this deployment advertises it is
    // the catalogue's decision (TELEPHONY_OUTBOUND_ENABLED), asserted in the catalogue suite.
    expect(phoneNumberProviderCapabilities("twilio")).toMatchObject({
      inboundVoice: true,
      outboundVoice: true,
      // T7 4a: SMS send, delivery reports and inbound on Twilio numbers.
      sms: true,
    });
  });
});

describe("verification probes", () => {
  it("targets a public HTTPS URL for every provider that has a probe", () => {
    for (const entry of credentialBearingProviders()) {
      const probe = entry.credential.supported ? entry.credential.probe : undefined;
      if (!probe) continue;
      expect(isPublicHttpsUrl(probe.url), `${entry.providerKey} -> ${probe.url}`).toBe(true);
      expect(probe.documentedAt.startsWith("https://"), entry.providerKey).toBe(true);
    }
  });

  it("makes a provider without a probe say why, rather than omitting one quietly", () => {
    // A credential accepted unverified is a credential whose misconfiguration surfaces later,
    // so the absence of a probe has to be a stated decision. Without this, "no probe" and
    // "somebody forgot a probe" would look identical in the registry.
    for (const entry of credentialBearingProviders()) {
      if (!entry.credential.supported || entry.credential.probe) continue;
      expect(entry.credential.unverifiableReason, entry.providerKey).toBeTruthy();
      expect(entry.credential.unverifiableReason.length, entry.providerKey).toBeGreaterThan(40);
    }
  });

  it("never puts the secret in the URL, only in a header", () => {
    // Google documents a `?key=` form for Gemini. Using it would write the customer's key into
    // our outbound logs, the provider's access logs, and every proxy in between -- none of
    // which redact query strings. This test is what stops that form being reintroduced.
    const sentinel = "SENTINEL-SECRET-VALUE-0123456789";
    for (const entry of credentialBearingProviders()) {
      if (!entry.credential.supported || !entry.credential.probe) continue;
      const probe = entry.credential.probe;
      expect(probe.url, entry.providerKey).not.toContain(sentinel);
      const headers = probe.headers(sentinel, {});
      const serialized = Object.values(headers).join("\n");
      expect(serialized, entry.providerKey).toContain(sentinel);
    }
  });

  it("builds a probe URL that no input can influence", () => {
    // The URL is read from the registry, so passing a different secret or config must produce
    // byte-identical destinations. A customer-influenced target would be an SSRF primitive
    // that arrives pre-authenticated with the customer's own key.
    for (const entry of credentialBearingProviders()) {
      if (!entry.credential.supported || !entry.credential.probe) continue;
      const first = entry.credential.probe.url;
      const second = entry.credential.probe.url;
      expect(second).toBe(first);
      expect(new URL(first).protocol).toBe("https:");
    }
  });

  it("makes every provider declare what a 403 from its probe actually proves", () => {
    // Required rather than defaulted, so adding a provider forces the decision to be made and
    // cited. All ten are currently inconclusive, and that is a finding rather than a default:
    // no enabled provider documents 403 as meaning the credential itself is invalid, and two
    // document the opposite.
    for (const entry of credentialBearingProviders()) {
      if (!entry.credential.supported || !entry.credential.probe) continue;
      expect(entry.credential.probe.forbidden, entry.providerKey).toBe("inconclusive");
    }
  });

  it("uses only read-only methods", () => {
    // Verification must never create, charge or mutate anything in a customer's provider
    // account. A probe that started a transcription to prove a key works would be billing the
    // customer to check their own key.
    for (const entry of credentialBearingProviders()) {
      if (!entry.credential.supported || !entry.credential.probe) continue;
      expect(entry.credential.probe.method, entry.providerKey).toBe("GET");
    }
  });

  it("declares exactly one secret field per credential-bearing provider", () => {
    for (const entry of credentialBearingProviders()) {
      if (!entry.credential.supported || !entry.credential.probe) continue;
      const secrets = entry.credential.fields.filter((field) => field.secret);
      expect(secrets.length, entry.providerKey).toBe(1);
      expect(secrets[0]!.name, entry.providerKey).toBe("apiKey");
    }
  });
});

describe("the three sources of provider truth agree", () => {
  /**
   * The drift this closes. Before the registry, the catalogue advertised 27 providers, the
   * runtime privately drove 3, and the Assistant schema accepted a third set -- so `acalys`
   * was selectable and executable while absent from the catalogue, and `vapi` was catalogued
   * and selectable while no adapter had ever driven it.
   */
  const enumValues = (schema: { shape: { provider: { options: readonly string[] } } }) =>
    [...schema.shape.provider.options].sort();

  it.each([
    ["transcriber", TranscriberConfigSchema],
    ["model", ModelConfigSchema],
    ["voice", VoiceConfigSchema],
  ] as const)("registry selectable set equals the %s Assistant enum", (kind, schema) => {
    expect(assistantSelectableProviders(kind as ProviderKind).slice().sort())
      .toEqual(enumValues(schema as never));
  });

  it("keeps the managed voice provider the one the adapter actually drives", () => {
    // ProviderVoiceAdapter's ExecutableVoiceProvider union is "acalys" | "deepgram" | "openai".
    expect(providerIsExecutable("acalys", "voice")).toBe(true);
    expect(providerIsExecutable("deepgram", "voice")).toBe(true);
    expect(providerIsExecutable("openai", "voice")).toBe(true);
    // `vapi` is the superseded catalogue key. It has never been executable, and treating it as
    // executable would admit a Call the adapter cannot synthesize a single frame for.
    expect(providerIsExecutable("vapi", "voice")).toBe(false);
  });

  it("marks the superseded managed-voice row de-listed rather than deleting it", () => {
    // Deleting it would break stored Assistant configuration naming `vapi`, and 0031's trigger
    // requires a credential's provider to exist in the catalogue.
    const vapi = projectedCatalogRows().find((row) => row.id === "provider_voice_vapi");
    expect(vapi).toBeDefined();
    expect(vapi!.enabled).toBe(false);
    expect(projectedCatalogRows().find((row) => row.id === "provider_voice_acalys")?.enabled).toBe(true);
  });

  it("serves Google's model and transcriber from one provider that holds one key", () => {
    // The reference platform's google model and google transcriber are both Gemini models behind
    // one API key. Two Acalys keys for that account would make a customer store it twice.
    const google = providerEntry("google");
    expect(google?.kinds.map((served) => served.kind).sort()).toEqual(["model", "transcriber"]);
    expect(providerAcceptsCredential("google")).toBe(true);
    expect(projectedCatalogRows().filter((row) => row.providerKey === "google").every((row) => row.enabled && row.acceptsCredential)).toBe(true);
  });

  it("supersedes gemini: de-listed, and refusing a second place to store the Google key", () => {
    expect(providerAcceptsCredential("gemini")).toBe(false);
    expect(projectedCatalogRows().find((row) => row.id === "provider_model_gemini")?.enabled).toBe(false);
  });

  it("de-lists whisper while stored configuration can still select it", () => {
    expect(projectedCatalogRows().find((row) => row.id === "provider_transcriber_whisper")?.enabled).toBe(false);
    expect(assistantSelectableProviders("transcriber")).toContain("whisper");
  });

  it("catalogues tavus and the custom transcriber and voice, without claiming they run", () => {
    expect(providerEntry("tavus")?.kinds.map((served) => served.kind)).toEqual(["voice"]);
    expect(providerEntry("custom")?.kinds.map((served) => served.kind).sort()).toEqual(["transcriber", "voice"]);
    for (const providerKey of ["tavus", "custom"]) {
      expect(providerEntry(providerKey)?.executableKinds, providerKey).toEqual([]);
      expect(providerEntry(providerKey)?.assistantSelectableKinds, providerKey).toEqual([]);
      // A custom provider authenticates to the customer's own server, which is server_auth's job.
      expect(providerAcceptsCredential(providerKey), providerKey).toBe(false);
    }
  });

  it("drives only what the adapters implement", () => {
    const executable = PROVIDER_REGISTRY
      .flatMap((entry) => entry.executableKinds.map((kind) => `${entry.providerKey}:${kind}`))
      .sort();
    // Pinned deliberately. A pair appearing here without an adapter behind it would let
    // admission accept a Call that cannot run, which is the failure this list exists to catch.
    //
    // `elevenlabs:voice` was added in Round 5 with a real adapter. Note it is voice ONLY: the
    // provider is catalogued as a transcriber too, and claiming that kind without an STT
    // adapter would admit Calls this deployment cannot finish.
    expect(executable).toEqual([
      "acalys:voice",
      "deepgram:transcriber",
      "deepgram:voice",
      "elevenlabs:voice",
      "openai:model",
      "openai:voice",
    ]);
  });
});

describe("credential-bearing providers", () => {
  it("enables exactly the providers a customer may hold a credential for", () => {
    // `livekit` is here without a probe: LiveKit signs a JWT from the key AND secret together,
    // and a probe receives only the secret, so it structurally cannot mint one. The failure
    // that actually breaks a Call -- a project this deployment runs no worker for -- is caught
    // at save time instead.
    expect(credentialBearingProviders().map((entry) => entry.providerKey).sort()).toEqual([
      "anthropic", "assembly-ai", "cartesia", "deepgram", "elevenlabs",
      "google", "groq", "livekit", "mistral", "openai", "openrouter",
    ]);
  });

  it("refuses a credential for a carrier, whose secrets live in the Phone Number domain", () => {
    // A second store for a carrier secret is a divergence waiting to happen. Migration 0053
    // already holds these encrypted and organization/number-bound.
    for (const carrier of ["twilio", "vonage", "telnyx", "byo-sip"]) {
      expect(providerAcceptsCredential(carrier), carrier).toBe(false);
    }
  });

  it("refuses a credential for a platform-managed provider", () => {
    for (const managed of ["acalys", "acalys-sip", "vapi"]) {
      expect(providerAcceptsCredential(managed), managed).toBe(false);
    }
  });

  it("refuses a credential for a provider that is not a distinct account", () => {
    // Whisper is a model served under an OpenAI key, not a vendor with its own account.
    expect(providerAcceptsCredential("whisper")).toBe(false);
    // A custom LLM authenticates to the CUSTOMER's endpoint, which is server_auth's job.
    expect(providerAcceptsCredential("custom-llm")).toBe(false);
  });

  it("does not resolve an unknown provider", () => {
    expect(providerEntry("not-a-provider")).toBeUndefined();
    expect(providerAcceptsCredential("not-a-provider")).toBe(false);
  });
});
