import type { InjectOptions } from "fastify";
import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { TelephonyProviderAccountService } from "../../src/modules/telephony-provider-accounts/telephony-provider-account.service.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

let app: NestFastifyApplication;
let db: ReturnType<typeof postgres>;
let cookie: string;
let otherCookie: string;
let orgId: string;
let accountId: string;
const endpoint = "/dashboard/v1/telephony/provider-accounts";
const firstToken = "carrier-token-never-returned";
const secondToken = "replacement-token-never-returned";
const accountSid = `AC${"b".repeat(32)}`;

function request(
  method: InjectOptions["method"],
  url: string,
  payload?: InjectOptions["payload"],
  selectedCookie = cookie,
) {
  return app.getHttpAdapter().getInstance().inject({
    method,
    url,
    payload,
    headers: selectedCookie ? { cookie: selectedCookie } : {},
  });
}

function createBody(name = "Primary Twilio") {
  return {
    provider: "twilio",
    name,
    credentials: { accountSid, authToken: firstToken },
  };
}

beforeAll(async () => {
  await recreateTestDatabase();
  app = await createIntegrationApp();
  db = postgres(process.env.DATABASE_URL!, { max: 5, prepare: false });
  for (const index of [1, 2]) {
    const response = await request("POST", "/dashboard/v1/auth/signup", {
      email: `telephony-account-${index}@example.test`,
      password: "correct-horse-battery-staple",
      organizationName: `Telephony Account Org ${index}`,
    }, "");
    expect(response.statusCode, response.body).toBe(201);
    if (index === 1) {
      cookie = sessionCookie(response.headers["set-cookie"]);
      orgId = response.json().organization.id;
    } else {
      otherCookie = sessionCookie(response.headers["set-cookie"]);
    }
  }
});

afterAll(async () => {
  await app?.close();
  await db?.end({ timeout: 5 });
});

