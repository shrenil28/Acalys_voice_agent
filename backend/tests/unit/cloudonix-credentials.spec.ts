import { describe, expect, it, vi } from "vitest";
import { CloudonixCredentialsV1Schema } from "../../src/modules/telephony/providers/cloudonix/cloudonix-credentials.js";
import { CloudonixCredentialValidationAdapter } from "../../src/modules/telephony/providers/cloudonix/cloudonix-credential-validation.adapter.js";
import {
  cloudonixCredentials,
  exotelCredentials,
  parseTelephonyCredentials,
  telephonyCredentialSpec,
  telnyxCredentials,
} from "../../src/modules/telephony/providers/telephony-provider-specs.js";
import { carrierCredentialValidationFactory } from "../../src/modules/telephony/providers/telephony-provider-adapters.js";
import {
  CreateTelephonyProviderAccountSchema,
  RotateTelephonyProviderAccountSchema,
} from "../../src/modules/telephony-provider-accounts/telephony-provider-account.schemas.js";

const credentials = { domain: "acme.cloudonix.net", apiKey: "XIa1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6" };

function respond(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("Cloudonix credentials", () => {
  it("accepts a domain name and API key, and nothing else", () => {
    expect(CloudonixCredentialsV1Schema.parse(credentials)).toEqual(credentials);
    expect(CloudonixCredentialsV1Schema.parse({ ...credentials, domain: "voice.example.com" }).domain).toBe("voice.example.com");
    expect(parseTelephonyCredentials("cloudonix", 1, credentials)).toEqual(credentials);
    for (const bad of [
      { ...credentials, domain: "acme" },
      { ...credentials, domain: "Acme.Cloudonix.Net" },
      { ...credentials, domain: "acme.cloudonix.net/x" },
      { ...credentials, domain: "https://acme.cloudonix.net" },
      { ...credentials, domain: "-acme.cloudonix.net" },
      { ...credentials, apiKey: "short" },
      { ...credentials, apiKey: "has a space in the key ok" },
      { ...credentials, extra: "x" },
    ]) {
      expect(CloudonixCredentialsV1Schema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(telephonyCredentialSpec("cloudonix")!.accountIdentifier(credentials)).toBe("acme.cloudonix.net");
  });

  it("is never mistaken for another carrier's document", () => {
    expect(cloudonixCredentials(credentials)).toBe(credentials);
    expect(() => telnyxCredentials(credentials)).toThrow();
    expect(() => exotelCredentials(credentials)).toThrow();
    expect(() => parseTelephonyCredentials("telnyx", 1, credentials)).toThrow();
    expect(CreateTelephonyProviderAccountSchema.safeParse({ provider: "cloudonix", name: "Cloudonix", credentials }).success).toBe(true);
    expect(RotateTelephonyProviderAccountSchema.safeParse({ provider: "cloudonix", credentials }).success).toBe(true);
  });
});

describe("Cloudonix credential validation", () => {
  it("reads its own domain with the bearer key, and changes nothing", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => respond(200, { domain: "acme.cloudonix.net", active: true }));
    await expect(new CloudonixCredentialValidationAdapter(credentials, { fetch }).verify()).resolves.toEqual({ outcome: "valid" });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.cloudonix.io/customers/self/domains/acme.cloudonix.net");
    expect(init.method).toBe("GET");
    expect(init.headers).toMatchObject({ authorization: `Bearer ${credentials.apiKey}` });
  });

  it("rejects another domain, an inactive or unknown one, and fails only on an authoritative refusal", async () => {
    const outcome = (response: Response) =>
      new CloudonixCredentialValidationAdapter(credentials, { fetch: async () => response }).verify();
    await expect(outcome(respond(200, { domain: "other.cloudonix.net" }))).resolves.toEqual({ outcome: "rejected", failureCode: "provider_account_mismatch" });
    await expect(outcome(respond(200, { domain: "ACME.cloudonix.net", active: true }))).resolves.toEqual({ outcome: "valid" });
    await expect(outcome(respond(200, { domain: "acme.cloudonix.net", active: false })))
      .resolves.toEqual({ outcome: "rejected", failureCode: "provider_account_disabled" });
    await expect(outcome(respond(404))).resolves.toEqual({ outcome: "rejected", failureCode: "provider_account_mismatch" });
    await expect(outcome(respond(401))).resolves.toEqual({ outcome: "rejected", failureCode: "provider_rejected_credentials" });
    await expect(outcome(respond(503))).resolves.toEqual({ outcome: "inconclusive", failureCode: "provider_unavailable" });
    await expect(outcome(respond(200, {}))).resolves.toEqual({ outcome: "inconclusive", failureCode: "provider_unexpected_response" });
    expect(carrierCredentialValidationFactory("cloudonix")).toBeDefined();
  });
});
