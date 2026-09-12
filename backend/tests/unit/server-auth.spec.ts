import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CredentialService, ResolvedServerAuthCredential } from "../../src/modules/credentials/credential.service.js";
import type { OAuthTokenClient } from "../../src/modules/credentials/oauth-token.client.js";
import {
  SERVER_AUTH_SIGNATURE_HEADER,
  SERVER_AUTH_TIMESTAMP_HEADER,
  ServerAuthError,
  ServerAuthService,
} from "../../src/modules/credentials/server-auth.service.js";

const credential = (overrides: Partial<ResolvedServerAuthCredential> = {}): ResolvedServerAuthCredential => ({
  id: "cred_1",
  orgId: "org_1",
  kind: "bearer",
  secretVersion: 1,
  encryptionEnabled: false,
  secret: "secret-value",
  tokenUrl: null,
  clientId: null,
  scope: "",
  ...overrides,
});

function harness(initial: ResolvedServerAuthCredential) {
  let current = initial;
  const credentials = {
    resolveServerAuthCredential: vi.fn(async () => current),
  } as unknown as CredentialService;
  const oauth = {
    acquire: vi.fn<OAuthTokenClient["acquire"]>(async () => ({
      accessToken: "access-one", tokenType: "Bearer", expiresInSeconds: 300,
    })),
  } satisfies OAuthTokenClient;
  return {
    service: new ServerAuthService(credentials, oauth),
    oauth,
    rotate(next: ResolvedServerAuthCredential) { current = next; },
  };
}

afterEach(() => vi.useRealTimers());

describe("server authentication execution", () => {
  it("applies a bearer token and refuses an authored Authorization collision", async () => {
    const { service } = harness(credential());
    await expect(service.headers({ orgId: "org_1", credentialId: "cred_1", body: "{}" }))
      .resolves.toEqual({ authorization: "Bearer secret-value" });
    await expect(service.headers({
      orgId: "org_1", credentialId: "cred_1", body: "{}", existingHeaders: { Authorization: "raw" },
    })).rejects.toMatchObject({ code: "credential_header_conflict" });
  });

  it("signs the exact request body with Acalys HMAC headers", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-11T00:00:00Z"));
    const { service } = harness(credential({ kind: "hmac" }));
    const body = '{"message":"hello"}';
    const timestamp = "1789084800";
    const expected = createHmac("sha256", "secret-value").update(`${timestamp}.${body}`).digest("hex");
    await expect(service.headers({ orgId: "org_1", credentialId: "cred_1", body }))
      .resolves.toEqual({
        [SERVER_AUTH_TIMESTAMP_HEADER]: timestamp,
        [SERVER_AUTH_SIGNATURE_HEADER]: `sha256=${expected}`,
      });
  });

  it("coalesces OAuth acquisition, caches by secret version, and refreshes after rotation", async () => {
    const initial = credential({
      kind: "oauth2", tokenUrl: "https://auth.example.com/token", clientId: "client", secretVersion: 7,
    });
    const { service, oauth, rotate } = harness(initial);
    const request = { orgId: "org_1", credentialId: "cred_1", body: "{}" };
    await expect(Promise.all([service.headers(request), service.headers(request)]))
      .resolves.toEqual([{ authorization: "Bearer access-one" }, { authorization: "Bearer access-one" }]);
    expect(oauth.acquire).toHaveBeenCalledTimes(1);

    rotate({ ...initial, secret: "rotated-secret", secretVersion: 8 });
    oauth.acquire.mockResolvedValueOnce({ accessToken: "access-two", tokenType: "Bearer", expiresInSeconds: 300 });
    await expect(service.headers(request)).resolves.toEqual({ authorization: "Bearer access-two" });
    expect(oauth.acquire).toHaveBeenCalledTimes(2);
    expect(oauth.acquire.mock.calls[1]![0].clientSecret).toBe("rotated-secret");
  });

  it("returns only a classified OAuth error and never secret-bearing upstream text", async () => {
    const { service, oauth } = harness(credential({
      kind: "oauth2", tokenUrl: "https://auth.example.com/token", clientId: "client",
    }));
    oauth.acquire.mockRejectedValueOnce(new Error("response echoed secret-value"));
    const error = await service.headers({ orgId: "org_1", credentialId: "cred_1", body: "{}" })
      .catch((value: unknown) => value);
    expect(error).toBeInstanceOf(ServerAuthError);
    expect((error as Error).message).toBe("oauth_token_unavailable");
    expect(String(error)).not.toContain("secret-value");
  });
});
