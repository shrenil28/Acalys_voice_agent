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
} from "../../src/modules/credentials/credential-policy.js";

describe("credential policy", () => {
  it("exposes exactly the three kinds the Server Configuration dialog offers", () => {
    // Listing a kind no product surface can create would add a validation branch that can
    // never be exercised, and would imply the dialog supports something it does not.
    expect([...CREDENTIAL_KINDS]).toEqual(["oauth2", "hmac", "bearer"]);
  });

  it("grants a server-auth credential both outbound HTTP capabilities, for every kind", () => {
    // The scheme differs between OAuth2, HMAC and Bearer; the reach does not.
    for (const kind of CREDENTIAL_KINDS) {
      const capabilities = capabilitiesFor({ family: "server_auth", providerKey: CUSTOM_HTTP_PROVIDER, kind });
      expect([...capabilities].sort(), kind).toEqual(["runtime_server_auth", "tool_auth"]);
    }
  });

  it("grants a provider credential nothing, because that surface is unspecified", () => {
    // A capability here would let a credential nothing can create authorize something
    // nothing can use.
    expect(capabilitiesFor({ family: "provider", providerKey: "openai", kind: "bearer" })).toEqual([]);
    expect(kindsForFamily("provider")).toEqual([]);
  });

  it("refuses to construct a provider credential of any kind", () => {
    for (const kind of CREDENTIAL_KINDS) {
      expect(isSupportedCombination("provider", kind), kind).toBe(false);
    }
  });

  it("accepts every server-auth combination the dialog can produce", () => {
    for (const kind of CREDENTIAL_KINDS) {
      expect(isSupportedCombination("server_auth", kind), kind).toBe(true);
    }
  });

  it("does not let a provider credential satisfy runtime server auth", () => {
    // An ElevenLabs key cannot authenticate an arbitrary outbound request to a customer's
    // server, and must never be offered for one.
    expect(hasCapability({ family: "provider", providerKey: "elevenlabs", kind: "bearer" }, "runtime_server_auth")).toBe(false);
    expect(hasCapability({ family: "provider", providerKey: "openai", kind: "bearer" }, "tool_auth")).toBe(false);
  });

  it("answers the query direction consistently with the derivation", () => {
    // The picker filters by family; the service checks by capability. If these two disagreed,
    // a credential could be offered and then rejected on save.
    for (const capability of ["runtime_server_auth", "tool_auth"] as const) {
      const families = familiesWithCapability(capability);
      expect(families).toContain("server_auth");
      expect(families).not.toContain("provider");
      for (const family of CREDENTIAL_FAMILIES) {
        const derived = CREDENTIAL_KINDS.some((kind) =>
          capabilitiesFor({ family, providerKey: CUSTOM_HTTP_PROVIDER, kind }).includes(capability),
        );
        expect(families.includes(family), `${family}/${capability}`).toBe(derived);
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
