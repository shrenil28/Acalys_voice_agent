import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { RuntimeProviderSecretsService } from "../../src/modules/runtime/runtime-provider-secrets.service.js";
import {
  PROVIDER_CREDENTIAL_VERIFIER,
  type ProviderCredentialVerifier,
} from "../../src/modules/credentials/provider-credential-verifier.js";
import type { FrozenProviderAccount } from "../../src/modules/credentials/provider-account-resolver.service.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * The worker turning a frozen account into a real secret, against real AES-256-GCM and a real
 * database.
 *
 * The unit suite covers the routing decisions with fakes. This covers the thing fakes cannot:
 * that a credential encrypted by the credentials API is decryptable by the runtime, under the
 * same AAD, with the same keyring -- and that the AAD really does bind it to one organization
 * and one credential id, so a ciphertext lifted into another row is refused rather than read.
 */

const PASSWORD = "correct-horse-battery-staple";
const PLATFORM = { openai: "platform-openai-key", deepgram: "platform-deepgram-key" };

let app: NestFastifyApplication;
let sql: ReturnType<typeof postgres>;
let cookie: string;
let orgId: string;
let secrets: RuntimeProviderSecretsService;

function inject(options: any) {
  return app.getHttpAdapter().getInstance().inject(options);
}

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

async function signup(email: string, organizationName: string) {
  const response = await inject({
    method: "POST", url: "/dashboard/v1/auth/signup",
    payload: { email, password: PASSWORD, organizationName },
  });
  if (response.statusCode !== 201 && response.statusCode !== 200) {
    throw new Error(`signup failed: ${response.statusCode} ${response.body}`);
  }
  return { cookie: sessionCookie(response.headers["set-cookie"]), body: json<any>(response) };
}

async function createCredential(providerKey: string, apiKey: string, as = cookie) {
  const response = await inject({
    method: "POST", url: "/dashboard/v1/credentials", headers: { cookie: as },
    payload: {
      kind: "api_key", name: `${providerKey} ${Math.random().toString(36).slice(2, 10)}`,
      providerKey, apiKey, isDefault: true,
    },
  });
  if (response.statusCode !== 201) throw new Error(`credential failed: ${response.body}`);
  return json<any>(response);
}

const organization = (providerKey: string, credentialId: string): FrozenProviderAccount =>
  ({ providerKey, source: "organization", credentialId, secretVersion: 1 });

beforeAll(async () => {
  await recreateTestDatabase();
  app = await createIntegrationApp();
  const verifier = app.get<ProviderCredentialVerifier>(PROVIDER_CREDENTIAL_VERIFIER);
  verifier.verify = async () => ({ outcome: "valid" });

  const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
  sql = postgres(url, { max: 4, prepare: false });

  const owner = await signup(`runtime-secrets-${Date.now()}@example.com`, "Runtime Secrets Org");
  cookie = owner.cookie;
  orgId = owner.body.organization.id;
  secrets = app.get(RuntimeProviderSecretsService);
});

afterAll(async () => {
  await sql?.end({ timeout: 5 });
  await app?.close();
});

