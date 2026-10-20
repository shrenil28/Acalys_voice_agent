import type { InjectOptions } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import {
  CARRIER_CREDENTIAL_VERIFIER,
  type CarrierCredentialVerifier,
  type CarrierCredentialVerificationOutcome,
} from "../../src/modules/telephony/providers/carrier-credential-verifier.js";
import { createIntegrationAppWith, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

class ControllableCarrierVerifier implements CarrierCredentialVerifier {
  outcome: CarrierCredentialVerificationOutcome = { outcome: "valid" };
  calls = 0;

  async verify(): Promise<CarrierCredentialVerificationOutcome> {
    this.calls += 1;
    return this.outcome;
  }
}

let app: NestFastifyApplication;
let db: ReturnType<typeof postgres>;
let cookie: string;
let accountId: string;
let outageAccountId: string;
const verifier = new ControllableCarrierVerifier();
const endpoint = "/dashboard/v1/telephony/provider-accounts";
const accountSid = `AC${"7".repeat(32)}`;
const firstToken = "verification-first-token-never-returned";
const replacementToken = "verification-replacement-token-never-returned";

function request(
  method: InjectOptions["method"],
  url: string,
  payload?: InjectOptions["payload"],
  headers: Record<string, string> = {},
) {
  return app.getHttpAdapter().getInstance().inject({
    method, url, payload, headers: cookie ? { cookie, ...headers } : headers,
  });
}

function body(name: string, authToken = firstToken) {
  return { provider: "twilio", name, credentials: { accountSid, authToken } };
}

beforeAll(async () => {
  await recreateTestDatabase();
  app = await createIntegrationAppWith([{ token: CARRIER_CREDENTIAL_VERIFIER, value: verifier }]);
  db = postgres(process.env.DATABASE_URL!, { max: 5, prepare: false });
  const signup = await request("POST", "/dashboard/v1/auth/signup", {
    email: "carrier-verification@example.test",
    password: "correct-horse-battery-staple",
    organizationName: "Carrier Verification Org",
  });
  expect(signup.statusCode, signup.body).toBe(201);
  cookie = sessionCookie(signup.headers["set-cookie"]);
});

afterAll(async () => {
  await app?.close();
  await db?.end({ timeout: 5 });
});

describe.sequential("telephony provider credential verification", () => {
  it("stores a valid create verdict with the secret version and returns no secret", async () => {
    verifier.outcome = { outcome: "valid" };
    const response = await request("POST", endpoint, body("Verified Twilio"));
    expect(response.statusCode, response.body).toBe(201);
    accountId = response.json().id;
    expect(response.json()).toMatchObject({
      verificationStatus: "verified",
      verificationFailureCode: null,
      secretVersion: 1,
    });
    expect(response.json().verifiedAt).toBeTruthy();
    expect(response.json().verificationCheckedAt).toBeTruthy();
    expect(response.body).not.toContain(firstToken);
    expect(response.body).not.toContain(accountSid);
  });

  it("stores an inconclusive create as unverified and rejects nothing on carrier outage", async () => {
    verifier.outcome = { outcome: "inconclusive", failureCode: "provider_unavailable" };
    const response = await request("POST", endpoint, body("Outage Twilio"));
    expect(response.statusCode, response.body).toBe(201);
    outageAccountId = response.json().id;
    expect(response.json()).toMatchObject({
      verificationStatus: "unverified",
      verifiedAt: null,
      verificationFailureCode: "provider_unavailable",
    });
    expect(response.json().verificationCheckedAt).toBeTruthy();
  });

  it("allows credential rotation while new provider onboarding is disabled", async () => {
    verifier.outcome = { outcome: "valid" };
    await db`UPDATE provider_catalog_entries SET enabled = false WHERE kind = 'phone' AND provider_key = 'twilio'`;
    try {
      const response = await request("POST", `${endpoint}/${outageAccountId}/rotate`, {
        provider: "twilio",
        credentials: { accountSid, authToken: "disabled-provider-replacement-token" },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ secretVersion: 2, verificationStatus: "verified" });
    } finally {
      await db`UPDATE provider_catalog_entries SET enabled = true WHERE kind = 'phone' AND provider_key = 'twilio'`;
    }
  });

  it("stores nothing when the carrier authoritatively rejects a create", async () => {
    verifier.outcome = { outcome: "rejected", failureCode: "provider_rejected_credentials" };
    const response = await request("POST", endpoint, body("Rejected Twilio"));
    expect(response.statusCode, response.body).toBe(422);
    expect(response.json().error).toMatchObject({ code: "TELEPHONY_PROVIDER_CREDENTIALS_REJECTED" });
    expect(response.body).not.toContain(firstToken);
    expect(await db`SELECT id FROM telephony_provider_accounts WHERE name = 'Rejected Twilio'`).toHaveLength(0);
  });

  it("leaves the current ciphertext and version untouched when a replacement is rejected", async () => {
    const [before] = await db<{ secret_version: number; secret_ciphertext: string }[]>`
      SELECT secret_version, secret_ciphertext FROM telephony_provider_accounts WHERE id = ${accountId}`;
    verifier.outcome = { outcome: "rejected", failureCode: "provider_rejected_credentials" };
    const response = await request("POST", `${endpoint}/${accountId}/rotate`, {
      provider: "twilio", credentials: { accountSid, authToken: replacementToken },
    });
    expect(response.statusCode, response.body).toBe(422);
    const [after] = await db<{ secret_version: number; secret_ciphertext: string }[]>`
      SELECT secret_version, secret_ciphertext FROM telephony_provider_accounts WHERE id = ${accountId}`;
    expect(after).toEqual(before);
    expect(response.body).not.toContain(replacementToken);
  });

  it("preserves authoritative state on outage, rate-limits probes, and records later rejection/recovery", async () => {
    verifier.outcome = { outcome: "inconclusive", failureCode: "provider_rate_limited" };
    const callsBefore = verifier.calls;
    const unknown = await request("POST", `${endpoint}/${accountId}/verify`);
    expect(unknown.statusCode, unknown.body).toBe(200);
    expect(unknown.json()).toMatchObject({
      verificationStatus: "verified",
      verificationFailureCode: null,
      secretVersion: 1,
    });
    expect(verifier.calls).toBe(callsBefore + 1);

    const throttled = await request("POST", `${endpoint}/${accountId}/verify`);
    expect(throttled.statusCode, throttled.body).toBe(429);
    expect(throttled.json().error.code).toBe("TELEPHONY_PROVIDER_ACCOUNT_VERIFY_RATE_LIMITED");
    expect(verifier.calls).toBe(callsBefore + 1);

    await db`UPDATE telephony_provider_accounts SET verification_next_allowed_at = NULL WHERE id = ${accountId}`;
    verifier.outcome = { outcome: "rejected", failureCode: "provider_rejected_credentials" };
    const failed = await request("POST", `${endpoint}/${accountId}/verify`);
    expect(failed.statusCode, failed.body).toBe(200);
    expect(failed.json()).toMatchObject({
      verificationStatus: "failed",
      verificationFailureCode: "provider_rejected_credentials",
      secretVersion: 1,
    });
    const binding = await request("POST", "/dashboard/v1/phone-numbers", {
      provider: "twilio",
      number: "+14155550991",
      label: "Must not bind failed account",
      providerAccountId: accountId,
    }, { "idempotency-key": "failed-carrier-account-binding" });
    expect(binding.statusCode, binding.body).toBe(409);
    expect(binding.json().error.code).toBe("TELEPHONY_PROVIDER_ACCOUNT_CREDENTIALS_FAILED");

    await db`UPDATE telephony_provider_accounts SET verification_next_allowed_at = NULL WHERE id = ${accountId}`;
    verifier.outcome = { outcome: "valid" };
    const recovered = await request("POST", `${endpoint}/${accountId}/verify`);
    expect(recovered.statusCode, recovered.body).toBe(200);
    expect(recovered.json()).toMatchObject({
      verificationStatus: "verified",
      verificationFailureCode: null,
      secretVersion: 1,
    });
    expect(recovered.json().verifiedAt).toBeTruthy();

    const durable = await db`SELECT metadata::text AS body FROM audit_events WHERE resource_id = ${accountId}
      UNION ALL SELECT payload::text AS body FROM outbox_events WHERE aggregate_id = ${accountId}`;
    expect(JSON.stringify(durable)).not.toContain(firstToken);
    expect(JSON.stringify(durable)).not.toContain(accountSid);
  });

  it("records rejected inline credentials against the matching existing account", async () => {
    const inlineSid = `AC${"8".repeat(32)}`;
    const inlineToken = "existing-inline-token-never-returned";
    verifier.outcome = { outcome: "valid" };
    const created = await request("POST", endpoint, {
      provider: "twilio",
      name: "Inline Rejection Account",
      credentials: { accountSid: inlineSid, authToken: inlineToken },
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json().verificationStatus).toBe("verified");

    verifier.outcome = { outcome: "rejected", failureCode: "provider_rejected_credentials" };
    const registration = await request("POST", "/dashboard/v1/phone-numbers", {
      provider: "twilio",
      number: "+14155550992",
      label: "Rejected inline account",
      accountSid: inlineSid,
      authToken: inlineToken,
    }, { "idempotency-key": "rejected-existing-inline-account" });
    expect(registration.statusCode, registration.body).toBe(422);
    const account = await request("GET", `${endpoint}/${created.json().id}`);
    expect(account.json()).toMatchObject({
      verificationStatus: "failed",
      verificationFailureCode: "provider_rejected_credentials",
      secretVersion: 1,
    });
    expect(registration.body).not.toContain(inlineToken);
    expect(registration.body).not.toContain(inlineSid);
  });

  it("enforces verification-state database invariants", async () => {
    await expect(db`UPDATE telephony_provider_accounts
      SET verification_status = 'verified', verified_at = NULL WHERE id = ${accountId}`)
      .rejects.toMatchObject({ code: "23514" });
    await expect(db`UPDATE telephony_provider_accounts
      SET verification_status = 'failed', verified_at = NULL,
          verification_checked_at = clock_timestamp(), verification_failure_code = 'UPSTREAM BODY'
      WHERE id = ${accountId}`).rejects.toMatchObject({ code: "23514" });
  });
});