describe.sequential("versioned encrypted telephony provider accounts", () => {
  it("creates a tenant account without returning or durably publishing credentials", async () => {
    const response = await request("POST", endpoint, createBody());
    expect(response.statusCode, response.body).toBe(201);
    const presented = response.json();
    accountId = presented.id;
    expect(response.headers.location).toBe(`${endpoint}/${accountId}`);
    expect(response.headers["cache-control"]).toContain("no-store");
    expect(presented).toMatchObject({
      provider: "twilio",
      name: "Primary Twilio",
      secretVersion: 1,
      hasCredentials: true,
    });
    expect(response.body).not.toContain(firstToken);
    expect(response.body).not.toContain(accountSid);

    const [stored] = await db<{
      secret_ciphertext: string;
      secret_iv: string;
      secret_tag: string;
      encryption_key_version: number;
      credential_schema_version: number;
    }[]>`SELECT secret_ciphertext, secret_iv, secret_tag, encryption_key_version,
                credential_schema_version
         FROM telephony_provider_accounts WHERE id = ${accountId}`;
    expect(stored?.secret_ciphertext).toBeTruthy();
    expect(stored?.credential_schema_version).toBe(1);
    expect(JSON.stringify(stored)).not.toContain(firstToken);
    const plaintext = app.get(EncryptionService).decrypt({
      ciphertext: stored!.secret_ciphertext,
      iv: stored!.secret_iv,
      tag: stored!.secret_tag,
      keyVersion: stored!.encryption_key_version,
    }, telephonyProviderAccountSecretAad(orgId, accountId));
    expect(JSON.parse(plaintext)).toEqual({ accountSid, authToken: firstToken });

    const durable = await db`SELECT metadata::text AS body FROM audit_events WHERE resource_id = ${accountId}
      UNION ALL SELECT payload::text AS body FROM outbox_events WHERE aggregate_id = ${accountId}`;
    expect(durable).toHaveLength(2);
    expect(JSON.stringify(durable)).not.toContain(firstToken);
    expect(JSON.stringify(durable)).not.toContain(accountSid);
  });

  it("lists only the caller tenant and hides foreign ids as not found", async () => {
    const own = await request("GET", endpoint);
    expect(own.statusCode).toBe(200);
    expect(own.json().map((row: any) => row.id)).toEqual([accountId]);
    expect(own.headers["cache-control"]).toContain("no-store");

    const foreignList = await request("GET", endpoint, undefined, otherCookie);
    expect(foreignList.statusCode).toBe(200);
    expect(foreignList.json()).toEqual([]);
    const foreignGet = await request("GET", `${endpoint}/${accountId}`, undefined, otherCookie);
    expect(foreignGet.statusCode).toBe(404);
  });

  it("normalizes active-name uniqueness within a provider", async () => {
    const duplicate = await request("POST", endpoint, createBody("  primary twilio  "));
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error.code).toBe("TELEPHONY_PROVIDER_ACCOUNT_NAME_EXISTS");
    expect(duplicate.body).not.toContain(firstToken);
  });

  it("uses the operator-enabled phone catalogue as a creation gate", async () => {
    await db`UPDATE provider_catalog_entries SET enabled = false WHERE kind = 'phone' AND provider_key = 'twilio'`;
    try {
      const denied = await request("POST", endpoint, createBody("Disabled provider"));
      expect(denied.statusCode).toBe(409);
      expect(denied.json().error.code).toBe("TELEPHONY_PROVIDER_ACCOUNT_UNAVAILABLE");
      expect(denied.body).not.toContain(firstToken);
      expect(await db`SELECT id FROM telephony_provider_accounts WHERE name = 'Disabled provider'`).toHaveLength(0);
    } finally {
      await db`UPDATE provider_catalog_entries SET enabled = true WHERE kind = 'phone' AND provider_key = 'twilio'`;
    }
  });

  it("rotates atomically, advances exactly one version, and rejects forged version history", async () => {
    const rotated = await request("POST", `${endpoint}/${accountId}/rotate`, {
      provider: "twilio",
      credentials: { accountSid, authToken: secondToken },
    });
    expect(rotated.statusCode, rotated.body).toBe(200);
    expect(rotated.json().secretVersion).toBe(2);
    expect(rotated.body).not.toContain(firstToken);
    expect(rotated.body).not.toContain(secondToken);

    const resolver = app.get(TelephonyProviderAccountService);
    await expect(resolver.resolve(orgId, accountId, "twilio", 1)).rejects.toMatchObject({
      code: "TELEPHONY_PROVIDER_ACCOUNT_VERSION_CHANGED",
    });
    const resolved = await resolver.resolve(orgId, accountId, "twilio", 2);
    expect(resolved.credentials).toEqual({ accountSid, authToken: secondToken });

    await expect(db`UPDATE telephony_provider_accounts
      SET secret_version = secret_version + 1 WHERE id = ${accountId}`).rejects.toMatchObject({ code: "23514" });
    await expect(db`UPDATE telephony_provider_accounts
      SET secret_version = 1 WHERE id = ${accountId}`).rejects.toMatchObject({ code: "23514" });
    await expect(db`UPDATE telephony_provider_accounts
      SET secret_ciphertext = 'Zm9yZ2Vk' WHERE id = ${accountId}`).rejects.toMatchObject({ code: "23514" });
    await expect(db`UPDATE telephony_provider_accounts
      SET credential_schema_version = credential_schema_version + 1 WHERE id = ${accountId}`)
      .rejects.toMatchObject({ code: "23514" });
    const [unchanged] = await db<{ secret_version: number }[]>`
      SELECT secret_version FROM telephony_provider_accounts WHERE id = ${accountId}`;
    expect(unchanged?.secret_version).toBe(2);
  });

  it("tombstones identity while erasing the entire credential envelope", async () => {
    const response = await request("DELETE", `${endpoint}/${accountId}`);
    expect(response.statusCode, response.body).toBe(204);
    expect((await request("GET", `${endpoint}/${accountId}`)).statusCode).toBe(404);
    await expect(app.get(TelephonyProviderAccountService).resolve(orgId, accountId))
      .rejects.toMatchObject({ statusCode: 404, code: "TELEPHONY_PROVIDER_ACCOUNT_NOT_FOUND" });

    const [stored] = await db<{
      deleted_at: Date | null;
      secret_ciphertext: string | null;
      secret_iv: string | null;
      secret_tag: string | null;
      encryption_key_version: number | null;
      secret_version: number;
    }[]>`SELECT deleted_at, secret_ciphertext, secret_iv, secret_tag,
              encryption_key_version, secret_version
         FROM telephony_provider_accounts WHERE id = ${accountId}`;
    expect(stored).toMatchObject({
      secret_ciphertext: null,
      secret_iv: null,
      secret_tag: null,
      encryption_key_version: null,
      secret_version: 2,
    });
    expect(stored?.deleted_at).toBeTruthy();
    await expect(db`UPDATE telephony_provider_accounts
      SET deleted_at = NULL WHERE id = ${accountId}`).rejects.toMatchObject({ code: "23514" });

    const durable = await db`SELECT metadata::text AS body FROM audit_events WHERE resource_id = ${accountId}
      UNION ALL SELECT payload::text AS body FROM outbox_events WHERE aggregate_id = ${accountId}`;
    expect(durable).toHaveLength(6);
    expect(JSON.stringify(durable)).not.toContain(firstToken);
    expect(JSON.stringify(durable)).not.toContain(secondToken);
    expect(JSON.stringify(durable)).not.toContain(accountSid);
  });

  it("holds a Telnyx account: API key and public key encrypted together, neither ever returned", async () => {
    const telnyxKey = `KEY${"7".repeat(40)}_never_returned`;
    const der = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" });
    const publicKey = der.subarray(der.length - 32).toString("base64");
    const created = await request("POST", endpoint, {
      provider: "telnyx", name: "Primary Telnyx", credentials: { apiKey: telnyxKey, publicKey },
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json()).toMatchObject({ provider: "telnyx", name: "Primary Telnyx", secretVersion: 1, hasCredentials: true });
    expect(created.body).not.toContain(telnyxKey);
    expect(created.body).not.toContain(publicKey);
    const id = created.json().id as string;
    const durable = await db`SELECT metadata::text AS body FROM audit_events WHERE resource_id = ${id}
      UNION ALL SELECT payload::text AS body FROM outbox_events WHERE aggregate_id = ${id}`;
    expect(JSON.stringify(durable)).not.toContain(telnyxKey);

    const resolver = app.get(TelephonyProviderAccountService);
    expect((await resolver.resolve(orgId, id, "telnyx", 1)).credentials).toEqual({ apiKey: telnyxKey, publicKey });

    // A Twilio-shaped rotation cannot land on a Telnyx account, and a malformed key is refused.
    const crossed = await request("POST", `${endpoint}/${id}/rotate`, { provider: "twilio", credentials: { accountSid, authToken: secondToken } });
    expect(crossed.statusCode).toBeGreaterThanOrEqual(400);
    const malformed = await request("POST", endpoint, {
      provider: "telnyx", name: "Bad Telnyx", credentials: { apiKey: telnyxKey, publicKey: "not-a-key" },
    });
    expect(malformed.statusCode).toBe(422);
    expect(malformed.body).not.toContain(telnyxKey);

    const rotatedKey = `KEY${"8".repeat(40)}_rotated`;
    const rotated = await request("POST", `${endpoint}/${id}/rotate`, { provider: "telnyx", credentials: { apiKey: rotatedKey, publicKey } });
    expect(rotated.statusCode, rotated.body).toBe(200);
    expect(rotated.json().secretVersion).toBe(2);
    expect((await resolver.resolve(orgId, id, "telnyx", 2)).credentials).toEqual({ apiKey: rotatedKey, publicKey });
  });

  it("holds an Asterisk connection: both digests encrypted, never returned, and an inward host refused", async () => {
    const pbx = {
      host: "8.8.4.4", port: 5061, transport: "tls", signallingAddresses: ["203.0.114.10"],
      inboundUsername: "acalys-in", inboundPassword: "Inbound-Passw0rd-never-returned",
      outboundUsername: "acalys-out", outboundPassword: "Outbound-Passw0rd-never-returned",
    };
    const created = await request("POST", endpoint, { provider: "asterisk", name: "Office PBX", credentials: pbx });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json()).toMatchObject({ provider: "asterisk", secretVersion: 1, hasCredentials: true });
    expect(created.body).not.toContain(pbx.inboundPassword);
    expect(created.body).not.toContain(pbx.outboundPassword);
    const id = created.json().id as string;
    const durable = await db`SELECT metadata::text AS body FROM audit_events WHERE resource_id = ${id}
      UNION ALL SELECT payload::text AS body FROM outbox_events WHERE aggregate_id = ${id}`;
    expect(JSON.stringify(durable)).not.toContain(pbx.inboundPassword);
    expect(JSON.stringify(durable)).not.toContain(pbx.outboundPassword);
    expect((await app.get(TelephonyProviderAccountService).resolve(orgId, id, "asterisk", 1)).credentials).toEqual(pbx);

    const inward = await request("POST", endpoint, {
      provider: "asterisk", name: "Inward PBX", credentials: { ...pbx, host: "10.0.0.5" },
    });
    expect(inward.statusCode).toBe(422);
    expect(inward.body).not.toContain(pbx.inboundPassword);
  });

  it("holds a Cloudonix account: domain and API key, the key never returned", async () => {
    const cloudonix = { domain: "acme.cloudonix.net", apiKey: "cloudonix-api-key-never-returned" };
    const created = await request("POST", endpoint, { provider: "cloudonix", name: "Cloudonix", credentials: cloudonix });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json()).toMatchObject({ provider: "cloudonix", secretVersion: 1, hasCredentials: true });
    expect(created.body).not.toContain(cloudonix.apiKey);
    const id = created.json().id as string;
    const durable = await db`SELECT metadata::text AS body FROM audit_events WHERE resource_id = ${id}
      UNION ALL SELECT payload::text AS body FROM outbox_events WHERE aggregate_id = ${id}`;
    expect(JSON.stringify(durable)).not.toContain(cloudonix.apiKey);
    const resolver = app.get(TelephonyProviderAccountService);
    expect((await resolver.resolve(orgId, id, "cloudonix", 1)).credentials).toEqual(cloudonix);
    const rotated = await request("POST", `${endpoint}/${id}/rotate`, {
      provider: "cloudonix", credentials: { ...cloudonix, apiKey: "cloudonix-api-key-rotated" },
    });
    expect(rotated.statusCode, rotated.body).toBe(200);
    expect(rotated.json().secretVersion).toBe(2);
  });

  it("holds a Vonage account: API pair, signature secret and SIP trunk credential, none ever returned", async () => {
    const vonage = {
      apiKey: "a1b2c3d4",
      apiSecret: "Vonage-api-secret-never-returned",
      signatureSecret: "vonage-signature-secret-never-returned",
      sipTrunk: { domain: "acme-voice", region: "us", username: "acme.trunk", password: "Vonage-Trunk-Passw0rd-never-returned" },
    };
    const secrets = [vonage.apiSecret, vonage.signatureSecret, vonage.sipTrunk.password];
    const created = await request("POST", endpoint, { provider: "vonage", name: "Vonage", credentials: vonage });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json()).toMatchObject({ provider: "vonage", secretVersion: 1, hasCredentials: true });
    for (const secret of secrets) expect(created.body).not.toContain(secret);
    const id = created.json().id as string;
    const durable = await db`SELECT metadata::text AS body FROM audit_events WHERE resource_id = ${id}
      UNION ALL SELECT payload::text AS body FROM outbox_events WHERE aggregate_id = ${id}`;
    for (const secret of secrets) expect(JSON.stringify(durable)).not.toContain(secret);
    const resolver = app.get(TelephonyProviderAccountService);
    expect((await resolver.resolve(orgId, id, "vonage", 1)).credentials).toEqual(vonage);
    const rotated = await request("POST", `${endpoint}/${id}/rotate`, {
      provider: "vonage", credentials: { ...vonage, apiSecret: "Vonage-api-secret-rotated-x" },
    });
    expect(rotated.statusCode, rotated.body).toBe(200);
    expect(rotated.json().secretVersion).toBe(2);
    const inward = await request("POST", endpoint, {
      provider: "vonage", name: "Bad trunk", credentials: { ...vonage, sipTrunk: { ...vonage.sipTrunk, domain: "evil.example.com" } },
    });
    expect(inward.statusCode).toBe(422);
    expect(inward.body).not.toContain(vonage.sipTrunk.password);
  });

  it("holds an Exotel account: SID, key, token and cluster together, key and token never returned", async () => {
    const exotel = {
      accountSid: "acmeindia1",
      apiKey: "exotel-api-key-never-returned",
      apiToken: "exotel-api-token-never-returned",
      region: "mumbai",
    };
    const created = await request("POST", endpoint, { provider: "exotel", name: "Exotel India", credentials: exotel });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json()).toMatchObject({ provider: "exotel", name: "Exotel India", secretVersion: 1, hasCredentials: true });
    expect(created.body).not.toContain(exotel.apiKey);
    expect(created.body).not.toContain(exotel.apiToken);
    const id = created.json().id as string;
    const durable = await db`SELECT metadata::text AS body FROM audit_events WHERE resource_id = ${id}
      UNION ALL SELECT payload::text AS body FROM outbox_events WHERE aggregate_id = ${id}`;
    expect(JSON.stringify(durable)).not.toContain(exotel.apiKey);
    expect(JSON.stringify(durable)).not.toContain(exotel.apiToken);

    const resolver = app.get(TelephonyProviderAccountService);
    expect((await resolver.resolve(orgId, id, "exotel", 1)).credentials).toEqual(exotel);

    // Twilio's document also names an accountSid; it can never rotate onto an Exotel account.
    const crossed = await request("POST", `${endpoint}/${id}/rotate`, { provider: "twilio", credentials: { accountSid, authToken: secondToken } });
    expect(crossed.statusCode).toBeGreaterThanOrEqual(400);
    const noRegion = await request("POST", endpoint, {
      provider: "exotel", name: "Exotel No Region", credentials: { ...exotel, region: undefined },
    });
    expect(noRegion.statusCode).toBe(422);
    expect(noRegion.body).not.toContain(exotel.apiToken);

    const rotated = await request("POST", `${endpoint}/${id}/rotate`, {
      provider: "exotel", credentials: { ...exotel, apiToken: "exotel-api-token-rotated" },
    });
    expect(rotated.statusCode, rotated.body).toBe(200);
    expect(rotated.json().secretVersion).toBe(2);
    expect((await resolver.resolve(orgId, id, "exotel", 2)).credentials).toEqual({ ...exotel, apiToken: "exotel-api-token-rotated" });
  });

  it("puts the account's blocked releases back to work when its credentials are replaced", async () => {
    const releaseSid = `AC${"c".repeat(32)}`;
    const created = await request("POST", endpoint, {
      provider: "twilio", name: "Release Twilio", credentials: { accountSid: releaseSid, authToken: firstToken },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id as string;
    const blocked = "pn_releaseblocked1";
    const healthy = "pn_releasehealthy1";
    await db`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status,
                                 telephony_provider_account_id, deleted_at, deletion_requested_at,
                                 release_failure_code, release_failure_retryable)
      VALUES (${blocked}, ${orgId}, 'twilio', '+14155553001', 'Old line', 'requires_setup', ${id},
              clock_timestamp(), clock_timestamp(), 'carrier_release_permission_denied', false),
             (${healthy}, ${orgId}, 'twilio', '+14155553002', 'Live line', 'requires_setup', ${id},
              NULL, NULL, NULL, NULL)
    `;
    await db`INSERT INTO durable_jobs (id, org_id, kind, payload, state, max_attempts, completed_at, created_at)
             VALUES ('job_releasedead1', ${orgId}, 'telephony.number.deprovision',
                     ${db.json({ phoneNumberId: blocked })}, 'dead_letter', 100, clock_timestamp(),
                     clock_timestamp() - interval '1 hour')`;
    const before = await db<{ lifecycle: string }[]>`SELECT lifecycle FROM phone_numbers WHERE id = ${blocked}`;
    expect(before[0]!.lifecycle).toBe("release_blocked");

    const rotated = await request("POST", `${endpoint}/${id}/rotate`, {
      provider: "twilio", credentials: { accountSid: releaseSid, authToken: secondToken },
    });
    expect(rotated.statusCode, rotated.body).toBe(200);

    const rows = await db<{ id: string; lifecycle: string; release_failure_code: string | null }[]>`
      SELECT id, lifecycle, release_failure_code FROM phone_numbers WHERE id IN (${blocked}, ${healthy}) ORDER BY id`;
    expect(rows).toEqual([
      { id: blocked, lifecycle: "releasing", release_failure_code: null },
      { id: healthy, lifecycle: "connecting", release_failure_code: null },
    ]);
    const jobs = await db<{ state: string }[]>`
      SELECT state FROM durable_jobs WHERE kind = 'telephony.number.deprovision'
         AND payload->>'phoneNumberId' = ${blocked} ORDER BY created_at`;
    expect(jobs.map((job) => job.state)).toEqual(["dead_letter", "pending"]);

    // A second replacement while that attempt is queued queues nothing more.
    const again = await request("POST", `${endpoint}/${id}/rotate`, {
      provider: "twilio", credentials: { accountSid: releaseSid, authToken: firstToken },
    });
    expect(again.statusCode, again.body).toBe(200);
    const after = await db<{ count: number }[]>`
      SELECT count(*)::int AS count FROM durable_jobs WHERE kind = 'telephony.number.deprovision'
         AND payload->>'phoneNumberId' = ${blocked}`;
    expect(after[0]!.count).toBe(2);
  });
});
