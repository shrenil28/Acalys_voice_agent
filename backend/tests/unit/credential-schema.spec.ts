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
  it.each(["transcriber", "model", "voice", "phone"])("accepts %s", (kind) => {
    expect(ProviderCatalogQuerySchema.parse({ kind })).toEqual({ kind });
  });

  it("rejects unknown catalogue kinds", () => {
    expect(() => ProviderCatalogQuerySchema.parse({ kind: "billing" })).toThrow();
  });
});
