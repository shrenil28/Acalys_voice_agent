import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { signup } from "../helpers/files-kb-fixtures.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { credentialAad } from "../../src/modules/credentials/credential.service.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { LiveKitSipBindingService } from "../../src/modules/telephony/livekit-sip-binding.service.js";
import { OutboundDialService } from "../../src/modules/telephony/outbound/outbound-dial.service.js";
import { TelephonyProvisioningService } from "../../src/modules/telephony/telephony-provisioning.service.js";

/** Indian PSTN media is carried only by a LiveKit project that says it is in India. */
describe.sequential("India media anchoring", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let orgId: string;
  let cookie: string;
  let credentialId: string;
  let provisioning: TelephonyProvisioningService;
  const accountId = "telacct_india";
  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);

  async function setProject(config: Record<string, string> | null): Promise<void> {
    await sql`DELETE FROM organization_credentials WHERE org_id = ${orgId} AND provider_key = 'livekit'`;
    if (config === null) return;
    credentialId = `cred_lkindia${Math.random().toString(36).slice(2, 8)}`;
    const sealed = app.get(EncryptionService).encrypt("s3cret-value", credentialAad(orgId, credentialId));
    await sql`
      INSERT INTO organization_credentials (
        id, org_id, family, provider_key, kind, name, normalized_name, is_default, provider_config,
        client_secret_ciphertext, client_secret_iv, client_secret_tag, key_version, secret_version, verification_status
      ) VALUES (${credentialId}, ${orgId}, 'provider', 'livekit', 'api_key', ${credentialId}, ${credentialId}, true,
                ${sql.json({ url: "wss://acme.livekit.cloud", apiKey: "APIkey123", ...config })},
                ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion}, 1, 'unverified')`;
  }
  const numberRow = async (id: string) => (await sql<Array<Record<string, any>>>`SELECT * FROM phone_numbers WHERE id = ${id}`)[0]!;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });
    provisioning = app.get(TelephonyProvisioningService);
    const owner = await signup(app, "india@example.test", "India Org");
    cookie = owner.cookie;
    orgId = owner.body.organization.id;
    const sealed = app.get(EncryptionService).encrypt(
      JSON.stringify({ apiKey: "a1b2c3d4", apiSecret: "Vonage-api-secret-fixture", signatureSecret: "vonage-signature-secret-fixture-0123" }),
      telephonyProviderAccountSecretAad(orgId, accountId),
    );
    await sql`
      INSERT INTO telephony_provider_accounts (id, org_id, provider_key, name, normalized_name, secret_ciphertext, secret_iv, secret_tag, encryption_key_version)
      VALUES (${accountId}, ${orgId}, 'vonage', 'Vonage', 'vonage', ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})`;
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, telephony_provider_account_id)
      VALUES ('pn_in', ${orgId}, 'vonage', '+918012345678', 'India line', 'requires_setup', ${accountId}),
             ('pn_us', ${orgId}, 'vonage', '+14155550100', 'US line', 'requires_setup', ${accountId})`;
    // The SIP half is not under test: it is stopped where it would start, so "not refused" is visible.
    const bindings = app.get(LiveKitSipBindingService) as unknown as Record<string, unknown>;
    bindings.ensureForOrganization = async () => { throw new Error("sip half reached"); };
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("refuses an Indian number on a project in another region, before the SIP half, and tells the number why", async () => {
    await setProject({ region: "us" });
    const outcome = await provisioning.provisionNumber(orgId, "pn_in");
    expect(outcome).toEqual({ phoneNumberId: "pn_in", sip: "absent", carrier: "absent", ready: false, code: "media_region_not_india", retryable: false });
    expect(await numberRow("pn_in")).toMatchObject({ carrier_provisioning_status: "requires_setup", carrier_failure_code: "media_region_not_india" });
    const shown = await inject({ method: "GET", url: "/dashboard/v1/phone-numbers/pn_in", headers: { cookie } });
    expect(shown.json().telephony).toMatchObject({ status: "requires_setup", failureCode: "media_region_not_india" });
  });

  it("does not treat an unstated region as India, and leaves every other number alone", async () => {
    await setProject({});
    expect((await provisioning.provisionNumber(orgId, "pn_in")).code).toBe("media_region_not_india");
    // A US number is not the rule's business: it goes on to the SIP half (which this test stops).
    const us = await provisioning.provisionNumber(orgId, "pn_us");
    expect(us.code).not.toBe("media_region_not_india");
    expect(us.sip).toBe("failed");
  });

  it("lets an Indian number through a project in India, including the deployment's own", async () => {
    await setProject({ region: "in" });
    expect((await provisioning.provisionNumber(orgId, "pn_in")).code).not.toBe("media_region_not_india");
    await setProject(null);
    // The test deployment's platform project is declared Indian.
    expect((await provisioning.provisionNumber(orgId, "pn_in")).code).not.toBe("media_region_not_india");
  });

  it("refuses an outbound call to or from an Indian number on a project outside India, on the project the session froze", async () => {
    const dials = app.get(OutboundDialService);
    await setProject({ region: "eu" });
    const frozen = { providerServerUrl: "wss://acme.livekit.cloud", providerProjectSource: "organization" as const, providerCredentialId: credentialId };
    await expect(dials.assertIndiaMediaAnchoring(orgId, frozen, ["+918012345678", "+14155550100"]))
      .rejects.toMatchObject({ code: "OUTBOUND_INDIA_MEDIA_REGION", statusCode: 422 });
    await expect(dials.assertIndiaMediaAnchoring(orgId, frozen, ["+14155550100", "+918012345678"])).rejects.toMatchObject({ statusCode: 422 });
    // Nothing Indian, nothing to say; and a project in India carries Indian calls.
    await expect(dials.assertIndiaMediaAnchoring(orgId, frozen, ["+14155550100", "+447700900000"])).resolves.toBeUndefined();
    await sql`UPDATE organization_credentials SET provider_config = provider_config || '{"region":"in"}'::jsonb WHERE id = ${credentialId}`;
    await expect(dials.assertIndiaMediaAnchoring(orgId, frozen, ["+918012345678", "+14155550100"])).resolves.toBeUndefined();
    // A project that cannot be resolved is not assumed Indian.
    await expect(dials.assertIndiaMediaAnchoring(orgId, { ...frozen, providerCredentialId: "cred_gone" }, ["+918012345678"]))
      .rejects.toMatchObject({ code: "OUTBOUND_INDIA_MEDIA_REGION" });
  });

  it("accepts a region only from the closed list when a LiveKit credential is saved", async () => {
    const save = (region: string | undefined) => inject({
      method: "POST", url: "/dashboard/v1/credentials", headers: { cookie },
      payload: {
        kind: "api_key", providerKey: "livekit", name: `Project ${region ?? "none"} ${Math.random().toString(36).slice(2, 6)}`, apiKey: "s3cret-value-long-enough",
        providerConfig: { url: "wss://acme.livekit.cloud", apiKey: "APIkey123", ...(region === undefined ? {} : { region }) }, isDefault: false,
      },
    });
    const invalid = await save("moon");
    expect(invalid.statusCode, invalid.body).toBe(422);
    expect(invalid.json().error.code).toBe("LIVEKIT_MEDIA_REGION_INVALID");
    expect((await save("in")).statusCode).toBe(201);
    expect((await save(undefined)).statusCode).toBe(201);
  });
});
