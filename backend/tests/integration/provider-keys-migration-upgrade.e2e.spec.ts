import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import postgres from "postgres";
import { projectedCatalogRows } from "../../src/modules/provider-catalog/provider-registry.js";

/**
 * Migration 0089 against a REAL, POPULATED database.
 *
 * 0089 moves stored credentials, quotas and usage counters from `gemini` to `google`. On an empty
 * schema that is a no-op that cannot fail, which is exactly why every other suite proves nothing
 * about it. This builds a database at 0088, seeds the shapes a deployment could hold -- a verified
 * default credential, a soft-deleted one, a second organization, a quota with its running counter,
 * immutable usage history -- applies 0089, and checks each row column by column.
 *
 * SCOPE: organizations, organization_credentials, organization_provider_quotas,
 * provider_usage_counters, provider_usage_events and provider_catalog_entries -- the tables 0089
 * reads or writes. `call_runtime_resolutions` is not seeded: `gemini` was never executable, so no
 * Call could have frozen it, and seeding a row the platform cannot produce would prove nothing.
 */

const MIGRATIONS = path.resolve(import.meta.dirname, "../../migrations");
const UPGRADE_DATABASE = "acalys_provider_keys_upgrade";
const ADMIN_URL = process.env.TEST_DATABASE_URL ?? "postgres://acalys:acalys@127.0.0.1:5432/acalys_test";

const PRE_ROUND_HEAD = 88;
const ROUND_MIGRATION = "0089_provider_keys_google_tavus_custom.sql";

const ORG_A = "org_keys_upgrade_a";
const ORG_B = "org_keys_upgrade_b";

/** Every column except the two 0089 is allowed to change. */
const UNCHANGED_COLUMNS = [
  "id", "org_id", "name", "normalized_name", "family", "kind", "client_secret_ciphertext", "client_secret_iv",
  "client_secret_tag", "key_version", "secret_version", "is_default", "verification_status", "verified_at",
  "verification_checked_at", "verification_failure_code", "provider_config", "deleted_at", "created_at",
  "secret_rotated_at", "encryption_enabled",
] as const;