describe("a credential stored through the API is usable by the runtime", () => {
  it("round-trips the exact key the customer supplied", async () => {
    // The whole point of Rounds 1 to 3 in one assertion: what the customer typed is what the
    // provider adapter is driven with, and it travelled through encryption at rest, a frozen
    // reference, and a process boundary to get there.
    const apiKey = "sk-live-round-trip-value-0123456789";
    const credential = await createCredential("openai", apiKey);
    const resolved = await secrets.resolve(orgId, [organization("openai", credential.id)], PLATFORM);
    expect(resolved.forProvider("openai")).toBe(apiKey);
  });

  it("keeps two organizations' keys apart", async () => {
    const mine = await createCredential("deepgram", "sk-live-mine-deepgram");
    const other = await signup(`other-secrets-${Date.now()}@example.com`, "Other Secrets Org");
    const theirs = await createCredential("deepgram", "sk-live-theirs-deepgram", other.cookie);

    const forMe = await secrets.resolve(orgId, [organization("deepgram", mine.id)], PLATFORM);
    expect(forMe.forProvider("deepgram")).toBe("sk-live-mine-deepgram");

    // Their credential id, asked for under MY organization. The row lookup is org-scoped, so
    // this is refused before decryption is even attempted -- and the AAD would refuse it after.
    await expect(secrets.resolve(orgId, [organization("deepgram", theirs.id)], PLATFORM))
      .rejects.toMatchObject({ code: "RUNTIME_PROVIDER_CREDENTIAL_GONE" });
  });

  it("refuses a ciphertext moved to another credential row", async () => {
    // The AAD binds a ciphertext to one organization AND one credential id. Copying the bytes
    // into a sibling row must fail authentication rather than decrypt into the wrong account's
    // traffic. Written by direct SQL, because no service would ever do this.
    const source = await createCredential("openai", "sk-live-bound-to-its-own-row");
    const target = await createCredential("anthropic", "sk-live-target-row");
    await sql`
      UPDATE organization_credentials SET
        client_secret_ciphertext = (SELECT client_secret_ciphertext FROM organization_credentials WHERE id = ${source.id}),
        client_secret_iv         = (SELECT client_secret_iv FROM organization_credentials WHERE id = ${source.id}),
        client_secret_tag        = (SELECT client_secret_tag FROM organization_credentials WHERE id = ${source.id}),
        secret_version           = secret_version + 1,
        secret_rotated_at        = now()
      WHERE id = ${target.id}
    `;
    await expect(secrets.resolve(orgId, [organization("anthropic", target.id)], PLATFORM))
      .rejects.toMatchObject({ code: "RUNTIME_PROVIDER_CREDENTIAL_UNDECRYPTABLE" });
  });

  it("picks up a rotation performed after admission", async () => {
    // The reference is frozen, the material is not. A key rotated because it leaked must stop
    // being used -- including by a Call already in flight, on its next provider connection.
    const credential = await createCredential("openai", "sk-live-before-rotation");
    const before = await secrets.resolve(orgId, [organization("openai", credential.id)], PLATFORM);
    expect(before.forProvider("openai")).toBe("sk-live-before-rotation");

    const rotated = await inject({
      method: "POST", url: `/dashboard/v1/credentials/${credential.id}/rotate`,
      headers: { cookie }, payload: { secret: "sk-live-after-rotation" },
    });
    expect(rotated.statusCode).toBe(200);

    const after = await secrets.resolve(orgId, [organization("openai", credential.id)], PLATFORM);
    expect(after.forProvider("openai")).toBe("sk-live-after-rotation");
    // The already-resolved bundle keeps the secret the Call started with; nothing reaches back
    // into a running session to swap it mid-utterance.
    expect(before.forProvider("openai")).toBe("sk-live-before-rotation");
  });

  it("refuses once the credential is deleted, rather than billing Acalys instead", async () => {
    const credential = await createCredential("openai", "sk-live-about-to-be-revoked");
    await inject({
      method: "DELETE", url: `/dashboard/v1/credentials/${credential.id}`, headers: { cookie },
    });
    // A customer who revoked a key must not have Acalys quietly pay for the traffic.
    await expect(secrets.resolve(orgId, [organization("openai", credential.id)], PLATFORM))
      .rejects.toMatchObject({ code: "RUNTIME_PROVIDER_CREDENTIAL_GONE" });
  });

  it("never lets a decrypted secret reach an audit row or the outbox", async () => {
    const apiKey = "sk-live-must-not-be-recorded-anywhere";
    const credential = await createCredential("openai", apiKey);
    const resolved = await secrets.resolve(orgId, [organization("openai", credential.id)], PLATFORM);
    expect(resolved.forProvider("openai")).toBe(apiKey);

    const audits = await sql`SELECT metadata FROM audit_events WHERE org_id = ${orgId}`;
    const outbox = await sql`SELECT payload FROM outbox_events WHERE org_id = ${orgId}`;
    const sessions = await sql`SELECT * FROM runtime_sessions WHERE org_id = ${orgId}`;
    const resolutions = await sql`SELECT * FROM call_runtime_resolutions WHERE org_id = ${orgId}`;
    for (const [label, rows] of [
      ["audit", audits], ["outbox", outbox], ["runtime_sessions", sessions], ["resolutions", resolutions],
    ] as const) {
      expect(JSON.stringify(rows), label).not.toContain(apiKey);
    }
  });
});
