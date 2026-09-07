import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The offline verifier must never silently stand in for the real one in production.
 *
 * A double that answers "inconclusive" is honest in a test and a lie in production: every
 * provider credential would be stored unverified, and the whole reason verification exists --
 * a key that fails in front of a customer mid-call -- would come back with no signal that
 * anything had been turned off.
 *
 * The same fail-closed shape `CallDispatchOrchestratorService` applies to
 * `StubCallTransportProvider`, tested the same way.
 */
describe("provider verification fail-closed in production", () => {
  afterEach(() => {
    vi.doUnmock("../../src/config/env.js");
    vi.resetModules();
  });

  const service = async (nodeEnv: string, verifier: unknown) => {
    vi.doMock("../../src/config/env.js", () => ({ env: () => ({ NODE_ENV: nodeEnv }) }));
    const { CredentialService } = await import("../../src/modules/credentials/credential.service.js");
    return new CredentialService({} as any, {} as any, verifier as any);
  };

  const providerRequest = {
    kind: "api_key" as const,
    name: "Prod OpenAI",
    providerKey: "openai",
    apiKey: "sk-live-abc123",
    providerConfig: {},
    isDefault: false,
  };

  it("refuses to create a provider credential against the offline double in production", async () => {
    const { OfflineProviderCredentialVerifier } = await import("../../src/modules/credentials/provider-credential-verifier.js");
    const credentials = await service("production", new OfflineProviderCredentialVerifier());
    await expect(credentials.create("org_1", "user_1", providerRequest))
      .rejects.toMatchObject({ statusCode: 503, code: "CREDENTIAL_VERIFICATION_UNAVAILABLE" });
  });

  it("still creates a SERVER-AUTH credential in production against the offline double", async () => {
    // The double is legitimate in a deployment that holds no provider credentials at all. It
    // only becomes a lie once a customer is told their provider key was checked, so the guard
    // sits at the provider path rather than at boot -- refusing at boot would take down a
    // control plane that never needed verification.
    const { OfflineProviderCredentialVerifier } = await import("../../src/modules/credentials/provider-credential-verifier.js");
    const credentials = await service("production", new OfflineProviderCredentialVerifier());
    // Reaches the database (which is `{}` here) rather than being refused by the guard, so the
    // failure is a TypeError from the empty stub, never the 503 above.
    await expect(credentials.create("org_1", "user_1", {
      kind: "bearer", name: "Customer server", token: "t", encryptionEnabled: false,
    } as never)).rejects.not.toMatchObject({ code: "CREDENTIAL_VERIFICATION_UNAVAILABLE" });
  });

  it("accepts the offline double outside production", async () => {
    const { OfflineProviderCredentialVerifier } = await import("../../src/modules/credentials/provider-credential-verifier.js");
    const credentials = await service("test", new OfflineProviderCredentialVerifier());
    // Gets past the guard and fails on the empty database stub instead.
    await expect(credentials.create("org_1", "user_1", providerRequest))
      .rejects.not.toMatchObject({ code: "CREDENTIAL_VERIFICATION_UNAVAILABLE" });
  });

  it("accepts a real verifier in production", async () => {
    const { HttpProviderCredentialVerifier } = await import("../../src/modules/credentials/provider-credential-verifier.js");
    const verifier = new HttpProviderCredentialVerifier();
    // Never actually probes: the stub answer short-circuits before any network call.
    vi.spyOn(verifier, "verify").mockResolvedValue({ outcome: "rejected", failureCode: "provider_rejected_key" });
    const credentials = await service("production", verifier);
    await expect(credentials.create("org_1", "user_1", providerRequest))
      .rejects.toMatchObject({ statusCode: 422, code: "CREDENTIAL_REJECTED_BY_PROVIDER" });
  });
});
