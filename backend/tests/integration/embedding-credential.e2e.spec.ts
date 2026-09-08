import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { EmbeddingCredentialService } from "../../src/modules/knowledge-bases/embeddings/embedding-credential.service.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { Database } from "../../src/common/db/database.js";
import { credentialAad } from "../../src/modules/credentials/credential.service.js";
import { json, signup, uploadFile } from "../helpers/files-kb-fixtures.js";
import { EmbeddingProvider, type EmbeddingCredential } from "../../src/modules/knowledge-bases/embeddings/embedding-provider.js";
import { FileIngestionConsumer } from "../../src/modules/files/ingestion/file-ingestion.consumer.js";

/**
 * Whose OpenAI account a Knowledge Base bills.
 *
 * Every organization's embeddings ran on the deployment's own key, on both paths that produce
 * vectors. These assertions are about MONEY and about blast radius: an organization that has
 * configured its own key must be the account charged, and one that has not must still work.
 *
 * The platform key is set to a value no test would produce by accident, so "fell back to the
 * platform account" is distinguishable from "resolved the organization's key" rather than both
 * looking like a non-empty string.
 */

const PLATFORM_KEY = "sk-platform-deployment-account-DO-NOT-BILL-CUSTOMERS";
const ORG_KEY = "sk-customer-owned-account-0123456789";

