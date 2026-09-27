import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  isEd25519PublicKey,
  telnyxAccountIdentifier,
  TelnyxCredentialsV1Schema,
} from "../../src/modules/telephony/providers/telnyx/telnyx-credentials.js";
import { TelnyxCredentialValidationAdapter } from "../../src/modules/telephony/providers/telnyx/telnyx-credential-validation.adapter.js";
import { TelnyxApi, TelnyxApiError } from "../../src/modules/telephony/providers/telnyx/telnyx-api.js";
import { parseTelephonyCredentials, telephonyCredentialSpec } from "../../src/modules/telephony/providers/telephony-provider-specs.js";

/** A real account public key, as the Telnyx portal shows it: base64 of the raw 32 bytes. */
function publicKey(): string {
  const der = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" });
  return der.subarray(der.length - 32).toString("base64");
}

const apiKey = `KEY${"0123456789ABCDEF".repeat(3)}_abcdef`;

function respond(status: number, body: unknown = {}): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status, headers: { "content-type": "application/json" },
  });
}

describe("Telnyx credentials", () => {
  it("accepts an API v2 key with the account's Ed25519 public key, and nothing else", () => {
    const key = publicKey();
    expect(TelnyxCredentialsV1Schema.parse({ apiKey, publicKey: key })).toEqual({ apiKey, publicKey: key });
    expect(parseTelephonyCredentials("telnyx", 1, { apiKey, publicKey: key })).toEqual({ apiKey, publicKey: key });
    for (const bad of [
      { apiKey: "secret-without-prefix-0123456789", publicKey: key },
      { apiKey: "KEYshort", publicKey: key },
      { apiKey: `KEY${"x".repeat(20)} spaced`, publicKey: key },
      { apiKey, publicKey: "not-a-key" },
      { apiKey, publicKey: Buffer.alloc(31, 1).toString("base64") },
      { apiKey, publicKey: key, extra: "x" },
      { apiKey },
    ]) {
      expect(TelnyxCredentialsV1Schema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(() => parseTelephonyCredentials("telnyx", 2, { apiKey, publicKey: key })).toThrow();
  });

  it("recognises only canonical 32-byte base64 as a public key", () => {
    const key = publicKey();
    expect(isEd25519PublicKey(key)).toBe(true);
    expect(isEd25519PublicKey(key.replace(/=$/, ""))).toBe(false);
    expect(isEd25519PublicKey(Buffer.alloc(33, 7).toString("base64"))).toBe(false);
    // Same bytes, different trailing bits: decodes to the same key but is not what the portal shows.
    const last = key.at(-2)!;
    const sibling = key.slice(0, -2) + (last === "A" ? "B" : "A") + "=";
    if (Buffer.from(sibling, "base64").equals(Buffer.from(key, "base64"))) expect(isEd25519PublicKey(sibling)).toBe(false);
  });

  it("identifies the account by a fingerprint of its public key, never the key itself", () => {
    const key = publicKey();
    const identity = telnyxAccountIdentifier({ publicKey: key });
    expect(identity).toMatch(/^telnyx-pk:[0-9a-f]{32}$/);
    expect(identity).not.toContain(key);
    expect(telnyxAccountIdentifier({ publicKey: key })).toBe(identity);
    expect(telnyxAccountIdentifier({ publicKey: publicKey() })).not.toBe(identity);
    expect(telephonyCredentialSpec("telnyx")!.accountIdentifier({ apiKey, publicKey: key })).toBe(identity);
  });
});

describe("Telnyx credential validation", () => {
  const credentials = { apiKey, publicKey: publicKey() };

  it("reads the balance with the API key and changes nothing", async () => {
    const fetch = vi.fn(async () => respond(200, { data: { record_type: "balance", balance: "10.00", currency: "USD" } }));
    await expect(new TelnyxCredentialValidationAdapter(credentials, { fetch }).verify()).resolves.toEqual({ outcome: "valid" });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.telnyx.com/v2/balance");
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${apiKey}`);
    expect(init.redirect).toBe("error");
  });

  it("fails the credential only when Telnyx refuses it", async () => {
    const outcome = (status: number) =>
      new TelnyxCredentialValidationAdapter(credentials, { fetch: async () => respond(status, { errors: [{ detail: "secret echo" }] }) }).verify();
    await expect(outcome(401)).resolves.toEqual({ outcome: "rejected", failureCode: "provider_rejected_credentials" });
    await expect(outcome(403)).resolves.toEqual({ outcome: "inconclusive", failureCode: "provider_permission_denied" });
    await expect(outcome(429)).resolves.toEqual({ outcome: "inconclusive", failureCode: "provider_rate_limited" });
    await expect(outcome(503)).resolves.toEqual({ outcome: "inconclusive", failureCode: "provider_unavailable" });
    await expect(new TelnyxCredentialValidationAdapter(credentials, { fetch: async () => { throw new Error("ECONNRESET"); } }).verify())
      .resolves.toEqual({ outcome: "inconclusive", failureCode: "provider_unreachable" });
    await expect(new TelnyxCredentialValidationAdapter(credentials, { fetch: async () => respond(200, { data: [] }) }).verify())
      .resolves.toEqual({ outcome: "inconclusive", failureCode: "provider_unexpected_response" });
  });
});

describe("the Telnyx API client", () => {
  it("carries only the status out of a failure, never the provider's body", async () => {
    const api = new TelnyxApi(apiKey, { fetch: async () => respond(422, { errors: [{ detail: `bad ${apiKey}` }] }) });
    const failure = await api.request("GET", "/balance").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TelnyxApiError);
    expect((failure as TelnyxApiError).status).toBe(422);
    expect(JSON.stringify(failure) + String(failure)).not.toContain(apiKey);
  });

  it("refuses an oversized or unparseable answer and times out a silent one", async () => {
    const huge = new TelnyxApi(apiKey, { fetch: async () => respond(200, `{"data":"${"x".repeat(1_100_000)}"}`) });
    await expect(huge.request("GET", "/balance")).rejects.toMatchObject({ status: null });
    const garbled = new TelnyxApi(apiKey, { fetch: async () => respond(200, "<html>") });
    await expect(garbled.request("GET", "/balance")).rejects.toMatchObject({ status: null });
    const silent = new TelnyxApi(apiKey, {
      timeoutMs: 20,
      fetch: (_url, init) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }),
    });
    await expect(silent.request("GET", "/balance")).rejects.toMatchObject({ status: null });
  });

  it("sends JSON bodies and query parameters", async () => {
    const fetch = vi.fn(async () => respond(200, { data: { id: "1" } }));
    await new TelnyxApi(apiKey, { fetch }).request("PATCH", "/phone_numbers/1", { body: { connection_id: "2" }, query: { "filter[x]": "a b" } });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.telnyx.com/v2/phone_numbers/1?filter%5Bx%5D=a+b");
    expect(init.body).toBe('{"connection_id":"2"}');
    expect((init.headers as Record<string, string>)["content-type"]).toBe("application/json");
  });
});
