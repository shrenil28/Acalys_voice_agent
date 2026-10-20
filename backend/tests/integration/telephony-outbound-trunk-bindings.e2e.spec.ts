import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { signup } from "../helpers/files-kb-fixtures.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { outboundTrunkSecretAad } from "../../src/modules/telephony/outbound/outbound-trunk-aad.js";
import {
  carrierTerminationDomain,
  desiredOutboundTrunkSpec,
  newOutboundSipPassword,
  outboundTrunkSpecRevision,
} from "../../src/modules/telephony/outbound/outbound-trunk-spec.js";

describe.sequential("outbound trunk bindings as durable truth", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let encryption: EncryptionService;
  let orgId: string;
  let otherOrgId: string;
  let accountId: string;
  let otherAccountId: string;
  let sequence = 0;

  async function insertAccount(org: string, id: string): Promise<void> {
    const sealed = encryption.encrypt(
      JSON.stringify({ accountSid: `AC${"d".repeat(32)}`, authToken: "carrier-token" }),
      telephonyProviderAccountSecretAad(org, id),
    );
    await sql`
      INSERT INTO telephony_provider_accounts (
        id, org_id, provider_key, name, normalized_name,
        secret_ciphertext, secret_iv, secret_tag, encryption_key_version
      ) VALUES (
        ${id}, ${org}, 'twilio', ${id}, ${id},
        ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion}
      )
    `;
  }

  async function insertBinding(overrides: { org?: string; account?: string; serverUrl?: string } = {}) {
    sequence += 1;
    const id = `lkout_fixture_${sequence}_${Date.now()}`;
    const org = overrides.org ?? orgId;
    const sealed = encryption.encrypt(newOutboundSipPassword(), outboundTrunkSecretAad(org, id));
    const revision = outboundTrunkSpecRevision(desiredOutboundTrunkSpec({
      bindingId: id, provider: "twilio", callerNumbers: ["+14155550101"], secretGeneration: 1,
    }));
    await sql`
      INSERT INTO telephony_outbound_trunk_bindings (
        id, org_id, provider_key, telephony_provider_account_id,
        project_source, project_credential_id, project_server_url, carrier_domain_name,
        sip_password_ciphertext, sip_password_iv, sip_password_tag, sip_password_key_version,
        desired_revision
      ) VALUES (
        ${id}, ${org}, 'twilio', ${overrides.account ?? accountId},
        'platform', NULL, ${overrides.serverUrl ?? `wss://project-${id}.livekit.test`}, ${carrierTerminationDomain(id)},
        ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion},
        ${revision}
      )
    `;
    return { id, revision };
  }

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 4, prepare: false });
    encryption = app.get(EncryptionService);
    orgId = (await signup(app, "outbound-trunk-1@example.test", "Outbound Trunk One")).body.organization.id;
    otherOrgId = (await signup(app, "outbound-trunk-2@example.test", "Outbound Trunk Two")).body.organization.id;
    accountId = "telacct_outbound_1";
    otherAccountId = "telacct_outbound_2";
    await insertAccount(orgId, accountId);
    await insertAccount(otherOrgId, otherAccountId);
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
    await app?.close();
  });

  it("binds only to the same organization's carrier account", async () => {
    await expect(insertBinding({ account: otherAccountId })).rejects.toMatchObject({ code: "23503" });
    const { id } = await insertBinding();
    const [row] = await sql`SELECT status, secret_generation FROM telephony_outbound_trunk_bindings WHERE id = ${id}`;
    expect(row).toEqual({ status: "pending", secret_generation: 1 });
  });

  it("allows one live binding per carrier account and LiveKit project", async () => {
    const serverUrl = "wss://shared-project.livekit.test";
    await insertBinding({ serverUrl });
    await expect(insertBinding({ serverUrl })).rejects.toMatchObject({ code: "23505" });
  });

  it("refuses ready without evidence from both providers", async () => {
    const { id, revision } = await insertBinding();
    await expect(sql`UPDATE telephony_outbound_trunk_bindings SET status = 'ready' WHERE id = ${id}`)
      .rejects.toMatchObject({ code: "23514" });
    await expect(sql`
      UPDATE telephony_outbound_trunk_bindings
         SET status = 'ready', observed_revision = ${revision}, carrier_secret_generation = 1,
             carrier_trunk_sid = 'TK1', carrier_credential_list_sid = 'CL1', livekit_trunk_id = 'ST_1'
       WHERE id = ${id}
    `).rejects.toMatchObject({ code: "23514" });
    await sql`
      UPDATE telephony_outbound_trunk_bindings
         SET status = 'ready', observed_revision = ${revision}, carrier_secret_generation = 1,
             livekit_secret_generation = 1, carrier_trunk_sid = 'TK1',
             carrier_credential_list_sid = 'CL1', livekit_trunk_id = 'ST_1'
       WHERE id = ${id}
    `;
  });

  it("keeps identity immutable and generations monotonic with a fresh password each", async () => {
    const { id } = await insertBinding();
    await expect(sql`UPDATE telephony_outbound_trunk_bindings SET sip_password_key_version = NULL WHERE id = ${id}`)
      .rejects.toMatchObject({ code: "23514" });
    await expect(sql`UPDATE telephony_outbound_trunk_bindings SET project_server_url = 'wss://moved.test' WHERE id = ${id}`)
      .rejects.toMatchObject({ code: "23514" });
    await expect(sql`UPDATE telephony_outbound_trunk_bindings SET secret_generation = 3 WHERE id = ${id}`)
      .rejects.toMatchObject({ code: "23514" });
    await expect(sql`UPDATE telephony_outbound_trunk_bindings SET secret_generation = 2 WHERE id = ${id}`)
      .rejects.toMatchObject({ code: "23514" });
    const sealed = encryption.encrypt(newOutboundSipPassword(), outboundTrunkSecretAad(orgId, id));
    await sql`
      UPDATE telephony_outbound_trunk_bindings
         SET secret_generation = 2, sip_password_ciphertext = ${sealed.ciphertext},
             sip_password_iv = ${sealed.iv}, sip_password_tag = ${sealed.tag},
             sip_password_key_version = ${sealed.keyVersion}, carrier_secret_generation = 2
       WHERE id = ${id}
    `;
    await expect(sql`UPDATE telephony_outbound_trunk_bindings SET carrier_secret_generation = 1 WHERE id = ${id}`)
      .rejects.toMatchObject({ code: "23514" });
  });

  it("makes deprovisioning irreversible and deletion erase the credential", async () => {
    const { id } = await insertBinding();
    await sql`UPDATE telephony_outbound_trunk_bindings
                 SET deprovision_requested_at = clock_timestamp(), status = 'deprovisioning' WHERE id = ${id}`;
    await expect(sql`UPDATE telephony_outbound_trunk_bindings SET deprovision_requested_at = NULL WHERE id = ${id}`)
      .rejects.toMatchObject({ code: "23514" });
    await expect(sql`UPDATE telephony_outbound_trunk_bindings SET status = 'deleted', deleted_at = clock_timestamp() WHERE id = ${id}`)
      .rejects.toMatchObject({ code: "23514" });
    await sql`
      UPDATE telephony_outbound_trunk_bindings
         SET status = 'deleted', deleted_at = clock_timestamp(), sip_password_ciphertext = NULL,
             sip_password_iv = NULL, sip_password_tag = NULL, sip_password_key_version = NULL
       WHERE id = ${id}
    `;
    await expect(sql`UPDATE telephony_outbound_trunk_bindings SET failure_code = 'x' WHERE id = ${id}`)
      .rejects.toMatchObject({ code: "23514" });
  });

  it("refuses to delete a carrier account that still owns a live binding", async () => {
    const lonely = "telacct_outbound_lonely";
    await insertAccount(orgId, lonely);
    await insertBinding({ account: lonely });
    await expect(sql`
      UPDATE telephony_provider_accounts
         SET deleted_at = clock_timestamp(), secret_ciphertext = NULL, secret_iv = NULL,
             secret_tag = NULL, encryption_key_version = NULL
       WHERE id = ${lonely}
    `).rejects.toMatchObject({ code: "23503" });
  });
});