describe.sequential("knowledge base embedding credentials", () => {
  let app: NestFastifyApplication;
  let credentials: EncryptionService;
  let service: EmbeddingCredentialService;
  let sql: ReturnType<typeof postgres>;
  let orgId: string;
  let cookie: string;

  /**
   * Records which account each embed request would have authenticated with.
   *
   * Wrapping the real provider rather than replacing it: the point is to observe what the
   * INGESTION and QUERY paths hand down, and a stub in their place would prove only that the
   * stub was called.
   */
  const recordCredentials = (): { billed: string[]; restore: () => void } => {
    const provider = app.get(EmbeddingProvider);
    const original = provider.embed.bind(provider);
    const billed: string[] = [];
    // This deployment's provider hashes locally and bills nothing, so it would resolve no
    // account at all. Declaring one puts it on the same footing as an OpenAI deployment --
    // the embedding maths is untouched, only "this provider has an account" changes, which
    // is the condition under which billing is a question worth asking.
    const originalBilling = provider.billingProviderKey;
    Object.defineProperty(provider, "billingProviderKey", { value: "openai", configurable: true });
    (provider as unknown as { embed: EmbeddingProvider["embed"] }).embed = async (
      inputs: readonly string[],
      credential: EmbeddingCredential,
    ) => {
      billed.push(credential.secret());
      return original(inputs, credential);
    };
    return { billed, restore: () => {
      (provider as unknown as { embed: EmbeddingProvider["embed"] }).embed = original;
      Object.defineProperty(provider, "billingProviderKey", {
        value: originalBilling, configurable: true,
      });
    } };
  };

  /** The same service with a different deployment account, so the fallback is reachable. */
  const serviceWithPlatformAccount = (platformAccount: string) =>
    new EmbeddingCredentialService(app.get(Database), credentials, platformAccount);

  /**
   * Writes a provider credential the way Round 1 stores one, sealed with the real keyring.
   *
   * The verification columns are filled coherently because the database refuses anything else:
   * `verified` demands a checked-at and no failure code, `failed` demands a failure code and no
   * verified-at. A fixture that shortcut that would be testing a row production cannot hold.
   */
  const storeOpenAiCredential = async (
    organization: string,
    secret: string,
    verificationStatus: "verified" | "unverified" | "failed" = "verified",
  ): Promise<string> => {
    const id = `cred_${Math.random().toString(36).slice(2, 10)}`;
    const sealed = credentials.encrypt(secret, credentialAad(organization, id));
    await sql`
      INSERT INTO organization_credentials (
        id, org_id, family, provider_key, kind, name, normalized_name, is_default,
        client_secret_ciphertext, client_secret_iv, client_secret_tag, key_version,
        secret_version, verification_status,
        verified_at, verification_checked_at, verification_failure_code
      ) VALUES (
        ${id}, ${organization}, 'provider', 'openai', 'api_key', ${`Test key ${id}`}, ${`test key ${id}`}, true,
        ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion},
        1, ${verificationStatus},
        ${verificationStatus === "verified" ? sql`now()` : null},
        ${verificationStatus === "unverified" ? null : sql`now()`},
        ${verificationStatus === "failed" ? "provider_rejected_credential" : null}
      )
    `;
    return id;
  };

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    credentials = app.get(EncryptionService);
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });
    service = serviceWithPlatformAccount(PLATFORM_KEY);

    const owner = await signup(app, "embedding-owner@example.com", "Embedding Org");
    cookie = owner.cookie;
    const [org] = await sql<{ id: string }[]>`SELECT id FROM organizations ORDER BY created_at LIMIT 1`;
    orgId = org!.id;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("bills the deployment only when the organization has brought no account", async () => {
    // The compatibility path. Every organization predating per-organization credentials has
    // none, so this must keep working -- refusing here would have stopped ingestion for all
    // of them the moment the round shipped.
    const credential = await service.forOrganization(orgId);
    expect(credential.secret()).toBe(PLATFORM_KEY);
  });

  it("bills the ORGANIZATION's own account once it has one", async () => {
    await storeOpenAiCredential(orgId, ORG_KEY);
    const credential = await service.forOrganization(orgId);

    expect(credential.secret()).toBe(ORG_KEY);
    // The whole point of the round: the deployment's key must not be what a customer's
    // embeddings authenticate with once that customer has configured their own.
    expect(credential.secret()).not.toBe(PLATFORM_KEY);
  });

  it("refuses a credential the provider rejected, rather than quietly paying for it", async () => {
    const [other] = await sql<{ id: string }[]>`
      INSERT INTO organizations (id, name, slug)
      VALUES (${`org_rej${Date.now()}`}, 'Rejected', ${`rej${Date.now()}`}) RETURNING id
    `;
    await storeOpenAiCredential(other!.id, ORG_KEY, "failed");

    // Falling back to the platform account here would hide a broken customer credential
    // behind embeddings that keep succeeding -- and move the bill to Acalys to do it.
    await expect(service.forOrganization(other!.id)).rejects.toMatchObject({
      code: "PROVIDER_CREDENTIAL_REJECTED",
    });
  });

  it("refuses when neither the organization nor the deployment has an account", async () => {
    const [bare] = await sql<{ id: string }[]>`
      INSERT INTO organizations (id, name, slug)
      VALUES (${`org_bare${Date.now()}`}, 'Bare', ${`bare${Date.now()}`}) RETURNING id
    `;
    await expect(serviceWithPlatformAccount("").forOrganization(bare!.id)).rejects.toMatchObject({
      code: "EMBEDDING_CREDENTIAL_UNAVAILABLE",
    });
  });

  it("never exposes the secret to a serializer", async () => {
    // The credential is a function rather than a record precisely so that a diagnostic, a log
    // line or an error payload that walks the object cannot sweep the key up with it.
    const credential = await service.forOrganization(orgId);
    expect(JSON.stringify(credential)).not.toContain(ORG_KEY);
    expect(JSON.stringify({ credential })).not.toContain(ORG_KEY);
    expect(Object.values(credential).join(" ")).not.toContain(ORG_KEY);
  });

  it("does not change the embedding space when the account changes", async () => {
    // Vectors are stored under a modelKey and a query must search the space its chunks were
    // written into. If bringing an account changed the model, every vector an organization had
    // already stored would be orphaned -- retrievable by nothing, with no error to say so.
    const { EmbeddingProvider } = await import(
      "../../src/modules/knowledge-bases/embeddings/embedding-provider.js"
    );
    const provider = app.get(EmbeddingProvider);
    const before = provider.modelKey;

    await sql`DELETE FROM organization_credentials WHERE org_id = ${orgId}`;
    await service.forOrganization(orgId);
    expect(provider.modelKey).toBe(before);

    await storeOpenAiCredential(orgId, ORG_KEY);
    await service.forOrganization(orgId);
    expect(provider.modelKey).toBe(before);
  });

  it("asks for no account at all when the provider bills nothing", async () => {
    // A deployment can be configured with an embedding provider that performs no network
    // call. Demanding an OpenAI credential for it refused ingestion on deployments that never
    // needed a key -- which is how this round first broke every existing files test.
    const provider = app.get(EmbeddingProvider);
    expect(provider.billingProviderKey).toBeNull();

    const credential = await serviceWithPlatformAccount("").forProvider(provider, orgId);
    // Reading it is a bug rather than a fallback, so it throws instead of yielding "".
    expect(() => credential.secret()).toThrow(/authenticates against nothing/);
  });

  it("bills the customer's account on the paths that actually produce vectors", async () => {
    // The service resolving correctly proves nothing on its own -- the defect was that the
    // INGESTION and QUERY paths never asked it. Both are driven here for real: a document is
    // uploaded and taken to ready by the consumer, then searched through the query endpoint.
    await sql`DELETE FROM organization_credentials WHERE org_id = ${orgId}`;
    await storeOpenAiCredential(orgId, ORG_KEY);

    const recorder = recordCredentials();
    try {
      const file = await uploadFile(app, cookie, "refunds.md",
        "Refunds are issued within thirty days of purchase.");
      const consumer = app.get(FileIngestionConsumer);
      for (let round = 0; round < 6; round += 1) await consumer.runOnce("test-worker");

      const [row] = await sql<{ status: string }[]>`SELECT status FROM files WHERE id = ${file.id}`;
      expect(row!.status).toBe("ready");
      // Ingestion embedded on the customer's account.
      expect(recorder.billed.length).toBeGreaterThan(0);
      expect(new Set(recorder.billed)).toEqual(new Set([ORG_KEY]));

      const queried = await app.getHttpAdapter().getInstance().inject({
        method: "POST", url: "/dashboard/v1/knowledge-base/query", headers: { cookie },
        payload: { fileIds: [file.id], query: "how long do refunds take", topK: 3 },
      });
      expect(queried.statusCode).toBe(200);
      expect(json<any>(queried).results.length).toBeGreaterThan(0);

      // And so did the query. A search billed to Acalys over chunks billed to the customer
      // would be the same defect surviving on half the path.
      expect(new Set(recorder.billed)).toEqual(new Set([ORG_KEY]));
      expect(recorder.billed).not.toContain(PLATFORM_KEY);
    } finally {
      recorder.restore();
    }
  });
});
