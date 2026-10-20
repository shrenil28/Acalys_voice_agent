import { describe, expect, it, vi } from "vitest";
import { PlivoCredentialsV1Schema } from "../../src/modules/telephony/providers/plivo/plivo-credentials.js";
import { PlivoCredentialValidationAdapter } from "../../src/modules/telephony/providers/plivo/plivo-credential-validation.adapter.js";
import { parseTelephonyCredentials, telephonyCredentialSpec } from "../../src/modules/telephony/providers/telephony-provider-specs.js";
import { carrierCredentialValidationFactory } from "../../src/modules/telephony/providers/telephony-provider-adapters.js";

const credentials = { authId: "MA2025RK4E639VJFZAGV", authToken: "ZmE2YjM5NjQtNjhhNi00YTI1LWI4ZTM" };

function respond(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("Plivo credentials", () => {
  it("accepts a main or sub account Auth ID with its token, and nothing else", () => {
    expect(PlivoCredentialsV1Schema.parse(credentials)).toEqual(credentials);
    expect(PlivoCredentialsV1Schema.parse({ ...credentials, authId: "SA2025RK4E639VJFZAGV" }).authId).toBe("SA2025RK4E639VJFZAGV");
    expect(parseTelephonyCredentials("plivo", 1, credentials)).toEqual(credentials);
    for (const bad of [
      { ...credentials, authId: "AC2025RK4E639VJFZAGV" },
      { ...credentials, authId: "MA2025" },
      { ...credentials, authToken: "short" },
      { ...credentials, authToken: "has a space in it ok" },
      { ...credentials, extra: "x" },
    ]) {
      expect(PlivoCredentialsV1Schema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(telephonyCredentialSpec("plivo")!.accountIdentifier(credentials)).toBe("MA2025RK4E639VJFZAGV");
  });
});

describe("Plivo credential validation", () => {
  it("reads the account's own details with basic auth, and changes nothing", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => respond(200, { auth_id: credentials.authId, account_type: "standard" }));
    await expect(new PlivoCredentialValidationAdapter(credentials, { fetch }).verify()).resolves.toEqual({ outcome: "valid" });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(`https://api.plivo.com/v1/Account/${credentials.authId}/`);
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>).authorization)
      .toBe(`Basic ${Buffer.from(`${credentials.authId}:${credentials.authToken}`).toString("base64")}`);
  });

  it("rejects a token that answers for another account, and fails only on an authoritative refusal", async () => {
    const outcome = (response: Response) =>
      new PlivoCredentialValidationAdapter(credentials, { fetch: async () => response }).verify();
    await expect(outcome(respond(200, { auth_id: "MA0000000000000000OT" }))).resolves.toEqual({ outcome: "rejected", failureCode: "provider_account_mismatch" });
    await expect(outcome(respond(401))).resolves.toEqual({ outcome: "rejected", failureCode: "provider_rejected_credentials" });
    await expect(outcome(respond(503))).resolves.toEqual({ outcome: "inconclusive", failureCode: "provider_unavailable" });
    await expect(outcome(respond(200, { nothing: true }))).resolves.toEqual({ outcome: "inconclusive", failureCode: "provider_unexpected_response" });
    expect(carrierCredentialValidationFactory("plivo")).toBeDefined();
  });
});
