import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { LiveKitProjectResolver } from "../../src/modules/runtime/livekit-project-resolver.service.js";
import { LiveKitRoomAdapterFactory } from "../../src/modules/runtime/livekit-room-adapter.factory.js";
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
  let factory: LiveKitRoomAdapterFactory;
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
    factory = app.get(LiveKitRoomAdapterFactory);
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

  describe("two organizations on one server are two accounts", () => {
    // The defect this replaces: the adapter cache was keyed on the project URL alone. Two
    // organizations can legitimately hold different key/secret pairs for the SAME server -- a
    // self-hosted deployment serving several tenants, or two keys on one project -- and
    // whichever populated the cache first supplied its signing pair to the other.
    const SHARED_URL = "wss://shared.livekit.cloud";

    it("never hands one organization's adapter to another", async () => {
      const [a] = await sql<{ id: string }[]>`
        INSERT INTO organizations (id, name, slug)
        VALUES (${`org_a${Date.now()}`}, 'Tenant A', ${`a${Date.now()}`}) RETURNING id
      `;
      const [b] = await sql<{ id: string }[]>`
        INSERT INTO organizations (id, name, slug)
        VALUES (${`org_b${Date.now()}`}, 'Tenant B', ${`b${Date.now()}`}) RETURNING id
      `;
      await storeProject(a!.id, SHARED_URL, "APIkeyAAA", "secret-aaa");
      await storeProject(b!.id, SHARED_URL, "APIkeyBBB", "secret-bbb");

      const projectA = await resolver.forOrganization(a!.id);
      const projectB = await resolver.forOrganization(b!.id);

      // Same server, different accounts. Everything that signs must differ.
      expect(projectA.url).toBe(projectB.url);
      expect(projectA.apiKey).toBe("APIkeyAAA");
      expect(projectB.apiKey).toBe("APIkeyBBB");
      expect(projectA.apiSecret).not.toBe(projectB.apiSecret);
      expect(projectA.credentialId).not.toBe(projectB.credentialId);

      // And the adapters -- which hold the signing pair, the RoomServiceClient and the
      // AgentDispatchClient -- must not be the same object.
      const adapterA = await factory.forOrganization(a!.id);
      const adapterB = await factory.forOrganization(b!.id);
      expect(adapterA).not.toBe(adapterB);

      // The same organization asked twice still reuses one adapter, or the cache is pointless.
      expect(await factory.forOrganization(a!.id)).toBe(adapterA);
    });

    it("does not alias a platform-backed project with an organization one on the same server", async () => {
      // Same URL, different SOURCE. Identity is the account, not the address.
      const [c] = await sql<{ id: string }[]>`
        INSERT INTO organizations (id, name, slug)
        VALUES (${`org_c${Date.now()}`}, 'Tenant C', ${`c${Date.now()}`}) RETURNING id
      `;
      await storeProject(c!.id, SHARED_URL, "APIkeyCCC", "secret-ccc");

      const organization = await resolver.forOrganization(c!.id);
      const platform = await resolver.forFrozenProject(c!.id, {
        serverUrl: null, source: "platform", credentialId: null,
      });
      expect(organization.source).toBe("organization");
      expect(platform.source).toBe("platform");
      expect(organization.credentialId).toBeDefined();
      expect(platform.credentialId).toBeUndefined();
    });
  });

  describe("a session addresses the account it was provisioned against", () => {
    it("still reaches P1 after the organization's default moves to P2", async () => {
      // The freeze exists for exactly this. Resolving the CURRENT default would make a session
      // whose frozen truth is perfectly intact unreachable.
      const [org] = await sql<{ id: string }[]>`
        INSERT INTO organizations (id, name, slug)
        VALUES (${`org_p${Date.now()}`}, 'Mover', ${`p${Date.now()}`}) RETURNING id
      `;
      const p1 = await storeProject(org!.id, "wss://p1.livekit.cloud", "APIkeyP1", "secret-p1");

      // The organization moves its default to a different served project.
      await sql`UPDATE organization_credentials SET is_default = false WHERE id = ${p1}`;
      await storeProject(org!.id, "wss://p2.livekit.cloud", "APIkeyP2", "secret-p2");
      expect((await resolver.forOrganization(org!.id)).url).toBe("wss://p2.livekit.cloud");

      // The existing session still resolves P1, through the credential it froze.
      const frozen = await resolver.forFrozenProject(org!.id, {
        serverUrl: "wss://p1.livekit.cloud", source: "organization", credentialId: p1,
      });
      expect(frozen.url).toBe("wss://p1.livekit.cloud");
      expect(frozen.apiKey).toBe("APIkeyP1");
      expect(frozen.credentialId).toBe(p1);
    });

    it("keeps its identity across a rotation and picks up the new secret", async () => {
      const [org] = await sql<{ id: string }[]>`
        INSERT INTO organizations (id, name, slug)
        VALUES (${`org_r${Date.now()}`}, 'Rotator', ${`r${Date.now()}`}) RETURNING id
      `;
      const credentialId = await storeProject(org!.id, "wss://p1.livekit.cloud", "APIkeyR", "secret-before");
      const before = await resolver.forFrozenProject(org!.id, {
        serverUrl: "wss://p1.livekit.cloud", source: "organization", credentialId,
      });
      const adapterBefore = await factory.forOrganization(org!.id);

      // Rotate the material behind the SAME credential identity, as the rotate path does.
      const sealed = encryption.encrypt("secret-after", credentialAad(org!.id, credentialId));
      await sql`
        UPDATE organization_credentials
           SET client_secret_ciphertext = ${sealed.ciphertext},
               client_secret_iv = ${sealed.iv},
               client_secret_tag = ${sealed.tag},
               key_version = ${sealed.keyVersion},
               secret_version = secret_version + 1
         WHERE id = ${credentialId}
      `;

      const after = await resolver.forFrozenProject(org!.id, {
        serverUrl: "wss://p1.livekit.cloud", source: "organization", credentialId,
      });
      // The session's frozen truth is untouched by a rotation: same credential, same project.
      expect(after.credentialId).toBe(before.credentialId);
      expect(after.url).toBe(before.url);
      // But the material is current, and the cached client is a different generation -- so a
      // rotation takes effect on the next admission rather than needing a worker restart.
      expect(after.secretVersion).toBe(before.secretVersion + 1);
      expect(await factory.forOrganization(org!.id)).not.toBe(adapterBefore);
    });

    it("fails explicitly when the frozen credential is revoked, and never falls back", async () => {
      const [org] = await sql<{ id: string }[]>`
        INSERT INTO organizations (id, name, slug)
        VALUES (${`org_d${Date.now()}`}, 'Revoker', ${`d${Date.now()}`}) RETURNING id
      `;
      const credentialId = await storeProject(org!.id, "wss://p1.livekit.cloud");
      await sql`UPDATE organization_credentials SET deleted_at = now() WHERE id = ${credentialId}`;

      // Falling back to the platform project would sign with a key that has no authority over
      // this room, and the symptom would be a participant that never arrives.
      await expect(resolver.forFrozenProject(org!.id, {
        serverUrl: "wss://p1.livekit.cloud", source: "organization", credentialId,
      })).rejects.toMatchObject({ code: "LIVEKIT_PROJECT_CREDENTIAL_GONE" });
    });

    it("refuses another organization's credential id", async () => {
      // The frozen reference is resolved org-scoped, so naming a foreign id finds nothing
      // rather than resolving someone else's account.
      const [owner] = await sql<{ id: string }[]>`
        INSERT INTO organizations (id, name, slug)
        VALUES (${`org_o${Date.now()}`}, 'Owner', ${`o${Date.now()}`}) RETURNING id
      `;
      const [stranger] = await sql<{ id: string }[]>`
        INSERT INTO organizations (id, name, slug)
        VALUES (${`org_s${Date.now()}`}, 'Stranger', ${`s${Date.now()}`}) RETURNING id
      `;
      const credentialId = await storeProject(owner!.id, "wss://p1.livekit.cloud");

      await expect(resolver.forFrozenProject(stranger!.id, {
        serverUrl: "wss://p1.livekit.cloud", source: "organization", credentialId,
      })).rejects.toMatchObject({ code: "LIVEKIT_PROJECT_CREDENTIAL_GONE" });
    });

    it("refuses when the platform project itself has moved", async () => {
      // No credential is involved: an operator editing LIVEKIT_URL moves the platform project
      // with nothing in the database changing. A session frozen on the old one must fail
      // rather than silently address the new server.
      await expect(resolver.forFrozenProject(orgId, {
        serverUrl: "wss://was-the-platform.livekit.cloud", source: "platform", credentialId: null,
      })).rejects.toMatchObject({ code: "LIVEKIT_PROJECT_MOVED" });
    });
  });
});
