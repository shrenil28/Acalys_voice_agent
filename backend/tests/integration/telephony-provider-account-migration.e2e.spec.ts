import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { signup } from "../helpers/files-kb-fixtures.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { phoneNumberSecretAad } from "../../src/modules/phone-numbers/phone-number-secret.js";
import { CarrierWebhookService } from "../../src/modules/calls/inbound/carrier-webhook.service.js";
import { twilioSignatureBase } from "../../src/modules/calls/inbound/twilio-inbound.adapter.js";
import { CarrierNumberProvisioningService } from "../../src/modules/telephony/carrier-number-provisioning.service.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { TelephonyProviderAccountMigrationService } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-migration.service.js";

const SID = `AC${"1".repeat(32)}`;
const TOKEN_X = "legacy-token-x-never-logged";
const TOKEN_Y = "legacy-token-y-never-logged";
const TOKEN_ROTATED = "rotated-token-never-logged";
const TOKEN_FRESH = "fresh-token-never-logged";
const ACCOUNTS = "/dashboard/v1/telephony/provider-accounts";
const NUMBERS = "/dashboard/v1/phone-numbers";

describe.sequential("migrating per-number carrier credentials onto provider accounts", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let encryption: EncryptionService;
  let migration: TelephonyProviderAccountMigrationService;
  let cookie: string;
  let otherCookie: string;
  let orgId: string;
  let otherOrgId: string;
  let primaryAccountId: string;
  const ids = {
    sharedA: "pn_mig_shared_a",
    sharedB: "pn_mig_shared_b",
    otherToken: "pn_mig_other_token",
    tearingDown: "pn_mig_teardown",
    telnyx: "pn_mig_telnyx",
    unreadable: "pn_mig_unreadable",
    foreign: "pn_mig_foreign",
  };

  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);

  async function insertLegacy(input: {
    id: string; org: string; number: string; plaintext: string;
    provider?: string; deleted?: boolean;
  }) {
    const sealed = encryption.encrypt(input.plaintext, phoneNumberSecretAad(input.org, input.id));
    await sql`
      INSERT INTO phone_numbers (
        id, org_id, provider, number, name, registration_status,
        provider_secret_ciphertext, provider_secret_iv, provider_secret_tag, provider_secret_key_version,
        deleted_at, deletion_requested_at
      ) VALUES (
        ${input.id}, ${input.org}, ${input.provider ?? "twilio"}, ${input.number}, 'Legacy line', 'requires_setup',
        ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion},
        ${input.deleted ? sql`clock_timestamp()` : null}, ${input.deleted ? sql`clock_timestamp()` : null}
      )
    `;
  }

  const twilio = (token: string) => JSON.stringify({ accountSid: SID, authToken: token });

  async function authenticate(phoneNumberId: string, token: string, accountSid = SID) {
    const routePath = `/carrier/twilio/voice/${phoneNumberId}`;
    const params = {
      CallSid: `CA${Math.random().toString(16).slice(2).padEnd(32, "0").slice(0, 32)}`,
      To: "+14155552001",
      From: "+14155559999",
      AccountSid: accountSid,
    };
    const webhooks = app.get(CarrierWebhookService);
    // Signed against the deployment's own canonical URL, exactly as Twilio would.
    const signature = createHmac("sha1", token)
      .update(Buffer.from(twilioSignatureBase(webhooks.canonicalUrl(routePath), params), "utf8"))
      .digest("base64");
    return (await webhooks.authenticate({
      provider: "twilio",
      eventKind: "inbound_call",
      phoneNumberId,
      routePath,
      signature,
      params,
    })).kind;
  }

  async function row(id: string) {
    const [found] = await sql<Array<Record<string, any>>>`SELECT * FROM phone_numbers WHERE id = ${id}`;
    return found!;
  }

  async function accountCredentials(accountId: string, org: string) {
    const [account] = await sql<Array<Record<string, any>>>`
      SELECT * FROM telephony_provider_accounts WHERE id = ${accountId}`;
    return JSON.parse(encryption.decrypt({
      ciphertext: account!.secret_ciphertext,
      iv: account!.secret_iv,
      tag: account!.secret_tag,
      keyVersion: account!.encryption_key_version,
    }, telephonyProviderAccountSecretAad(org, accountId)));
  }

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 5, prepare: false });
    encryption = app.get(EncryptionService);
    migration = app.get(TelephonyProviderAccountMigrationService);

    const owner = await signup(app, "account-migration-1@example.test", "Account Migration One");
    cookie = owner.cookie;
    orgId = owner.body.organization.id;
    const other = await signup(app, "account-migration-2@example.test", "Account Migration Two");
    otherCookie = other.cookie;
    otherOrgId = other.body.organization.id;

    // An account the customer already created holding exactly the shared legacy credentials.
    const primary = await inject({
      method: "POST", url: ACCOUNTS, headers: { cookie },
      payload: { provider: "twilio", name: "Primary", credentials: { accountSid: SID, authToken: TOKEN_X } },
    });
    expect(primary.statusCode, primary.body).toBe(201);
    primaryAccountId = primary.json().id;

    await insertLegacy({ id: ids.sharedA, org: orgId, number: "+14155552001", plaintext: twilio(TOKEN_X) });
    await insertLegacy({ id: ids.sharedB, org: orgId, number: "+14155552002", plaintext: twilio(TOKEN_X) });
    // Same carrier account, different token: a different authority today, so never merged.
    await insertLegacy({ id: ids.otherToken, org: orgId, number: "+14155552003", plaintext: twilio(TOKEN_Y) });
    await insertLegacy({
      id: ids.tearingDown, org: orgId, number: "+14155552004", plaintext: twilio(TOKEN_X), deleted: true,
    });
    await insertLegacy({
      id: ids.telnyx, org: orgId, number: "+14155552005", provider: "telnyx",
      plaintext: JSON.stringify({ apiKey: "historical-telnyx-key" }),
    });
    await insertLegacy({ id: ids.unreadable, org: orgId, number: "+14155552006", plaintext: "not-json" });
    // Identical credentials in another tenant must never resolve to this tenant's account.
    await insertLegacy({ id: ids.foreign, org: otherOrgId, number: "+14155552001", plaintext: twilio(TOKEN_X) });
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
    await app?.close();
  });

  it("reports what is migratable without decrypting anything", async () => {
    expect(await migration.preflight(orgId)).toEqual({
      migratable: 4, awaitingTeardown: 1, unsupportedProvider: 1, linked: 0,
    });
    // Legacy envelopes authenticate before migration, exactly as they always have.
    expect(await authenticate(ids.sharedA, TOKEN_X)).toBe("authenticated");
  });

  it("adopts exact-match accounts per tenant and swaps each number's source atomically", async () => {
    const summary = await migration.migrateAll({ batchSize: 2 });
    expect(summary).toEqual({
      scanned: 5,
      migrated: 4,
      accountsCreated: 2,
      accountsReused: 2,
      skipped: { no_longer_eligible: 0, credentials_unreadable: 1, credentials_incompatible: 0 },
    });

    for (const id of [ids.sharedA, ids.sharedB]) {
      expect(await row(id)).toMatchObject({
        telephony_provider_account_id: primaryAccountId,
        provider_secret_ciphertext: null,
        provider_secret_iv: null,
        provider_secret_tag: null,
        provider_secret_key_version: null,
      });
    }
    const otherToken = await row(ids.otherToken);
    expect(otherToken.telephony_provider_account_id).not.toBe(primaryAccountId);
    expect(await accountCredentials(otherToken.telephony_provider_account_id, orgId))
      .toEqual({ accountSid: SID, authToken: TOKEN_Y });
    const [created] = await sql`SELECT name, created_by_user_id FROM telephony_provider_accounts
                                 WHERE id = ${otherToken.telephony_provider_account_id}`;
    expect(created).toEqual({ name: "Twilio account", created_by_user_id: null });

    const foreign = await row(ids.foreign);
    const [foreignAccount] = await sql`SELECT org_id FROM telephony_provider_accounts
                                        WHERE id = ${foreign.telephony_provider_account_id}`;
    expect(foreignAccount!.org_id).toBe(otherOrgId);

    // Teardown, unsupported and unreadable rows keep exactly what they had.
    for (const id of [ids.tearingDown, ids.telnyx, ids.unreadable]) {
      expect(await row(id)).toMatchObject({ telephony_provider_account_id: null });
      expect((await row(id)).provider_secret_ciphertext).toBeTruthy();
    }

    const durable = await sql`
      SELECT metadata::text AS body FROM audit_events WHERE action = 'phone_number.provider_account_adopted'
      UNION ALL
      SELECT payload::text AS body FROM outbox_events WHERE event_type = 'phone_number.provider_account_adopted'`;
    expect(durable).toHaveLength(8);
    for (const secret of [TOKEN_X, TOKEN_Y, SID]) expect(JSON.stringify(durable)).not.toContain(secret);
  });

  it("is idempotent and reports what still needs the legacy read path", async () => {
    const again = await migration.migrateAll();
    expect(again).toMatchObject({ scanned: 1, migrated: 0, skipped: { credentials_unreadable: 1 } });
    expect(await migration.preflight(orgId)).toEqual({
      migratable: 1, awaitingTeardown: 1, unsupportedProvider: 1, linked: 3,
    });
    expect(await migration.migrateOne(ids.sharedA)).toEqual({
      kind: "skipped", phoneNumberId: ids.sharedA, reason: "no_longer_eligible",
    });
  });

  it("authenticates carrier webhooks through the account, following its rotation", async () => {
    expect(await authenticate(ids.sharedA, TOKEN_X)).toBe("authenticated");
    expect(await authenticate(ids.sharedA, TOKEN_X, `AC${"2".repeat(32)}`)).toBe("rejected");

    const rotated = await inject({
      method: "POST", url: `${ACCOUNTS}/${primaryAccountId}/rotate`, headers: { cookie },
      payload: { provider: "twilio", credentials: { accountSid: SID, authToken: TOKEN_ROTATED } },
    });
    expect(rotated.statusCode, rotated.body).toBe(200);
    // One rotation re-keys every number on the account; no per-number copy is left behind.
    for (const id of [ids.sharedA, ids.sharedB]) {
      expect(await authenticate(id, TOKEN_X)).toBe("rejected");
      expect(await authenticate(id, TOKEN_ROTATED)).toBe("authenticated");
    }
    // The teardown row still authenticates nothing (deleted), and its envelope is untouched.
    expect(await authenticate(ids.tearingDown, TOKEN_X)).toBe("rejected");
    expect(await authenticate(ids.unreadable, TOKEN_X)).toBe("rejected");
  });

  it("provisions the carrier with the account's current credentials", async () => {
    const carriers = app.get(CarrierNumberProvisioningService);
    const original = carriers.admins;
    const seen: Array<{ accountSid: string; authToken: string }> = [];
    carriers.admins = ({ credentials }) => {
      seen.push(credentials);
      return { observe: async () => null, apply: async () => undefined } as any;
    };
    try {
      expect(await carriers.provision(orgId, ids.sharedB)).toMatchObject({ kind: "failed", code: "carrier_number_absent" });
      expect(seen).toEqual([{ accountSid: SID, authToken: TOKEN_ROTATED }]);
      expect(await carriers.provision(orgId, ids.unreadable)).toMatchObject({
        kind: "failed", code: "carrier_credentials_undecryptable",
      });
      expect(seen).toHaveLength(1);
    } finally {
      carriers.admins = original;
    }
  });

  it("registers new numbers against accounts instead of copying credentials", async () => {
    const register = (payload: Record<string, unknown>, selected = cookie) => inject({
      method: "POST", url: NUMBERS,
      headers: { cookie: selected, "idempotency-key": crypto.randomUUID() },
      payload: { provider: "twilio", label: "New line", ...payload },
    });

    const reused = await register({ number: "+14155552101", accountSid: SID, authToken: TOKEN_ROTATED });
    expect(reused.statusCode, reused.body).toBe(201);
    expect(reused.json()).toMatchObject({ providerAccountId: primaryAccountId, hasProviderCredentials: true });

    const referenced = await register({ number: "+14155552102", providerAccountId: primaryAccountId });
    expect(referenced.statusCode, referenced.body).toBe(201);
    expect(referenced.json().providerAccountId).toBe(primaryAccountId);

    const fresh = await register({ number: "+14155552103", accountSid: SID, authToken: TOKEN_FRESH });
    expect(fresh.statusCode, fresh.body).toBe(201);
    const [freshAccount] = await sql`SELECT name FROM telephony_provider_accounts WHERE id = ${fresh.json().providerAccountId}`;
    expect(freshAccount!.name).toBe("Twilio account 2");
    expect(fresh.body).not.toContain(TOKEN_FRESH);

    // Another tenant's account id is indistinguishable from one that does not exist.
    const foreign = await register({ number: "+14155552104", providerAccountId: primaryAccountId }, otherCookie);
    expect(foreign.statusCode).toBe(404);
    expect((await register({ number: "+14155552105", providerAccountId: "telacct_missing" })).statusCode).toBe(404);
    const both = await register({
      number: "+14155552106", providerAccountId: primaryAccountId, accountSid: SID, authToken: TOKEN_ROTATED,
    });
    expect(both.statusCode).toBe(422);

    const [stored] = await sql`SELECT count(*)::int AS legacy FROM phone_numbers
                                WHERE id IN (${reused.json().id}, ${referenced.json().id}, ${fresh.json().id})
                                  AND provider_secret_ciphertext IS NOT NULL`;
    expect(stored!.legacy).toBe(0);
  });

  it("refuses account deletion until every referencing number has finished teardown", async () => {
    const [only] = await sql<Array<{ id: string; telephony_provider_account_id: string }>>`
      SELECT id, telephony_provider_account_id FROM phone_numbers WHERE number = '+14155552103'`;
    const accountUrl = `${ACCOUNTS}/${only!.telephony_provider_account_id}`;
    expect((await inject({ method: "DELETE", url: accountUrl, headers: { cookie } })).statusCode).toBe(409);

    const deleted = await inject({
      method: "DELETE", url: `${NUMBERS}/${only!.id}`, headers: { cookie, "if-match": '"1"' },
    });
    expect(deleted.statusCode, deleted.body).toBe(204);
    // Still awaiting teardown: the account is the only authority able to clear the carrier.
    const blocked = await inject({ method: "DELETE", url: accountUrl, headers: { cookie } });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe("TELEPHONY_PROVIDER_ACCOUNT_IN_USE");
    await expect(sql`UPDATE telephony_provider_accounts
      SET deleted_at = clock_timestamp(), secret_ciphertext = NULL, secret_iv = NULL,
          secret_tag = NULL, encryption_key_version = NULL
      WHERE id = ${only!.telephony_provider_account_id}`).rejects.toMatchObject({ code: "23503" });

    await sql`UPDATE phone_numbers SET deprovisioned_at = clock_timestamp() WHERE id = ${only!.id}`;
    expect((await inject({ method: "DELETE", url: accountUrl, headers: { cookie } })).statusCode).toBe(204);
    // The tombstoned number keeps its provenance.
    expect((await row(only!.id)).telephony_provider_account_id).toBe(only!.telephony_provider_account_id);
  });

  it("enforces one credential source, an immutable link, and tenant/provider agreement in the database", async () => {
    const [foreignAccount] = await sql`SELECT telephony_provider_account_id AS id FROM phone_numbers WHERE id = ${ids.foreign}`;
    const otherAccount = (await row(ids.otherToken)).telephony_provider_account_id;
    const legacy = await row(ids.unreadable);

    await expect(sql`UPDATE phone_numbers SET telephony_provider_account_id = ${otherAccount}
                     WHERE id = ${ids.sharedA}`).rejects.toMatchObject({ code: "23514" });
    await expect(sql`UPDATE phone_numbers SET telephony_provider_account_id = NULL
                     WHERE id = ${ids.sharedA}`).rejects.toMatchObject({ code: "23514" });
    // Keeping the legacy envelope alongside the link would leave a stale second source.
    await expect(sql`UPDATE phone_numbers SET telephony_provider_account_id = ${otherAccount}
                     WHERE id = ${ids.unreadable}`).rejects.toMatchObject({ code: "23514" });
    await expect(sql`UPDATE phone_numbers
                        SET provider_secret_ciphertext = ${legacy.provider_secret_ciphertext},
                            provider_secret_iv = ${legacy.provider_secret_iv},
                            provider_secret_tag = ${legacy.provider_secret_tag},
                            provider_secret_key_version = ${legacy.provider_secret_key_version}
                      WHERE id = ${ids.sharedA}`).rejects.toMatchObject({ code: "23514" });

    const swap = (id: string, accountId: string) => sql`
      UPDATE phone_numbers
         SET telephony_provider_account_id = ${accountId}, provider_secret_ciphertext = NULL,
             provider_secret_iv = NULL, provider_secret_tag = NULL, provider_secret_key_version = NULL
       WHERE id = ${id}`;
    // Another tenant's account, a different provider, and a number mid-teardown are all refused.
    await expect(swap(ids.unreadable, foreignAccount!.id)).rejects.toMatchObject({ code: "23503" });
    await expect(swap(ids.telnyx, otherAccount)).rejects.toMatchObject({ code: "23503" });
    await expect(swap(ids.tearingDown, otherAccount)).rejects.toMatchObject({ code: "23514" });
  });

  it("still lets an organization delete cascade through linked numbers and their accounts", async () => {
    const [before] = await sql`SELECT count(*)::int AS n FROM telephony_provider_accounts WHERE org_id = ${otherOrgId}`;
    expect(before!.n).toBeGreaterThan(0);
    await sql`DELETE FROM organizations WHERE id = ${otherOrgId}`;
    const [after] = await sql`
      SELECT (SELECT count(*) FROM telephony_provider_accounts WHERE org_id = ${otherOrgId})::int
           + (SELECT count(*) FROM phone_numbers WHERE org_id = ${otherOrgId})::int AS n`;
    expect(after!.n).toBe(0);
  });
});
