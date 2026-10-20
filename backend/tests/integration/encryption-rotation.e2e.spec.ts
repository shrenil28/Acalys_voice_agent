import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { EncryptionRotationService } from "../../src/common/crypto/encryption-rotation.service.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { parseKeyring } from "../../src/common/crypto/encryption-keyring.js";
import { ENCRYPTED_DOMAINS } from "../../src/common/crypto/encrypted-domain-registry.js";
import { credentialAad } from "../../src/modules/credentials/credential.service.js";
import { toolVersionEnvelopeHash, toolVersionHeaderAad } from "../../src/modules/tools/tool-version-integrity.js";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";

/**
 * Master-key rotation against real PostgreSQL.
 *
 * The defect this whole subsystem answers: `keyVersion` was written as a hardcoded 1 and never
 * read, so the key could not be rotated at all -- replacing it would have made every stored
 * ciphertext permanently unreadable. These tests are about the two properties that make a
 * rotation safe to actually run: a row is only ever migrated by the key it names, and a tenant
 * editing a secret mid-migration always wins.
 */

const KEY_1 = Buffer.alloc(32, 1).toString("base64");
const KEY_2 = Buffer.alloc(32, 2).toString("base64");

const ringV1 = parseKeyring({ masterKeyBase64: KEY_1 });
const ringV2 = parseKeyring({ masterKeyBase64: KEY_1, additional: `2:${KEY_2}`, activeVersion: 2 });

