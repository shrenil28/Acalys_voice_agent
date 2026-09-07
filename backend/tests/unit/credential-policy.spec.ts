import { describe, expect, it } from "vitest";
import {
  CREDENTIAL_FAMILIES,
  CREDENTIAL_KINDS,
  CUSTOM_HTTP_PROVIDER,
  capabilitiesFor,
  familiesWithCapability,
  hasCapability,
  isCredentialFamily,
  isCredentialKind,
  isSupportedCombination,
  kindsForFamily,
  providersWithCapability,
} from "../../src/modules/credentials/credential-policy.js";

describe("credential policy", () => {
  it("exposes the three Server Configuration kinds plus the provider api_key", () => {
    // Listing a kind no product surface can create would add a validation branch that can
    // never be exercised. `api_key` earns its place because the provider create path uses it.
    expect([...CREDENTIAL_KINDS]).toEqual(["oauth2", "hmac", "bearer", "api_key"]);
  });

  it("keeps the two families' kinds disjoint", () => {
    // This is what makes a mis-read of `family` survivable: no credential can be both a
    // plausible provider key and a plausible customer-server credential. The database
    // enforces the same thing in organization_credentials_family_kind_chk.
    const serverAuth = new Set(kindsForFamily("server_auth"));
    const provider = new Set(kindsForFamily("provider"));
    for (const kind of provider) expect(serverAuth.has(kind), kind).toBe(false);
    expect([...provider]).toEqual(["api_key"]);
  });

  it("grants a server-auth credential both outbound HTTP capabilities, for every kind", () => {
    // The scheme differs between OAuth2, HMAC and Bearer; the reach does not.
    for (const kind of CREDENTIAL_KINDS) {
      const capabilities = capabilitiesFor({ family: "server_auth", providerKey: CUSTOM_HTTP_PROVIDER, kind });
      expect([...capabilities].sort(), kind).toEqual(["runtime_server_auth", "tool_auth"]);
    }
  });

  it("derives a provider credential's capabilities from the kinds that provider serves", () => {
    // One account, one key, several capabilities. A Deepgram key really does work for both
    // transcription and speech, and an OpenAI key for models, speech and transcription --
    // which is why the registry is keyed by provider rather than by (provider, kind).
    const provider = (providerKey: string) =>
      [...capabilitiesFor({ family: "provider", providerKey, kind: "api_key" })].sort();

    expect(provider("deepgram")).toEqual(["provider_transcriber", "provider_voice"]);
    expect(provider("openai")).toEqual(["provider_model", "provider_transcriber", "provider_voice"]);
    expect(provider("anthropic")).toEqual(["provider_model"]);
    expect(provider("elevenlabs")).toEqual(["provider_transcriber", "provider_voice"]);
  });

  it("grants nothing to a provider that does not accept a credential", () => {
    // The case that matters: a row inserted by direct SQL naming a catalogued-but-unsupported
    // provider is listed, and authorizes nothing.
    expect(capabilitiesFor({ family: "provider", providerKey: "twilio", kind: "api_key" })).toEqual([]);
    expect(capabilitiesFor({ family: "provider", providerKey: "whisper", kind: "api_key" })).toEqual([]);
    expect(capabilitiesFor({ family: "provider", providerKey: "not-a-provider", kind: "api_key" })).toEqual([]);
  });

  it("never derives a capability from a phone, cloud or observability provider", () => {
    // Carrier credentials live in the Phone Number domain; cloud and observability have no
    // consuming domain yet, and a capability nothing can use is an authorization nobody audits.
    for (const providerKey of ["twilio", "acalys-sip", "aws-s3", "langfuse"]) {
      expect(capabilitiesFor({ family: "provider", providerKey, kind: "api_key" }), providerKey).toEqual([]);
    }
  });

  it("constructs a provider credential only as an api_key", () => {
    for (const kind of CREDENTIAL_KINDS) {
      expect(isSupportedCombination("provider", kind), kind).toBe(kind === "api_key");
    }
  });

  it("accepts every server-auth combination the dialog can produce, and no other", () => {
    for (const kind of CREDENTIAL_KINDS) {
      expect(isSupportedCombination("server_auth", kind), kind).toBe(kind !== "api_key");
    }
  });

  it("does not let a provider credential satisfy runtime server auth", () => {
    // An ElevenLabs key cannot authenticate an arbitrary outbound request to a customer's
    // server, and must never be offered for one.
    expect(hasCapability({ family: "provider", providerKey: "elevenlabs", kind: "api_key" }, "runtime_server_auth")).toBe(false);
    expect(hasCapability({ family: "provider", providerKey: "openai", kind: "api_key" }, "tool_auth")).toBe(false);
    // And the converse: a customer-server credential is not an ElevenLabs key.
    expect(hasCapability({ family: "server_auth", providerKey: CUSTOM_HTTP_PROVIDER, kind: "bearer" }, "provider_voice")).toBe(false);
  });

  it("answers the query direction consistently with the derivation", () => {
    // The picker filters by family; the service checks by capability. If these two disagreed,
    // a credential could be offered and then rejected on save.
    for (const capability of ["runtime_server_auth", "tool_auth"] as const) {
      const families = familiesWithCapability(capability);
      expect(families).toContain("server_auth");
      expect(families).not.toContain("provider");
    }
  });

  it("narrows a provider capability to the providers that actually carry it", () => {
    // Family alone is not enough here: every provider credential is in the `provider` family,
    // including ones granting a different capability entirely. Asking for provider_voice and
    // being handed an Anthropic key would be exactly the confusion this model exists to stop.
    expect(familiesWithCapability("provider_voice")).toEqual(["provider"]);
    expect([...providersWithCapability("provider_voice")].sort())
      .toEqual(["cartesia", "deepgram", "elevenlabs", "openai"]);
    expect([...providersWithCapability("provider_model")].sort())
      .toEqual(["anthropic", "gemini", "groq", "mistral", "openai", "openrouter"]);
    // No provider credential may ever satisfy a customer-server capability.
    expect(providersWithCapability("runtime_server_auth")).toEqual([]);
    expect(providersWithCapability("tool_auth")).toEqual([]);
  });

  it("keeps every provider capability derivable in both directions", () => {
    for (const capability of ["provider_model", "provider_voice", "provider_transcriber"] as const) {
      for (const providerKey of providersWithCapability(capability)) {
        expect(hasCapability({ family: "provider", providerKey, kind: "api_key" }, capability), providerKey).toBe(true);
      }
    }
  });

  it("recognizes only registered families and kinds", () => {
    expect(isCredentialFamily("server_auth")).toBe(true);
    expect(isCredentialFamily("provider")).toBe(true);
    expect(isCredentialFamily("everything")).toBe(false);
    expect(isCredentialFamily("")).toBe(false);
    expect(isCredentialKind("oauth2")).toBe(true);
    expect(isCredentialKind("basic")).toBe(false);
    expect(isCredentialKind("__proto__")).toBe(false);
  });

  it("keeps runtime-server and tool authorization separately expressible", () => {
    // Both are satisfied by the same family today. They are distinct entries so one can be
    // granted without the other later without reshaping every caller.
    const capabilities = capabilitiesFor({ family: "server_auth", providerKey: CUSTOM_HTTP_PROVIDER, kind: "oauth2" });
    expect(capabilities).toContain("runtime_server_auth");
    expect(capabilities).toContain("tool_auth");
    expect(new Set(capabilities).size).toBe(capabilities.length);
  });
});
