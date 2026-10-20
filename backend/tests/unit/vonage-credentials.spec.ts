import { describe, expect, it, vi } from "vitest";
import { VonageCredentialsV1Schema, vonageTrunkTarget } from "../../src/modules/telephony/providers/vonage/vonage-credentials.js";
import { VonageCredentialValidationAdapter } from "../../src/modules/telephony/providers/vonage/vonage-credential-validation.adapter.js";
import {
  cloudonixCredentials,
  exotelCredentials,
  parseTelephonyCredentials,
  telephonyCredentialSpec,
  telnyxCredentials,
  twilioCredentials,
  vonageCredentials,
} from "../../src/modules/telephony/providers/telephony-provider-specs.js";
import { carrierTerminationDomain, desiredOutboundTrunkSpec } from "../../src/modules/telephony/outbound/outbound-trunk-spec.js";
import { carrierCredentialValidationFactory } from "../../src/modules/telephony/providers/telephony-provider-adapters.js";
import {
  CreateTelephonyProviderAccountSchema,
  RotateTelephonyProviderAccountSchema,
} from "../../src/modules/telephony-provider-accounts/telephony-provider-account.schemas.js";

const credentials = { apiKey: "a1b2c3d4", apiSecret: "Xy9kLmN2pQ4rS6tU", signatureSecret: "sig-secret-0123456789abcdef" };
const sipTrunk = { domain: "acme-voice", region: "us" as const, username: "acme.trunk", password: "Sup3rSecretTrunkPw" };

function respond(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("Vonage credentials", () => {
  it("accepts the API pair and signature secret, with an optional outbound SIP trunk", () => {
    expect(VonageCredentialsV1Schema.parse(credentials)).toEqual(credentials);
    expect(VonageCredentialsV1Schema.parse({ ...credentials, sipTrunk })).toEqual({ ...credentials, sipTrunk });
    expect(parseTelephonyCredentials("vonage", 1, { ...credentials, sipTrunk })).toEqual({ ...credentials, sipTrunk });
    expect(telephonyCredentialSpec("vonage")!.accountIdentifier(credentials)).toBe("a1b2c3d4");
  });

  it("refuses malformed fields, unknown fields, and a SIP trunk that could aim LiveKit elsewhere", () => {
    for (const bad of [
      { ...credentials, apiKey: "a1b2:c3" },
      { ...credentials, apiKey: "ab" },
      { ...credentials, apiSecret: "short" },
      { ...credentials, apiSecret: "has a space in it ok" },
      { ...credentials, signatureSecret: "tooshort" },
      { apiKey: credentials.apiKey, apiSecret: credentials.apiSecret },
      { ...credentials, extra: "x" },
      { ...credentials, sipTrunk: { ...sipTrunk, domain: "evil.example.com/x" } },
      { ...credentials, sipTrunk: { ...sipTrunk, domain: "a.b.c-domain" } },
      { ...credentials, sipTrunk: { ...sipTrunk, domain: "abcd" } },
      { ...credentials, sipTrunk: { ...sipTrunk, domain: "Acme-Voice" } },
      { ...credentials, sipTrunk: { ...sipTrunk, domain: "-acme-voice" } },
      { ...credentials, sipTrunk: { ...sipTrunk, region: "internal" } },
      { ...credentials, sipTrunk: { ...sipTrunk, password: "alllowercase123" } },
      { ...credentials, sipTrunk: { ...sipTrunk, password: "Short1a" } },
      { ...credentials, sipTrunk: { ...sipTrunk, username: "a b" } },
      { ...credentials, sipTrunk: { ...sipTrunk, extra: "x" } },
    ]) {
      expect(VonageCredentialsV1Schema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("is never mistaken for another carrier's document", () => {
    expect(vonageCredentials(credentials)).toBe(credentials);
    expect(() => telnyxCredentials(credentials)).toThrow();
    expect(() => twilioCredentials(credentials)).toThrow();
    expect(() => exotelCredentials(credentials)).toThrow();
    expect(() => cloudonixCredentials({ ...credentials, sipTrunk })).toThrow();
    expect(() => vonageCredentials({ apiKey: "a1b2c3d4", publicKey: "k" })).toThrow();
    expect(() => parseTelephonyCredentials("telnyx", 1, credentials)).toThrow();
    expect(CreateTelephonyProviderAccountSchema.safeParse({ provider: "vonage", name: "Vonage", credentials }).success).toBe(true);
    expect(RotateTelephonyProviderAccountSchema.safeParse({ provider: "vonage", credentials }).success).toBe(true);
  });
});

describe("Vonage credential validation", () => {
  it("reads one page of its own applications with basic auth, and changes nothing", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => respond(200, { page_size: 1, total_items: 0, _embedded: { applications: [] } }));
    await expect(new VonageCredentialValidationAdapter(credentials, { fetch }).verify()).resolves.toEqual({ outcome: "valid" });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.nexmo.com/v2/applications?page_size=1");
    expect(init.method).toBe("GET");
    expect(init.headers).toMatchObject({
      authorization: `Basic ${Buffer.from(`${credentials.apiKey}:${credentials.apiSecret}`).toString("base64")}`,
    });
    expect(init.body).toBeUndefined();
    expect(JSON.stringify(init)).not.toContain(credentials.signatureSecret);
  });

  it("fails only on an authoritative refusal", async () => {
    const outcome = (response: Response) =>
      new VonageCredentialValidationAdapter(credentials, { fetch: async () => response }).verify();
    await expect(outcome(respond(401))).resolves.toEqual({ outcome: "rejected", failureCode: "provider_rejected_credentials" });
    await expect(outcome(respond(403))).resolves.toEqual({ outcome: "inconclusive", failureCode: "provider_permission_denied" });
    await expect(outcome(respond(429))).resolves.toEqual({ outcome: "inconclusive", failureCode: "provider_rate_limited" });
    await expect(outcome(respond(503))).resolves.toEqual({ outcome: "inconclusive", failureCode: "provider_unavailable" });
    await expect(outcome(respond(200, { unrelated: true }))).resolves.toEqual({ outcome: "inconclusive", failureCode: "provider_unexpected_response" });
    await expect(outcome(respond(200, "html"))).resolves.toEqual({ outcome: "inconclusive", failureCode: "provider_unexpected_response" });
    expect(carrierCredentialValidationFactory("vonage")).toBeDefined();
  });
});

describe("Vonage SIP trunk target", () => {
  it("is always a Vonage regional endpoint, whatever the declared domain", () => {
    expect(vonageTrunkTarget(sipTrunk)).toEqual({ address: "acme-voice.sip-us.vonage.com:5060", transport: "tcp" });
    expect(vonageTrunkTarget({ ...sipTrunk, domain: "acme-eu-voice", region: "eu" }).address).toBe("acme-eu-voice.sip-eu.vonage.com:5060");
    expect(vonageTrunkTarget({ ...sipTrunk, region: "ap" }).address).toBe("acme-voice.sip-ap.vonage.com:5060");
  });

  it("records a fixed marker on the binding and leaves the address and credential to the account", () => {
    expect(carrierTerminationDomain("bnd_1", "vonage")).toBe("customer-vonage");
    const spec = desiredOutboundTrunkSpec({
      bindingId: "bnd_1", secretGeneration: 1, provider: "vonage", callerNumbers: ["+14155550100"],
    } as never);
    expect(spec.livekit).toMatchObject({ address: "", authUsername: "", numbers: ["+14155550100"] });
    expect(spec.carrier).toMatchObject({ domainName: "customer-vonage", transferMode: null });
  });
});