function upgradeUrl(): string {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${UPGRADE_DATABASE}`;
  return url.toString();
}

type CredentialRow = Record<string, unknown> & { id: string; provider_key: string; updated_at: Date };

describe.sequential("migration 0089 upgrades an existing deployment's provider keys", () => {
  let sql: ReturnType<typeof postgres>;
  let before: Map<string, CredentialRow>;

  const credentials = async () =>
    new Map((await sql<CredentialRow[]>`SELECT * FROM organization_credentials ORDER BY id`).map((row) => [row.id, row]));

  const rawCredential = (overrides: Record<string, unknown>) => sql`
    INSERT INTO organization_credentials ${sql({
      id: `cred_keys_${Math.random().toString(36).slice(2, 10)}`,
      org_id: ORG_A,
      name: "Raw",
      normalized_name: `raw ${Math.random().toString(36).slice(2, 10)}`,
      family: "provider",
      provider_key: "google",
      kind: "api_key",
      client_secret_ciphertext: "Y2lwaGVy",
      client_secret_iv: "aXY=",
      client_secret_tag: "dGFn",
      ...overrides,
    } as never)}
  `;

  beforeAll(async () => {
    const admin = postgres(ADMIN_URL, { max: 1, prepare: false });
    try {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${UPGRADE_DATABASE}`);
      await admin.unsafe(`CREATE DATABASE ${UPGRADE_DATABASE}`);
    } finally {
      await admin.end({ timeout: 5 });
    }

    sql = postgres(upgradeUrl(), { max: 1, prepare: false });
    for (const name of (await readdir(MIGRATIONS)).filter((file) => file.endsWith(".sql")).sort()) {
      if (Number(name.slice(0, 4)) > PRE_ROUND_HEAD) break;
      await sql.unsafe(await readFile(path.join(MIGRATIONS, name), "utf8"));
    }
  }, 240_000);

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  it("seeds the provider state a real deployment could already hold", async () => {
    await sql.unsafe(`
      BEGIN;
      INSERT INTO organizations (id, name, slug) VALUES
        ('${ORG_A}', 'Keys Upgrade A', 'keys-upgrade-a'),
        ('${ORG_B}', 'Keys Upgrade B', 'keys-upgrade-b');

      -- Organization A: a verified default Gemini key, a soft-deleted one, and an unrelated
      -- OpenAI default that must not be touched at all.
      INSERT INTO organization_credentials (id, org_id, name, normalized_name, family, provider_key, kind,
        client_secret_ciphertext, client_secret_iv, client_secret_tag, key_version, secret_version,
        is_default, verification_status, verified_at, verification_checked_at, provider_config, created_at)
      VALUES
        ('cred_gemini_default', '${ORG_A}', 'Gemini prod', 'gemini prod', 'provider', 'gemini', 'api_key',
         'Y2lwaGVyLWE=', 'aXYtYQ==', 'dGFnLWE=', 1, 3, true, 'verified', now() - interval '2 days',
         now() - interval '1 day', '{}', now() - interval '30 days'),
        ('cred_openai_default', '${ORG_A}', 'OpenAI prod', 'openai prod', 'provider', 'openai', 'api_key',
         'Y2lwaGVyLWI=', 'aXYtYg==', 'dGFnLWI=', 1, 1, true, 'unverified', NULL, NULL, '{}', now() - interval '30 days');
      INSERT INTO organization_credentials (id, org_id, name, normalized_name, family, provider_key, kind,
        client_secret_ciphertext, client_secret_iv, client_secret_tag, deleted_at)
      VALUES ('cred_gemini_deleted', '${ORG_A}', 'Gemini old', 'gemini old', 'provider', 'gemini', 'api_key',
              'Y2lwaGVyLWM=', 'aXYtYw==', 'dGFnLWM=', now() - interval '10 days');

      -- Organization B: an unverified, non-default Gemini key.
      INSERT INTO organization_credentials (id, org_id, name, normalized_name, family, provider_key, kind,
        client_secret_ciphertext, client_secret_iv, client_secret_tag)
      VALUES ('cred_gemini_b', '${ORG_B}', 'Gemini', 'gemini', 'provider', 'gemini', 'api_key',
              'Y2lwaGVyLWQ=', 'aXYtZA==', 'dGFnLWQ=');

      INSERT INTO organization_provider_quotas (org_id, provider_key, unit, window_kind, limit_quantity) VALUES
        ('${ORG_A}', 'gemini', 'tokens', 'month', 1000000),
        ('${ORG_A}', 'openai', 'tokens', 'month', 5);
      INSERT INTO provider_usage_counters (org_id, provider_key, unit, window_kind, window_start, quantity) VALUES
        ('${ORG_A}', 'gemini', 'tokens', 'month', date_trunc('month', now()), 4242);
      -- Immutable history under the key that existed at the time.
      INSERT INTO provider_usage_events (id, org_id, provider_key, unit, quantity, account_kind, resource_kind, resource_id)
      VALUES ('usage_keys_gemini', '${ORG_A}', 'gemini', 'tokens', 4242, 'platform', 'call', 'call_keys_history');
      COMMIT;
    `);
    before = await credentials();
    expect(before.size).toBe(4);
  });

  it("applies 0089", async () => {
    await sql.begin(async (tx) => {
      await tx.unsafe(await readFile(path.join(MIGRATIONS, ROUND_MIGRATION), "utf8"));
    });
  });

  it("moves every Gemini credential to google, changing nothing else about it", async () => {
    const after = await credentials();
    expect([...after.keys()]).toEqual([...before.keys()]);

    for (const id of ["cred_gemini_default", "cred_gemini_deleted", "cred_gemini_b"]) {
      const was = before.get(id)!;
      const now = after.get(id)!;
      expect(now.provider_key, id).toBe("google");
      for (const column of UNCHANGED_COLUMNS) expect(now[column], `${id}.${column}`).toEqual(was[column]);
    }
  });

  it("leaves a credential for any other provider byte-for-byte untouched", async () => {
    const after = await credentials();
    expect(after.get("cred_openai_default")).toEqual(before.get("cred_openai_default"));
  });

  it("moves the Gemini quota and its running counter together, and leaves history alone", async () => {
    const quotas = await sql<{ provider_key: string; limit_quantity: string }[]>`
      SELECT provider_key, limit_quantity FROM organization_provider_quotas WHERE org_id = ${ORG_A} ORDER BY provider_key
    `;
    expect(quotas.map((row) => [row.provider_key, Number(row.limit_quantity)])).toEqual([["google", 1000000], ["openai", 5]]);

    const counters = await sql<{ provider_key: string; quantity: string }[]>`
      SELECT provider_key, quantity FROM provider_usage_counters WHERE org_id = ${ORG_A}
    `;
    // A quota check reads this total. Leaving it under gemini would reset a moved limit to zero used.
    expect(counters.map((row) => [row.provider_key, Number(row.quantity)])).toEqual([["google", 4242]]);

    const [event] = await sql<{ provider_key: string }[]>`SELECT provider_key FROM provider_usage_events WHERE id = 'usage_keys_gemini'`;
    expect(event!.provider_key).toBe("gemini");
  });

  it("refuses a new Gemini credential, and accepts a Google one", async () => {
    await expect(rawCredential({ provider_key: "gemini" })).rejects.toMatchObject({ code: "23514" });
    await rawCredential({ org_id: ORG_B });
  });

  it("counts a moved default as the organization's Google default", async () => {
    // The partial unique index on (org_id, provider_key) for defaults must see the moved row, or an
    // organization could end up with two Google defaults and no single answer to "which key".
    await expect(rawCredential({ is_default: true })).rejects.toMatchObject({ code: "23505" });
  });

  it("refuses credentials for the new tavus and custom rows", async () => {
    for (const providerKey of ["tavus", "custom"]) {
      await expect(rawCredential({ provider_key: providerKey }), providerKey).rejects.toMatchObject({ code: "23514" });
    }
  });

  it("leaves the upgraded catalogue identical to the registry's projection", async () => {
    // The fresh-schema sync test proves a new database matches the registry. This proves an
    // upgraded one does too, which is the database that actually exists in production.
    const rows = await sql<{ id: string; kind: string; provider_key: string; display_name: string; sort_order: number; enabled: boolean; accepts_credential: boolean }[]>`
      SELECT id, kind, provider_key, display_name, sort_order, enabled, accepts_credential FROM provider_catalog_entries ORDER BY id
    `;
    const projected = [...projectedCatalogRows()].sort((a, b) => a.id.localeCompare(b.id));
    expect(rows.map((row) => row.id)).toEqual(projected.map((row) => row.id));
    for (const [index, row] of rows.entries()) {
      const expected = projected[index]!;
      expect({
        kind: row.kind, providerKey: row.provider_key, displayName: row.display_name,
        sortOrder: row.sort_order, enabled: row.enabled, acceptsCredential: row.accepts_credential,
      }, row.id).toEqual({
        kind: expected.kind, providerKey: expected.providerKey, displayName: expected.displayName,
        sortOrder: expected.sortOrder, enabled: expected.enabled, acceptsCredential: expected.acceptsCredential,
      });
    }
  });
});
