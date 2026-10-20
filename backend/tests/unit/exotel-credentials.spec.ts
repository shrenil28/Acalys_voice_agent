import { describe, expect, it, vi } from "vitest";
import { ExotelCredentialsV1Schema } from "../../src/modules/telephony/providers/exotel/exotel-credentials.js";
import { ExotelCredentialValidationAdapter } from "../../src/modules/telephony/providers/exotel/exotel-credential-validation.adapter.js";
import {
  exotelCredentials,
  parseTelephonyCredentials,
  telephonyCredentialSpec,
  twilioCredentials,
} from "../../src/modules/telephony/providers/telephony-provider-specs.js";
import { carrierCredentialValidationFactory } from "../../src/modules/telephony/providers/telephony-provider-adapters.js";
import {
  CreateTelephonyProviderAccountSchema,
  RotateTelephonyProviderAccountSchema,
} from "../../src/modules/telephony-provider-accounts/telephony-provider-account.schemas.js";

const credentials = {
  accountSid: "acmeindia1",
  apiKey: "8c2f0e9a41b3d5c7e6f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2",
  apiToken: "5f1e2d3c4b5a69788796a5b4c3d2e1f0a9b8c7d6e5f4a3b2",
  region: "mumbai",
} as const;
const twilio = { accountSid: `AC${"a".repeat(32)}`, authToken: "t".repeat(32) };

function respond(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("Exotel credentials", () => {
  it("accepts an account SID, key, token and cluster, and nothing else", () => {
    expect(ExotelCredentialsV1Schema.parse(credentials)).toEqual(credentials);
    expect(ExotelCredentialsV1Schema.parse({ ...credentials, region: "singapore" }).region).toBe("singapore");
    expect(parseTelephonyCredentials("exotel", 1, credentials)).toEqual(credentials);
    for (const bad of [
      { ...credentials, region: "in" },
      { ...credentials, region: undefined },
      { ...credentials, accountSid: "a" },
      { ...credentials, accountSid: "acme.evil" },
      { ...credentials, accountSid: "acme/../x" },
      { ...credentials, accountSid: "-acme" },
      { ...credentials, apiKey: "key:with:colon" },
      { ...credentials, apiKey: "short" },
      { ...credentials, apiToken: "has a space in it" },
      { ...credentials, extra: "x" },
    ]) {
      expect(ExotelCredentialsV1Schema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(telephonyCredentialSpec("exotel")!.accountIdentifier(credentials)).toBe("acmeindia1");
  });

  it("is never mistaken for Twilio's document, which also names an accountSid", () => {
    expect(exotelCredentials(credentials)).toBe(credentials);
    expect(twilioCredentials(twilio)).toBe(twilio);
    expect(() => twilioCredentials(credentials)).toThrow();
    expect(() => exotelCredentials(twilio)).toThrow();
    expect(() => parseTelephonyCredentials("exotel", 1, twilio)).toThrow();
    expect(() => parseTelephonyCredentials("twilio", 1, credentials)).toThrow();
  });

  it("is an account provider for create and rotate", () => {
    expect(CreateTelephonyProviderAccountSchema.safeParse({ provider: "exotel", name: "Exotel India", credentials }).success).toBe(true);
    expect(RotateTelephonyProviderAccountSchema.safeParse({ provider: "exotel", credentials }).success).toBe(true);
    expect(CreateTelephonyProviderAccountSchema.safeParse({ provider: "exotel", name: "Exotel", credentials: twilio }).success).toBe(false);
  });
});

describe("Exotel credential validation", () => {
  it("reads the account's balance on its own cluster with basic auth, and changes nothing", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      respond(200, { Account: { AccountSid: "acmeindia1", BalanceData: { Balance: "10.00", Currency: "INR" } } }));
    await expect(new ExotelCredentialValidationAdapter(credentials, { fetch }).verify()).resolves.toEqual({ outcome: "valid" });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.in.exotel.com/v1/Accounts/acmeindia1/Balance.json");
    expect(init.method).toBe("GET");
    const expected = Buffer.from(`${credentials.apiKey}:${credentials.apiToken}`).toString("base64");
    expect(init.headers).toMatchObject({ authorization: `Basic ${expected}` });
    expect(init.redirect).toBe("error");

    const singapore = vi.fn(async () => respond(200, { Account: { AccountSid: "acmeindia1" } }));
    await new ExotelCredentialValidationAdapter({ ...credentials, region: "singapore" }, { fetch: singapore }).verify();
    expect((singapore.mock.calls[0] as unknown as [string])[0]).toBe("https://api.exotel.com/v1/Accounts/acmeindia1/Balance.json");
  });

  it("rejects another account and an unknown SID, and fails only on an authoritative refusal", async () => {
    const outcome = (response: Response) =>
      new ExotelCredentialValidationAdapter(credentials, { fetch: async () => response }).verify();
    await expect(outcome(respond(200, { Account: { AccountSid: "someoneelse" } })))
      .resolves.toEqual({ outcome: "rejected", failureCode: "provider_account_mismatch" });
    await expect(outcome(respond(200, { Account: { AccountSid: "ACMEINDIA1" } }))).resolves.toEqual({ outcome: "valid" });
    await expect(outcome(respond(404))).resolves.toEqual({ outcome: "rejected", failureCode: "provider_account_mismatch" });
    await expect(outcome(respond(401))).resolves.toEqual({ outcome: "rejected", failureCode: "provider_rejected_credentials" });
    await expect(outcome(respond(403))).resolves.toEqual({ outcome: "inconclusive", failureCode: "provider_permission_denied" });
    await expect(outcome(respond(429))).resolves.toEqual({ outcome: "inconclusive", failureCode: "provider_rate_limited" });
    await expect(outcome(respond(503))).resolves.toEqual({ outcome: "inconclusive", failureCode: "provider_unavailable" });
    await expect(outcome(respond(200, { nothing: true }))).resolves.toEqual({ outcome: "inconclusive", failureCode: "provider_unexpected_response" });
    expect(carrierCredentialValidationFactory("exotel")).toBeDefined();
  });
});
