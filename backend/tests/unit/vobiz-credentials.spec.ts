import { describe, expect, it, vi } from "vitest";
import { VobizCredentialsV1Schema } from "../../src/modules/telephony/providers/vobiz/vobiz-credentials.js";
import { VobizCredentialValidationAdapter } from "../../src/modules/telephony/providers/vobiz/vobiz-credential-validation.adapter.js";
import {
  parseTelephonyCredentials,
  plivoCredentials,
  telephonyCredentialSpec,
  vobizCredentials,
} from "../../src/modules/telephony/providers/telephony-provider-specs.js";
import { carrierCredentialValidationFactory } from "../../src/modules/telephony/providers/telephony-provider-adapters.js";
import {
  CreateTelephonyProviderAccountSchema,
  RotateTelephonyProviderAccountSchema,
} from "../../src/modules/telephony-provider-accounts/telephony-provider-account.schemas.js";

const credentials = { authId: "MA_PU0XU668", authToken: "ZmE2YjM5NjQtNjhhNi00YTI1LWI4ZTM" };
const plivo = { authId: "MA2025RK4E639VJFZAGV", authToken: "ZmE2YjM5NjQtNjhhNi00YTI1LWI4ZTM" };

function respond(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("Vobiz credentials", () => {
  it("accepts a main or sub account Auth ID with its token, and nothing else", () => {
    expect(VobizCredentialsV1Schema.parse(credentials)).toEqual(credentials);
    expect(VobizCredentialsV1Schema.parse({ ...credentials, authId: "SA_XK29QP1Z" }).authId).toBe("SA_XK29QP1Z");
    expect(parseTelephonyCredentials("vobiz", 1, credentials)).toEqual(credentials);
    for (const bad of [
      { ...credentials, authId: "PA_PU0XU668" },
      { ...credentials, authId: "MA_" },
      { ...credentials, authId: "ma_pu0xu668" },
      { ...credentials, authId: plivo.authId },
      { ...credentials, authToken: "short" },
      { ...credentials, authToken: "has a space in it ok" },
      { ...credentials, extra: "x" },
    ]) {
      expect(VobizCredentialsV1Schema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(telephonyCredentialSpec("vobiz")!.accountIdentifier(credentials)).toBe("MA_PU0XU668");
  });

  it("is never mistaken for Plivo's identically-named document, either way round", () => {
    expect(vobizCredentials(credentials)).toBe(credentials);
    expect(plivoCredentials(plivo)).toBe(plivo);
    expect(() => plivoCredentials(credentials)).toThrow();
    expect(() => vobizCredentials(plivo)).toThrow();
    expect(() => parseTelephonyCredentials("vobiz", 1, plivo)).toThrow();
    expect(() => parseTelephonyCredentials("plivo", 1, credentials)).toThrow();
  });

  it("is an account provider for create and rotate", () => {
    expect(CreateTelephonyProviderAccountSchema.safeParse({ provider: "vobiz", name: "Vobiz India", credentials }).success).toBe(true);
    expect(RotateTelephonyProviderAccountSchema.safeParse({ provider: "vobiz", credentials }).success).toBe(true);
    expect(CreateTelephonyProviderAccountSchema.safeParse({ provider: "vobiz", name: "Vobiz", credentials: plivo }).success).toBe(false);
  });
});

describe("Vobiz credential validation", () => {
  it("reads /auth/me with Vobiz's own headers, and changes nothing", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      respond(200, { auth_id: credentials.authId, auth_secret: "echoed-secret", enabled: true }));
    await expect(new VobizCredentialValidationAdapter(credentials, { fetch }).verify()).resolves.toEqual({ outcome: "valid" });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.vobiz.ai/api/v1/auth/me");
    expect(init.method).toBe("GET");
    expect(init.headers).toMatchObject({ "x-auth-id": credentials.authId, "x-auth-token": credentials.authToken });
    expect(init.headers).not.toHaveProperty("authorization");
  });

  it("rejects another account's token and a suspended account, and fails only on an authoritative refusal", async () => {
    const outcome = (response: Response) =>
      new VobizCredentialValidationAdapter(credentials, { fetch: async () => response }).verify();
    await expect(outcome(respond(200, { auth_id: "MA_OTHER000" }))).resolves.toEqual({ outcome: "rejected", failureCode: "provider_account_mismatch" });
    await expect(outcome(respond(200, { auth_id: credentials.authId, enabled: false })))
      .resolves.toEqual({ outcome: "rejected", failureCode: "provider_account_disabled" });
    await expect(outcome(respond(401))).resolves.toEqual({ outcome: "rejected", failureCode: "provider_rejected_credentials" });
    await expect(outcome(respond(503))).resolves.toEqual({ outcome: "inconclusive", failureCode: "provider_unavailable" });
    await expect(outcome(respond(200, { nothing: true }))).resolves.toEqual({ outcome: "inconclusive", failureCode: "provider_unexpected_response" });
    expect(carrierCredentialValidationFactory("vobiz")).toBeDefined();
  });
});
