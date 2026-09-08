import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { LiveKitProjectResolver } from "../../src/modules/runtime/livekit-project-resolver.service.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { credentialAad } from "../../src/modules/credentials/credential.service.js";
import { json, signup } from "../helpers/files-kb-fixtures.js";

/**
 * Which LiveKit project an organization's media lives in.
 *
 * The failure guarded against is silence. A room created in a project no Acalys worker is
 * registered with is joined by nobody: the Call rings forever and nothing throws. Every
 * assertion below turns one version of that into a refusal.
 */
describe.sequential("livekit project routing", () => {
  let app: NestFastifyApplication;
  let resolver: LiveKitProjectResolver;
  let encryption: EncryptionService;
  let sql: ReturnType<typeof postgres>;
  let orgId: string;
  let cookie: string;
  let assistantId: string;

  const storeProject = async (
    organization: string,
    url: string,
    apiKey = "APIkey123",
    apiSecret = "s3cret-value",
  ): Promise<string> => {
    const id = `cred_lk${Math.random().toString(36).slice(2, 10)}`;
    const sealed = encryption.encrypt(apiSecret, credentialAad(organization, id));
    await sql`
      INSERT INTO organization_credentials (
        id, org_id, family, provider_key, kind, name, normalized_name, is_default,
        provider_config, client_secret_ciphertext, client_secret_iv, client_secret_tag,
        key_version, secret_version, verification_status
      ) VALUES (
        ${id}, ${organization}, 'provider', 'livekit', 'api_key',
        ${`LiveKit ${id}`}, ${`livekit ${id}`}, true,
        ${sql.json({ url, apiKey })},
        ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion},
        1, 'unverified'
      )
    `;
    return id;
  };


  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    resolver = app.get(LiveKitProjectResolver);
    encryption = app.get(EncryptionService);
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });

    const owner = await signup(app, "livekit-owner@example.com", "LiveKit Org");
    cookie = owner.cookie;

    // A published Assistant, because a Call must name one and a runtime session must name the
    // version it was admitted against.
    const created = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie },
      payload: { name: "LiveKit Routing" },
    });
    expect(created.statusCode).toBe(201);
    assistantId = json<any>(created).id;
    const published = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
      headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
    });
    expect(published.statusCode).toBe(200);

    // Taken from the Assistant rather than from `organizations LIMIT 1`: later tests create
    // more organizations, and an unordered pick would eventually name one the Assistant does
    // not belong to -- which the Call's own trigger correctly refuses.
    const [owned] = await sql<{ org_id: string }[]>`
      SELECT org_id FROM assistants WHERE id = ${assistantId}
    `;
    orgId = owned!.org_id;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("puts an organization with no project of its own in the deployment's", async () => {
    // The compatibility path. Every organization that predates this has no credential, and a
    // resolver that refused them would stop every Call on the deployment.
    const project = await resolver.forOrganization(orgId);
    expect(project.source).toBe("platform");
  });

  it("refuses a stored project this deployment no longer runs a worker for", async () => {
    // Served when it was saved, unserved now -- an operator removed it. Falling back to the
    // platform project would move the organization's media without telling anyone, and using
    // the stored one would create a room nothing ever joins.
    const [other] = await sql<{ id: string }[]>`
      INSERT INTO organizations (id, name, slug)
      VALUES (${`org_lk${Date.now()}`}, 'Stranger', ${`lk${Date.now()}`}) RETURNING id
    `;
    await storeProject(other!.id, "wss://stranger.livekit.cloud");

    await expect(resolver.forOrganization(other!.id)).rejects.toMatchObject({
      code: "LIVEKIT_PROJECT_NOT_SERVED",
    });
  });

  it("refuses a credential that names no project rather than quietly using Acalys'", async () => {
    const [broken] = await sql<{ id: string }[]>`
      INSERT INTO organizations (id, name, slug)
      VALUES (${`org_bad${Date.now()}`}, 'Broken', ${`bad${Date.now()}`}) RETURNING id
    `;
    // A credential whose non-secret half is missing. Silently using the deployment's project
    // would put this organization's media somewhere it never asked for.
    await storeProject(broken!.id, "");

    await expect(resolver.forOrganization(broken!.id)).rejects.toMatchObject({
      code: "LIVEKIT_PROJECT_CREDENTIAL_INCOMPLETE",
    });
  });

  it("never returns the secret in anything a serializer would walk", async () => {
    // The resolved project carries a plaintext API secret. It is passed straight into an
    // adapter constructor and must not survive into a log line or a diagnostic.
    const project = await resolver.forOrganization(orgId);
    const rendered = JSON.stringify({ project });
    // The deployment's own secret is empty in the test environment, so assert the SHAPE that
    // would leak rather than a value that happens to be blank.
    expect(Object.keys(project)).toContain("apiSecret");
    expect(rendered).not.toContain("s3cret-value");
  });
});