describe.sequential("encryption key rotation", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let rotation: EncryptionRotationService;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    // Bound to a two-key ring writing under v2, which is the state a real rotation is in.
    rotation = EncryptionRotationService.withKeyring(db, ringV2);
  }, 120_000);

  afterAll(async () => { await app?.close(); });

  /** A credential row written directly, under whichever key version the test needs. */
  async function seedCredential(id: string, orgId: string, secret: string, keyring: typeof ringV1) {
    const encrypted = EncryptionService.withKeyring(keyring).encrypt(secret, credentialAad(orgId, id));
    await db.db.execute(sql`
      INSERT INTO organizations (id, name, slug) VALUES (${orgId}, ${"Org " + orgId}, ${orgId})
      ON CONFLICT (id) DO NOTHING
    `);
    await db.db.execute(sql`
      INSERT INTO organization_credentials
        (id, org_id, name, normalized_name, kind, client_secret_ciphertext,
         client_secret_iv, client_secret_tag, key_version)
      VALUES (${id}, ${orgId}, ${"cred " + id}, ${"cred " + id}, ${"bearer"},
              ${encrypted.ciphertext}, ${encrypted.iv}, ${encrypted.tag}, ${encrypted.keyVersion})
    `);
    return encrypted;
  }

  async function readCredential(id: string) {
    const [row] = await db.db.execute(sql`
      SELECT client_secret_ciphertext AS ciphertext, client_secret_iv AS iv,
             client_secret_tag AS tag, key_version AS "keyVersion", org_id AS "orgId"
      FROM organization_credentials WHERE id = ${id}
    `) as unknown as Array<{ ciphertext: string; iv: string; tag: string; keyVersion: number; orgId: string }>;
    return row!;
  }

  it("counts by key version without emitting anything secret", async () => {
    const report = await rotation.preflight();
    // Every registered domain is reported, whether or not it holds rows.
    expect(report.domains.map((domain) => domain.domain).sort())
      .toEqual(ENCRYPTED_DOMAINS.map((domain) => domain.name).sort());

    const printed = JSON.stringify(report);
    // A preflight is what somebody pastes into a ticket, so it must be safe to paste.
    expect(printed).not.toMatch(/ciphertext|[A-Za-z0-9_-]{40,}/);
    for (const domain of report.domains) {
      for (const count of Object.values(domain.byVersion)) expect(typeof count).toBe("number");
    }
  });

  it("reports a seeded v1 row and stops v1 being retired while it exists", async () => {
    await seedCredential("cred_r1", "org_rot_1", "secret-one", ringV1);
    const report = await rotation.preflight();
    const credentials = report.domains.find((domain) => domain.domain === "organization_credentials")!;
    expect(credentials.byVersion[1]).toBeGreaterThanOrEqual(1);
    await expect(rotation.assertRetirable(1)).rejects.toThrow(/still in use/i);
  });

  it("re-encrypts a v1 row to the active version, preserving the plaintext", async () => {
    // The row must open under key 1 and, afterwards, under key 2 -- with the SAME secret.
    const before = await readCredential("cred_r1");
    expect(before.keyVersion).toBe(1);

    const outcome = await rotation.reencryptBatch("organization_credentials", 1, 50);
    expect(outcome.reencrypted).toBeGreaterThanOrEqual(1);
    expect(outcome.skippedConcurrent).toBe(0);

    const after = await readCredential("cred_r1");
    expect(after.keyVersion).toBe(2);
    expect(after.ciphertext).not.toBe(before.ciphertext);
    const plaintext = EncryptionService.withKeyring(ringV2)
      .decrypt(after, credentialAad(after.orgId, "cred_r1"));
    expect(plaintext).toBe("secret-one");
  });

  it("never overwrites a secret a tenant changed while the backfill was running", async () => {
    // THE operational race. The backfill reads C1/v1; a tenant rewrites the row; the
    // compare-and-set must find nothing to update and leave the newer value alone.
    await seedCredential("cred_race", "org_rot_2", "original-secret", ringV1);
    const read = await readCredential("cred_race");
    expect(read.keyVersion).toBe(1);

    const tenantWrite = EncryptionService.withKeyring(ringV2)
      .encrypt("tenant-updated-secret", credentialAad("org_rot_2", "cred_race"));
    await db.db.execute(sql`
      UPDATE organization_credentials
      SET client_secret_ciphertext = ${tenantWrite.ciphertext},
          client_secret_iv = ${tenantWrite.iv},
          client_secret_tag = ${tenantWrite.tag},
          key_version = ${tenantWrite.keyVersion}
      WHERE id = ${"cred_race"}
    `);

    // The backfill now runs against a row that has moved underneath it.
    const outcome = await rotation.reencryptBatch("organization_credentials", 1, 50);
    expect(outcome.reencrypted).toBe(0);

    const after = await readCredential("cred_race");
    expect(after.keyVersion).toBe(2);
    const plaintext = EncryptionService.withKeyring(ringV2)
      .decrypt(after, credentialAad("org_rot_2", "cred_race"));
    // The tenant's value survived; the stale plaintext was not written over it.
    expect(plaintext).toBe("tenant-updated-secret");
  });


  it("refuses the write when the row changed between the read and the update", async () => {
    // The CAS predicate can only be reached in this window. A writer that changes a secret
    // BEFORE the batch runs is already excluded by the key_version filter, so arranging the
    // race there proves nothing about the predicate itself.
    //
    // This models a rolling deployment: a node still configured to write v1 rewrites the secret
    // while a node on v2 is draining v1. The ciphertext moves and the version does not, so
    // key_version alone would not notice -- only comparing the ciphertext we actually read does.
    await seedCredential("cred_window", "org_rot_4", "before-the-window", ringV1);

    const outcome = await rotation.reencryptBatch("organization_credentials", 1, 50, async (row) => {
      if (row.id !== "cred_window") return;
      const interloper = EncryptionService.withKeyring(ringV1)
        .encrypt("written-during-the-window", credentialAad("org_rot_4", "cred_window"));
      // Written the way a real secret rotation writes: ciphertext replaced AND secret_version
      // advanced. Migration 0057 makes the pair inseparable in the database, so a fixture that
      // swapped the ciphertext in place would now be modelling a write the system cannot
      // perform -- and would prove nothing about the window this test exists for.
      await db.db.execute(sql`
        UPDATE organization_credentials
        SET client_secret_ciphertext = ${interloper.ciphertext},
            client_secret_iv = ${interloper.iv},
            client_secret_tag = ${interloper.tag},
            key_version = ${1},
            secret_version = secret_version + 1,
            secret_rotated_at = now()
        WHERE id = ${"cred_window"}
      `);
    });

    expect(outcome.scanned).toBeGreaterThanOrEqual(1);
    expect(outcome.skippedConcurrent).toBeGreaterThanOrEqual(1);

    const after = await readCredential("cred_window");
    // The interloper's value survived untouched: not re-encrypted, not reverted.
    expect(after.keyVersion).toBe(1);
    const plaintext = EncryptionService.withKeyring(ringV1)
      .decrypt(after, credentialAad("org_rot_4", "cred_window"));
    expect(plaintext).toBe("written-during-the-window");
  });

  it("refuses the write when another migrator already moved the row off the source version", async () => {
    // Two backfill workers racing. The loser must not write a second time.
    await seedCredential("cred_two", "org_rot_5", "raced-secret", ringV1);

    const outcome = await rotation.reencryptBatch("organization_credentials", 1, 50, async (row) => {
      if (row.id !== "cred_two") return;
      const other = EncryptionService.withKeyring(ringV2)
        .encrypt("raced-secret", credentialAad("org_rot_5", "cred_two"));
      await db.db.execute(sql`
        UPDATE organization_credentials
        SET client_secret_ciphertext = ${other.ciphertext},
            client_secret_iv = ${other.iv},
            client_secret_tag = ${other.tag},
            key_version = ${2}
        WHERE id = ${"cred_two"}
      `);
    });

    expect(outcome.skippedConcurrent).toBeGreaterThanOrEqual(1);
    const after = await readCredential("cred_two");
    expect(after.keyVersion).toBe(2);
    expect(EncryptionService.withKeyring(ringV2)
      .decrypt(after, credentialAad("org_rot_5", "cred_two"))).toBe("raced-secret");
  });

  it("is resumable and idempotent: a second drain finds nothing left", async () => {
    await seedCredential("cred_r2", "org_rot_3", "secret-two", ringV1);
    const first = await rotation.reencryptBatch("organization_credentials", 1, 1);
    expect(first.reencrypted).toBe(1);
    const second = await rotation.reencryptBatch("organization_credentials", 1, 50);
    expect(second.scanned).toBe(0);
    expect(second.reencrypted).toBe(0);
  });

  it("re-encrypts a telephony provider account without claiming the carrier secret rotated", async () => {
    const orgId = "org_rot_telacct";
    const accountId = "telacct_rot_1";
    const plaintext = JSON.stringify({
      accountSid: `AC${"c".repeat(32)}`,
      authToken: "carrier-secret-preserved",
    });
    const sealed = EncryptionService.withKeyring(ringV1).encrypt(
      plaintext,
      telephonyProviderAccountSecretAad(orgId, accountId),
    );
    await db.db.execute(sql`
      INSERT INTO organizations (id, name, slug) VALUES (${orgId}, 'Telephony Rotation Org', ${orgId})
      ON CONFLICT (id) DO NOTHING
    `);
    await db.db.execute(sql`
      INSERT INTO telephony_provider_accounts (
        id, org_id, provider_key, name, normalized_name,
        secret_ciphertext, secret_iv, secret_tag, encryption_key_version
      ) VALUES (
        ${accountId}, ${orgId}, 'twilio', 'Rotation account', 'rotation account',
        ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion}
      )
    `);
    const [before] = await db.db.execute(sql`
      SELECT secret_version AS "secretVersion", secret_rotated_at AS "secretRotatedAt"
      FROM telephony_provider_accounts WHERE id = ${accountId}
    `) as unknown as Array<{ secretVersion: number; secretRotatedAt: Date }>;

    const outcome = await rotation.reencryptBatch("telephony_provider_account_secret", 1, 50);
    expect(outcome.reencrypted).toBeGreaterThanOrEqual(1);
    const [after] = await db.db.execute(sql`
      SELECT secret_ciphertext AS ciphertext, secret_iv AS iv, secret_tag AS tag,
             encryption_key_version AS "keyVersion", secret_version AS "secretVersion",
             secret_rotated_at AS "secretRotatedAt"
      FROM telephony_provider_accounts WHERE id = ${accountId}
    `) as unknown as Array<{
      ciphertext: string; iv: string; tag: string; keyVersion: number;
      secretVersion: number; secretRotatedAt: Date;
    }>;
    expect(after!.keyVersion).toBe(2);
    expect(after!.secretVersion).toBe(1);
    expect(after!.secretRotatedAt).toEqual(before!.secretRotatedAt);
    expect(EncryptionService.withKeyring(ringV2).decrypt(
      after!,
      telephonyProviderAccountSecretAad(orgId, accountId),
    )).toBe(plaintext);
  });

  it("permits retirement only once no row anywhere still needs the key", async () => {
    await rotation.reencryptAll(1, 100);
    const report = await rotation.preflight();
    for (const domain of report.domains) expect(domain.byVersion[1] ?? 0).toBe(0);
    await expect(rotation.assertRetirable(1)).resolves.toBeUndefined();
    // The active key can never be retired, however empty the old one is.
    await expect(rotation.assertRetirable(2)).rejects.toThrow(/active write version/i);
  });

  it("refuses to migrate from a key the deployment does not hold", async () => {
    await expect(rotation.reencryptBatch("organization_credentials", 7, 10)).rejects.toThrow();
  });

  it("registers every encrypted column the schema actually has", async () => {
    // The completeness gate. A new encrypted column that nobody registers would be invisible to
    // the preflight, and the old key would be retired on a count that never included it.
    const columns = await db.db.execute(sql`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name LIKE '%key_version%'
    `) as unknown as Array<{ table_name: string; column_name: string }>;

    const registered = new Set(ENCRYPTED_DOMAINS.map((domain) => `${domain.table}.${domain.keyVersionColumn}`));
    const found = columns.map((row) => `${row.table_name}.${row.column_name}`);
    expect(found.length).toBeGreaterThan(0);
    for (const column of found) expect(registered.has(column), `${column} is not registered`).toBe(true);
    expect(registered.size).toBe(found.length);
  });

  it("re-encrypts a published Tool version header without breaking the version that owns it", async () => {
    /**
     * The defect this closes, end to end.
     *
     * Before Round 3D the runtime compared the frozen snapshot's `encryptedValueHash` against a
     * hash of the LIVE ciphertext. Re-encryption changes every field that hash covers, so a
     * published Tool version rejected its own headers the moment a rotation touched them --
     * key rotation and published Tool headers were mutually exclusive, and the only reason
     * nobody had hit it is that no rotation had been run against a deployment holding both.
     */
    const orgId = "org_rot_tool";
    const toolId = "tool_rot_1";
    const versionId = "tver_rot_1";
    const headerId = "thdr_rot_1";
    const headerValue = "Bearer sk-live-published-tool-header";

    const sealed = EncryptionService.withKeyring(ringV1)
      .encrypt(headerValue, toolVersionHeaderAad(orgId, toolId, versionId, headerId));

    await db.db.execute(sql`
      INSERT INTO organizations (id, name, slug) VALUES (${orgId}, 'Rotation Tool Org', ${orgId})
      ON CONFLICT (id) DO NOTHING
    `);
    // The header's parents. A published Tool version is what the removed comparison was
    // protecting, so the fixture has to be a real one rather than an orphan row.
    await db.db.execute(sql`
      INSERT INTO tools (id, org_id, name, api_type, configuration)
      VALUES (${toolId}, ${orgId}, 'Rotation tool', 'function', '{}'::jsonb)
    `);
    await db.db.execute(sql`
      INSERT INTO tool_versions
        (id, org_id, tool_id, version_number, label, source_revision, snapshot, snapshot_hash,
         published_by_actor_type, published_by_actor_id, published_at)
      VALUES (${versionId}, ${orgId}, ${toolId}, 1, 'v1', 1, '{}'::jsonb,
              ${"0".repeat(64)}, 'user', 'usr_rot', now())
    `);
    await db.db.execute(sql`
      INSERT INTO tool_version_http_headers
        (id, org_id, tool_id, version_id, name, value_ciphertext, value_iv, value_tag,
         key_version, encrypted_value_hash, position, created_at)
      VALUES (${headerId}, ${orgId}, ${toolId}, ${versionId}, 'authorization',
              ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion},
              ${toolVersionEnvelopeHash(sealed)}, 0, now())
    `);

    const outcome = await rotation.reencryptBatch("tool_version_http_headers", 1, 50);
    expect(outcome.reencrypted).toBeGreaterThanOrEqual(1);

    const [row] = await db.db.execute(sql`
      SELECT value_ciphertext AS ciphertext, value_iv AS iv, value_tag AS tag,
             key_version AS "keyVersion", encrypted_value_hash AS "encryptedValueHash"
        FROM tool_version_http_headers WHERE id = ${headerId}
    `) as unknown as Array<{ ciphertext: string; iv: string; tag: string; keyVersion: number; encryptedValueHash: string }>;

    // Moved to the new key, with a genuinely different envelope.
    expect(row!.keyVersion).toBe(2);
    expect(row!.ciphertext).not.toBe(sealed.ciphertext);

    // The AAD binding survived: the same plaintext, still bound to this exact version and row.
    expect(EncryptionService.withKeyring(ringV2).decrypt({
      ciphertext: row!.ciphertext, iv: row!.iv, tag: row!.tag, keyVersion: row!.keyVersion,
    }, toolVersionHeaderAad(orgId, toolId, versionId, headerId))).toBe(headerValue);

    // And the row still agrees with the snapshot it was published under, because neither side
    // of THAT comparison is touched by re-encryption. This is what the runtime still checks.
    expect(row!.encryptedValueHash).toBe(toolVersionEnvelopeHash(sealed));
    // Which is deliberately no longer the hash of the live envelope -- the comparison that
    // used to be made here, and the one that made rotation impossible.
    expect(row!.encryptedValueHash).not.toBe(toolVersionEnvelopeHash({
      ciphertext: row!.ciphertext, iv: row!.iv, tag: row!.tag, keyVersion: row!.keyVersion,
    }));
  });

  it("still refuses every rewrite that is not a re-encryption", async () => {
    // The exemption is shaped, not open. These rows carry published secrets, and the rule they
    // exist under -- an envelope may not be rewritten in place -- has to survive the one hole
    // deliberately cut in it for key rotation.
    const orgId = "org_rot_guard";
    const toolId = "tool_rot_guard";
    const versionId = "tver_rot_guard";
    const headerId = "thdr_rot_guard";
    const sealed = EncryptionService.withKeyring(ringV1)
      .encrypt("Bearer guarded", toolVersionHeaderAad(orgId, toolId, versionId, headerId));

    await db.db.execute(sql`
      INSERT INTO organizations (id, name, slug) VALUES (${orgId}, 'Guard Org', ${orgId})
      ON CONFLICT (id) DO NOTHING
    `);
    await db.db.execute(sql`
      INSERT INTO tools (id, org_id, name, api_type, configuration)
      VALUES (${toolId}, ${orgId}, 'Guard tool', 'function', '{}'::jsonb)
    `);
    await db.db.execute(sql`
      INSERT INTO tool_versions
        (id, org_id, tool_id, version_number, label, source_revision, snapshot, snapshot_hash,
         published_by_actor_type, published_by_actor_id, published_at)
      VALUES (${versionId}, ${orgId}, ${toolId}, 1, 'v1', 1, '{}'::jsonb,
              ${"0".repeat(64)}, 'user', 'usr_guard', now())
    `);
    await db.db.execute(sql`
      INSERT INTO tool_version_http_headers
        (id, org_id, tool_id, version_id, name, value_ciphertext, value_iv, value_tag,
         key_version, encrypted_value_hash, position, created_at)
      VALUES (${headerId}, ${orgId}, ${toolId}, ${versionId}, 'authorization',
              ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion},
              ${toolVersionEnvelopeHash(sealed)}, 0, now())
    `);

    // Drizzle wraps the driver error, so the SQLSTATE lives on `cause`. Asserted on the code
    // rather than the message so this keeps testing the constraint and not its wording.
    const refused = (statement: Promise<unknown>) =>
      expect(statement).rejects.toMatchObject({ cause: { code: "23514" } });

    // An in-place secret swap under the SAME key -- the exact thing the original rule was for,
    // and what an attacker holding the key would otherwise do while leaving the version none
    // the wiser.
    await refused(db.db.execute(sql`
      UPDATE tool_version_http_headers SET value_ciphertext = 'c3dhcHBlZA=='
       WHERE id = ${headerId}
    `));

    // Renaming, reordering, or re-parenting a published header.
    await refused(db.db.execute(sql`UPDATE tool_version_http_headers SET name = 'x-api-key' WHERE id = ${headerId}`));
    await refused(db.db.execute(sql`UPDATE tool_version_http_headers SET position = 5 WHERE id = ${headerId}`));
    await refused(db.db.execute(sql`UPDATE tool_version_http_headers SET version_id = 'tver_other' WHERE id = ${headerId}`));

    // And the published envelope hash, which is the one remaining thing binding this row to
    // the version snapshot that published it.
    await refused(db.db.execute(sql`
      UPDATE tool_version_http_headers SET encrypted_value_hash = ${"1".repeat(64)}
       WHERE id = ${headerId}
    `));

    // The permitted shape still works: same plaintext, new key version.
    const resealed = EncryptionService.withKeyring(ringV2)
      .encrypt("Bearer guarded", toolVersionHeaderAad(orgId, toolId, versionId, headerId));
    await expect(db.db.execute(sql`
      UPDATE tool_version_http_headers
         SET value_ciphertext = ${resealed.ciphertext}, value_iv = ${resealed.iv},
             value_tag = ${resealed.tag}, key_version = ${resealed.keyVersion}
       WHERE id = ${headerId}
    `)).resolves.toBeDefined();
  });
});
