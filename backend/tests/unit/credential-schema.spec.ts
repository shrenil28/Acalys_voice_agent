import { describe, expect, it } from "vitest";
import { CreateCredentialSchema, isSafeOAuthTokenUrl } from "../../src/modules/credentials/credential.schemas.js";
import { ProviderCatalogQuerySchema } from "../../src/modules/provider-catalog/provider-catalog.schemas.js";

describe("custom credential request boundary", () => {
  it("accepts a normal HTTPS OAuth client-credentials endpoint", () => {
    expect(CreateCredentialSchema.parse({
      name: "CRM OAuth",
      tokenUrl: "https://identity.example.com/oauth/token?tenant=abc",
      clientId: "client-123",
      clientSecret: "super-secret",
      scope: "contacts.read contacts.write",
    })).toMatchObject({ name: "CRM OAuth", clientId: "client-123" });
  });

  it.each([
    "http://identity.example.com/token",
    "https://user:password@identity.example.com/token",
    "https://identity.example.com/token#secret-fragment",
    "https://127.0.0.1/token",
    "https://10.0.0.5/token",
    "https://[::1]/token",
    "https://localhost/token",
    "javascript:alert(1)",
    "not-a-url",
  ])("rejects unsafe token URL %s", (tokenUrl) => {
    expect(isSafeOAuthTokenUrl(tokenUrl)).toBe(false);
    expect(() => CreateCredentialSchema.parse({ name: "Bad", tokenUrl, clientId: "x", clientSecret: "y" })).toThrow();
  });

  it("is strict so a browser cannot choose orgId or persistence-only fields", () => {
    expect(() => CreateCredentialSchema.parse({
      name: "Bad",
      tokenUrl: "https://identity.example.com/token",
      clientId: "x",
      clientSecret: "y",
      orgId: "org_attacker",
    })).toThrow();
  });
});

describe("provider catalogue query", () => {
  it.each(["transcriber", "model", "voice", "phone", "cloud", "observability"])("accepts %s", (kind) => {
    expect(ProviderCatalogQuerySchema.parse({ kind })).toEqual({ kind });
  });

  it("rejects unknown catalogue kinds", () => {
    expect(() => ProviderCatalogQuerySchema.parse({ kind: "billing" })).toThrow();
  });
});

describe("provider credential creation", () => {
  const valid = { kind: "api_key", name: "Prod OpenAI", providerKey: "openai", apiKey: "sk-live-abc123" };

  it("accepts a key for a provider that accepts credentials", () => {
    const parsed = CreateCredentialSchema.parse(valid);
    expect(parsed).toMatchObject({ kind: "api_key", providerKey: "openai", apiKey: "sk-live-abc123" });
    // Defaults are explicit rather than absent: creation order must never decide which account
    // a Call bills.
    expect(parsed).toMatchObject({ isDefault: false, providerConfig: {} });
  });

  it("refuses a provider that does not accept credentials", () => {
    // Each for a different recorded reason: a carrier whose secrets live in the Phone Number
    // domain, a platform-managed provider with no customer account, a model served under
    // another provider's key, and a customer endpoint that is server_auth's job.
    for (const providerKey of ["twilio", "acalys", "whisper", "custom-llm", "not-a-provider"]) {
      expect(() => CreateCredentialSchema.parse({ ...valid, providerKey }), providerKey).toThrow();
    }
  });

  it("refuses provider configuration the provider does not declare", () => {
    // Otherwise providerConfig becomes an unbounded key/value store attached to a credential.
    expect(() => CreateCredentialSchema.parse({ ...valid, providerConfig: { region: "us-east-1" } })).toThrow();
  });

  it("is strict, so a provider request cannot smuggle server-auth fields", () => {
    expect(() => CreateCredentialSchema.parse({ ...valid, tokenUrl: "https://identity.example.com/token" })).toThrow();
    expect(() => CreateCredentialSchema.parse({ ...valid, clientSecret: "x" })).toThrow();
    expect(() => CreateCredentialSchema.parse({ ...valid, family: "server_auth" })).toThrow();
    expect(() => CreateCredentialSchema.parse({ ...valid, verificationStatus: "verified" })).toThrow();
    // Capabilities are derived, never claimed. A request able to declare its own capabilities
    // would be declaring its own authorization.
    expect(() => CreateCredentialSchema.parse({ ...valid, capabilities: ["runtime_server_auth"] })).toThrow();
  });

  it("bounds the secret so it cannot be used as an unbounded write channel", () => {
    expect(() => CreateCredentialSchema.parse({ ...valid, apiKey: "" })).toThrow();
    expect(() => CreateCredentialSchema.parse({ ...valid, apiKey: "k".repeat(8_193) })).toThrow();
  });

  it("does not let a server-auth request claim a provider", () => {
    // `providerKey` exists only on the api_key branch, and the other branches are strict, so
    // a bearer credential cannot quietly become an ElevenLabs key.
    expect(() => CreateCredentialSchema.parse({
      kind: "bearer", name: "Sneaky", token: "t", providerKey: "elevenlabs",
    })).toThrow();
  });
});
