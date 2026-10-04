import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { CredentialService } from "../../src/modules/credentials/credential.service.js";
import {
  PROVIDER_CREDENTIAL_VERIFIER,
  type ProviderCredentialVerifier,
  type ProviderVerificationOutcome,
} from "../../src/modules/credentials/provider-credential-verifier.js";
import { projectedCatalogRows } from "../../src/modules/provider-catalog/provider-registry.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Per-organization provider credentials, against a real backend and a real PostgreSQL.
 *
 * A large part of this file writes directly to PostgreSQL, past every service, Zod schema and
 * guard, because a constraint only matters if something actually attempts to violate it. The
 * behaviour under test is CHECK evaluation, a catalogue-lookup trigger, a partial unique index,
 * a monotonicity trigger and row locking -- none of which an in-memory fake can host.
 *
 * The verifier is a controllable double throughout. A suite whose result depends on OpenAI
 * being reachable is not a test, and probing a real provider from CI would send traffic to a
 * third party on every run.
 */

const PASSWORD = "correct-horse-battery-staple";

let app: NestFastifyApplication;
let sql: ReturnType<typeof postgres>;
let cookie: string;
let orgId: string;

/** The answer the injected verifier gives until a test says otherwise. */
let nextOutcome: ProviderVerificationOutcome = { outcome: "valid" };
/** Every secret handed to the verifier, so a test can prove what was and was not transmitted. */
let probedSecrets: string[] = [];

function inject(options: any) {
  return app.getHttpAdapter().getInstance().inject(options);
}

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

/** Errors are enveloped, so a bare `.code` read would silently assert undefined === undefined. */
function errorCode(response: { body: string }): string | undefined {
  return json<any>(response).error?.code;
}

/** Fails with the response body rather than letting `undefined.id` surface much later. */
function expectCreated(response: { statusCode: number; body: string }): any {
  if (response.statusCode !== 201) {
    throw new Error(`expected 201, got ${response.statusCode}: ${response.body}`);
  }
  return json<any>(response);
}

async function signup(email: string, organizationName: string) {
  const response = await inject({
    method: "POST",
    url: "/dashboard/v1/auth/signup",
    payload: { email, password: PASSWORD, organizationName },
  });
  if (response.statusCode !== 201 && response.statusCode !== 200) {
    throw new Error(`signup failed: ${response.statusCode} ${response.body}`);
  }
  return { cookie: sessionCookie(response.headers["set-cookie"]), body: json<any>(response) };
}

async function createProviderCredential(overrides: Record<string, unknown> = {}, as = cookie) {
  return inject({
    method: "POST",
    url: "/dashboard/v1/credentials",
    headers: { cookie: as },
    payload: {
      kind: "api_key",
      name: `Key ${Math.random().toString(36).slice(2, 10)}`,
      providerKey: "openai",
      apiKey: `sk-live-${Math.random().toString(36).slice(2, 12)}`,
      ...overrides,
    },
  });
}

/** Inserts a credential row past every application-layer check. */
function rawInsert(overrides: Record<string, unknown>) {
  const suffix = Math.random().toString(36).slice(2, 10);
  const row = {
    id: `cred_raw_${suffix}`,
    org_id: orgId,
    name: `Raw ${suffix}`,
    normalized_name: `raw ${suffix}`,
    family: "provider",
    provider_key: "openai",
    kind: "api_key",
    encryption_enabled: false,
    token_url: null,
    client_id: null,
    scope: null,
    client_secret_ciphertext: "Y2lwaGVy",
    client_secret_iv: "aXY=",
    client_secret_tag: "dGFn",
    key_version: 1,
    ...overrides,
  };
  return sql`INSERT INTO organization_credentials ${sql(row as any)}`;
}

async function rejects(promise: Promise<unknown>, code = "23514") {
  await expect(promise).rejects.toMatchObject({ code });
}

beforeAll(async () => {
  await recreateTestDatabase();
  app = await createIntegrationApp();

  // The container holds one verifier instance, so replacing its method replaces what every
  // code path under test actually calls -- no second wiring that could diverge from production.
  const verifier = app.get<ProviderCredentialVerifier>(PROVIDER_CREDENTIAL_VERIFIER);
  verifier.verify = async (input) => {
    probedSecrets.push(input.secret);
    return nextOutcome;
  };

  const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
  sql = postgres(url, { max: 8, prepare: false });

  const owner = await signup(`owner-${Date.now()}@example.com`, "Provider Credentials Org");
  cookie = owner.cookie;
  orgId = owner.body.organization.id;
});

/**
 * Reset the stub between tests.
 *
 * Without this a test that fails before its own cleanup line leaves `nextOutcome` set to
 * `rejected`, and every later creation returns 422 -- turning one real failure into a dozen
 * misleading ones. That happened while writing this file, which is why it is here.
 */
beforeEach(() => {
  nextOutcome = { outcome: "valid" };
});

afterAll(async () => {
  await sql?.end({ timeout: 5 });
  await app?.close();
});

describe("creating a provider credential", () => {
  it("stores a verified key and never returns the secret", async () => {
    nextOutcome = { outcome: "valid" };
    const apiKey = "sk-live-should-never-come-back";
    const response = await createProviderCredential({ name: "Prod OpenAI", apiKey });
    expect(response.statusCode).toBe(201);
    const created = json<any>(response);

    expect(created).toMatchObject({
      family: "provider",
      providerKey: "openai",
      kind: "api_key",
      verificationStatus: "verified",
      verificationFailureCode: null,
      isDefault: false,
      secretVersion: 1,
      hasClientSecret: true,
    });
    expect(created.verifiedAt).toBeTruthy();
    // Capabilities are DERIVED. One OpenAI account serves models, speech and transcription.
    expect([...created.capabilities].sort()).toEqual(["provider_model", "provider_transcriber", "provider_voice"]);
    // And never a customer-server capability, whatever else the key can do.
    expect(created.capabilities).not.toContain("runtime_server_auth");

    // The secret appears nowhere in the response, under any name.
    expect(JSON.stringify(created)).not.toContain(apiKey);
    // It reached the provider probe, which is the only place it is allowed to go.
    expect(probedSecrets).toContain(apiKey);
  });

  it("stores an unreachable-provider result as unverified WITH a reason, rather than refusing", async () => {
    // Refusing here would mean a customer cannot onboard during someone else's outage.
    // Storing it silently would present an unchecked key as a checked one.
    nextOutcome = { outcome: "inconclusive", failureCode: "provider_unavailable" };
    const created = expectCreated(await createProviderCredential({ name: "During an outage" }));
    expect(created).toMatchObject({
      verificationStatus: "unverified",
      verifiedAt: null,
      verificationFailureCode: "provider_unavailable",
    });
    // "Checked, and could not get an answer" is distinguishable from "never checked".
    expect(created.verificationCheckedAt).toBeTruthy();
  });

  it("keeps a key the provider merely refused permission for, rather than condemning it", async () => {
    // A 403 is not a verdict on the credential for any provider enabled today. Anthropic
    // documents it as "your API key does not have permission to use the specified resource",
    // and Deepgram documents it for "when a project isn't found" -- the exact endpoint probed.
    // A key entitled to run inference but not to list account resources is ordinary, and
    // rejecting it would have the customer re-issuing a credential that was never broken.
    nextOutcome = { outcome: "inconclusive", failureCode: "provider_permission_denied" };
    const stored = expectCreated(await createProviderCredential({ name: "Scoped key" }));
    expect(stored).toMatchObject({
      verificationStatus: "unverified",
      verificationFailureCode: "provider_permission_denied",
      verifiedAt: null,
    });
  });

  it("stores nothing at all when the provider positively rejects the key", async () => {
    nextOutcome = { outcome: "rejected", failureCode: "provider_rejected_key" };
    const before = await sql`SELECT count(*)::int AS n FROM organization_credentials WHERE org_id = ${orgId}`;
    const response = await createProviderCredential({ name: "Revoked key" });
    expect(response.statusCode).toBe(422);
    expect(errorCode(response)).toBe("CREDENTIAL_REJECTED_BY_PROVIDER");
    const after = await sql`SELECT count(*)::int AS n FROM organization_credentials WHERE org_id = ${orgId}`;
    // Not stored-then-marked-bad. A rejected key leaves nothing behind.
    expect(after[0]!.n).toBe(before[0]!.n);
    nextOutcome = { outcome: "valid" };
  });

  it("never puts the secret in the error response for a rejected key", async () => {
    nextOutcome = { outcome: "rejected", failureCode: "provider_rejected_key" };
    const apiKey = "sk-live-rejected-secret-value";
    const response = await createProviderCredential({ name: "Rejected", apiKey });
    expect(response.body).not.toContain(apiKey);
    // A machine-readable code only -- never the provider's response body, which for an
    // authentication failure routinely echoes the key that was just sent to it.
    expect(json<any>(response).error.details).toMatchObject({ providerKey: "openai", failureCode: "provider_rejected_key" });
    nextOutcome = { outcome: "valid" };
  });

  it("refuses a provider that does not accept credentials", async () => {
    for (const providerKey of ["twilio", "whisper", "gemini", "custom", "custom-llm", "acalys", "not-a-provider"]) {
      const response = await createProviderCredential({ providerKey });
      expect(response.statusCode, providerKey).toBe(422);
    }
  });

  it("never probes a provider it refused", async () => {
    probedSecrets = [];
    const apiKey = "sk-live-never-sent-anywhere";
    await createProviderCredential({ providerKey: "twilio", apiKey });
    // Validation runs before verification, so a refused request sends the customer's key
    // nowhere at all.
    expect(probedSecrets).not.toContain(apiKey);
  });
});

describe("the database enforces the family split without the application", () => {
  it("refuses a provider credential whose kind is not api_key", async () => {
    // Defence in depth behind 0031's family/provider CHECK: no row can be both a plausible
    // provider key and a plausible customer-server credential.
    for (const kind of ["oauth2", "hmac", "bearer"]) {
      await rejects(rawInsert({ kind, ...(kind === "oauth2" ? { token_url: "https://x.example.com/t", client_id: "c", scope: "" } : {}) }));
    }
  });

  it("refuses a server-auth credential that claims the api_key kind", async () => {
    await rejects(rawInsert({ family: "server_auth", provider_key: "custom-http", kind: "api_key" }));
  });

  it("refuses a provider credential carrying OAuth2 endpoint configuration", async () => {
    await rejects(rawInsert({ token_url: "https://identity.example.com/token" }));
    await rejects(rawInsert({ client_id: "client-abc" }));
    await rejects(rawInsert({ scope: "" }));
  });

  it("refuses a provider credential for a catalogued provider that accepts none", async () => {
    // 0031's trigger only checked that the provider EXISTS. Every carrier exists too, so
    // without the accepts_credential predicate this would duplicate carrier secrets that
    // already live encrypted and number-bound in the Phone Number domain.
    for (const providerKey of ["twilio", "vonage", "telnyx", "byo-sip", "whisper", "vapi", "gemini", "custom", "tavus"]) {
      await rejects(rawInsert({ provider_key: providerKey }));
    }
  });

  it("keeps the provider-only columns inert for a server-auth credential", async () => {
    const serverAuth = {
      family: "server_auth", provider_key: "custom-http", kind: "bearer",
      token_url: null, client_id: null, scope: null,
    };
    await rejects(rawInsert({ ...serverAuth, is_default: true }));
    await rejects(rawInsert({ ...serverAuth, provider_config: { region: "us-east-1" } }));
    await rejects(rawInsert({ ...serverAuth, verification_status: "verified", verified_at: new Date(), verification_checked_at: new Date() }));
  });

  it("refuses a verification status that contradicts itself", async () => {
    // Verified without a timestamp would be a claim with no evidence.
    await rejects(rawInsert({ verification_status: "verified", verified_at: null, verification_checked_at: new Date() }));
    // Failed without a reason would be a verdict nobody can act on.
    await rejects(rawInsert({ verification_status: "failed", verification_checked_at: new Date(), verification_failure_code: null }));
    // Verified AND failed at once.
    await rejects(rawInsert({ verification_status: "verified", verified_at: new Date(), verification_checked_at: new Date(), verification_failure_code: "provider_rejected_key" }));
    await rejects(rawInsert({ verification_status: "pending" }));
  });

  it("bounds the failure code so an upstream response body cannot be stored in it", async () => {
    await rejects(rawInsert({
      verification_status: "failed",
      verification_checked_at: new Date(),
      verification_failure_code: "<html>your key sk-live-abc is invalid</html>",
    }));
  });

  it("refuses provider configuration that is not an object", async () => {
    await rejects(rawInsert({ provider_config: sql`'"a string"'::jsonb` as never }));
  });
});

describe("secret versioning is database-enforced", () => {
  it("refuses a version that regresses or skips", async () => {
    const created = expectCreated(await createProviderCredential({ name: "Versioned" }));
    await rejects(sql`
      UPDATE organization_credentials SET secret_version = 0, client_secret_ciphertext = 'b3RoZXI='
       WHERE id = ${created.id}
    `);
    await rejects(sql`
      UPDATE organization_credentials SET secret_version = 5, client_secret_ciphertext = 'b3RoZXI='
       WHERE id = ${created.id}
    `);
  });

  it("refuses a version bump that replaces no secret", async () => {
    // Otherwise a row could record a rotation that never happened.
    const created = expectCreated(await createProviderCredential({ name: "Phantom rotation" }));
    await rejects(sql`
      UPDATE organization_credentials SET secret_version = secret_version + 1 WHERE id = ${created.id}
    `);
  });

  it("refuses a secret replacement that does not advance the version", async () => {
    // The converse, and the one that actually corrupts attribution: every record pointing at
    // version N would describe a secret that no longer exists.
    const created = expectCreated(await createProviderCredential({ name: "Silent swap" }));
    await rejects(sql`
      UPDATE organization_credentials SET client_secret_ciphertext = 'c3dhcHBlZA=='
       WHERE id = ${created.id}
    `);
  });

  it("permits an ENCRYPTION KEY re-encryption to leave the version alone", async () => {
    // The distinction the trigger has to make, and got wrong first time. Re-encrypting under
    // a new key changes the ciphertext while the customer's secret is unchanged, so advancing
    // secret_version there would claim a rotation that never happened -- and refusing the
    // write, which is what the first version of this trigger did, breaks key rotation
    // outright. Caught by encryption-rotation.e2e.spec.ts, pinned here.
    const target = expectCreated(await createProviderCredential({ name: "Re-encrypted" }));
    await expect(sql`
      UPDATE organization_credentials
         SET client_secret_ciphertext = 'cmVlbmNyeXB0ZWQ=', client_secret_iv = 'bmV3aXY=',
             client_secret_tag = 'bmV3dGFn', key_version = 2
       WHERE id = ${target.id}
    `).resolves.toBeDefined();
    const [row] = await sql<{ v: number }[]>`
      SELECT secret_version AS v FROM organization_credentials WHERE id = ${target.id}
    `;
    expect(row!.v).toBe(1);
  });

  it("still refuses a secret swap that hides behind a key-version change", async () => {
    // The exemption is shaped, not open: a rotation always stamps secret_rotated_at, so a
    // write that moves the key AND the rotation timestamp is a secret replacement and must
    // still advance the version.
    const target = expectCreated(await createProviderCredential({ name: "Disguised swap" }));
    await rejects(sql`
      UPDATE organization_credentials
         SET client_secret_ciphertext = 'ZGlzZ3Vpc2Vk', key_version = 2, secret_rotated_at = now()
       WHERE id = ${target.id}
    `);
  });

  it("permits a non-secret update to leave the version alone", async () => {
    // Soft deletion, verification results and default promotion all take this path.
    const created = expectCreated(await createProviderCredential({ name: "Metadata only" }));
    await expect(sql`
      UPDATE organization_credentials SET updated_at = now() WHERE id = ${created.id}
    `).resolves.toBeDefined();
  });
});

describe("rotation", () => {
  it("advances the version, replaces the ciphertext and re-records verification", async () => {
    nextOutcome = { outcome: "valid" };
    const created = expectCreated(await createProviderCredential({ name: "Rotate me", apiKey: "sk-live-original" }));
    const [before] = await sql<{ c: string }[]>`
      SELECT client_secret_ciphertext AS c FROM organization_credentials WHERE id = ${created.id}
    `;

    nextOutcome = { outcome: "inconclusive", failureCode: "provider_rate_limited" };
    const rotated = json<any>(await inject({
      method: "POST", url: `/dashboard/v1/credentials/${created.id}/rotate`,
      headers: { cookie }, payload: { secret: "sk-live-replacement" },
    }));

    expect(rotated.id).toBe(created.id);
    expect(rotated.secretVersion).toBe(2);
    // The NEW secret carries the NEW verdict. Leaving the old `verified` in place would
    // report the previous key's verification as though it applied to this one.
    expect(rotated.verificationStatus).toBe("unverified");
    expect(rotated.verificationFailureCode).toBe("provider_rate_limited");
    expect(rotated.verifiedAt).toBeNull();

    const [after] = await sql<{ c: string }[]>`
      SELECT client_secret_ciphertext AS c FROM organization_credentials WHERE id = ${created.id}
    `;
    expect(after!.c).not.toBe(before!.c);
    expect(probedSecrets).toContain("sk-live-replacement");
    nextOutcome = { outcome: "valid" };
  });

  it("leaves a working secret in place when the provider rejects its replacement", async () => {
    nextOutcome = { outcome: "valid" };
    const created = expectCreated(await createProviderCredential({ name: "Keep the good key", apiKey: "sk-live-good" }));
    const [before] = await sql<{ c: string; v: number }[]>`
      SELECT client_secret_ciphertext AS c, secret_version AS v FROM organization_credentials WHERE id = ${created.id}
    `;

    nextOutcome = { outcome: "rejected", failureCode: "provider_rejected_key" };
    const response = await inject({
      method: "POST", url: `/dashboard/v1/credentials/${created.id}/rotate`,
      headers: { cookie }, payload: { secret: "sk-live-typo" },
    });
    expect(response.statusCode).toBe(422);

    const [after] = await sql<{ c: string; v: number }[]>`
      SELECT client_secret_ciphertext AS c, secret_version AS v FROM organization_credentials WHERE id = ${created.id}
    `;
    // Untouched: ciphertext, version and verification state.
    expect(after!.c).toBe(before!.c);
    expect(after!.v).toBe(before!.v);
    const still = json<any>(await inject({ method: "GET", url: "/dashboard/v1/credentials", headers: { cookie } }))
      .find((row: any) => row.id === created.id);
    expect(still.verificationStatus).toBe("verified");
    nextOutcome = { outcome: "valid" };
  });
});

describe("re-verification", () => {
  it("records a provider revoking a key that was previously good", async () => {
    nextOutcome = { outcome: "valid" };
    const created = expectCreated(await createProviderCredential({ name: "Later revoked" }));
    expect(created.verificationStatus).toBe("verified");

    nextOutcome = { outcome: "rejected", failureCode: "provider_rejected_key" };
    const verified = await inject({
      method: "POST", url: `/dashboard/v1/credentials/${created.id}/verify`, headers: { cookie },
    });
    expect(verified.statusCode).toBe(200);
    const body = json<any>(verified);
    // Marked failed, NOT deleted: the customer may be about to fix it at the provider.
    expect(body).toMatchObject({ verificationStatus: "failed", verificationFailureCode: "provider_rejected_key", verifiedAt: null });
    expect(body.secretVersion).toBe(created.secretVersion);
    nextOutcome = { outcome: "valid" };
  });

  it("rescues a credential stored while the provider was unreachable", async () => {
    // The reason this endpoint exists: otherwise such a credential is unverified forever.
    nextOutcome = { outcome: "inconclusive", failureCode: "provider_unavailable" };
    const created = expectCreated(await createProviderCredential({ name: "Stored during an outage" }));
    expect(created.verificationStatus).toBe("unverified");

    nextOutcome = { outcome: "valid" };
    const body = json<any>(await inject({
      method: "POST", url: `/dashboard/v1/credentials/${created.id}/verify`, headers: { cookie },
    }));
    expect(body).toMatchObject({ verificationStatus: "verified", verificationFailureCode: null });
    expect(body.verifiedAt).toBeTruthy();
  });

  it("refuses to probe a customer's own server", async () => {
    const serverAuth = json<any>(await inject({
      method: "POST", url: "/dashboard/v1/credentials", headers: { cookie },
      payload: { kind: "bearer", name: `Customer server ${Math.random()}`, token: "t0ken" },
    }));
    const response = await inject({
      method: "POST", url: `/dashboard/v1/credentials/${serverAuth.id}/verify`, headers: { cookie },
    });
    // Acalys must not send authenticated traffic to a customer's server uninvited.
    expect(response.statusCode).toBe(409);
    expect(errorCode(response)).toBe("CREDENTIAL_NOT_VERIFIABLE");
  });

  it("discards a verdict for a secret that was rotated while the probe was in flight", async () => {
    nextOutcome = { outcome: "valid" };
    const target = expectCreated(await createProviderCredential({ name: "Racing rotation" }));

    // Rotate from inside the probe, so the commit lands while verification is still running.
    const verifier = app.get<ProviderCredentialVerifier>(PROVIDER_CREDENTIAL_VERIFIER);
    const original = verifier.verify;
    // Commits the rotation from INSIDE the probe, so it lands while verification is still in
    // flight -- which is the only way to reach the window this guard exists for.
    verifier.verify = async () => {
      await sql`
        UPDATE organization_credentials
           SET secret_version = secret_version + 1, client_secret_ciphertext = 'cm90YXRlZGNpcGhlcnRleHQ='
         WHERE id = ${target.id}
      `;
      return { outcome: "valid" };
    };

    const response = await inject({
      method: "POST", url: `/dashboard/v1/credentials/${target.id}/verify`, headers: { cookie },
    });
    verifier.verify = original;

    // Attaching the old key's verdict to the new key would report a secret nobody checked as
    // verified. Refusing and asking for another verification is the only honest outcome.
    expect(response.statusCode).toBe(409);
    expect(errorCode(response)).toBe("CREDENTIAL_CHANGED_DURING_VERIFICATION");
  });
});

describe("exactly one default per organization per provider", () => {
  it("is enforced by the database, not only by the service", async () => {
    nextOutcome = { outcome: "valid" };
    const first = expectCreated(await createProviderCredential({ name: "Default A", isDefault: true }));
    expect(first.isDefault).toBe(true);
    await expect(rawInsert({ provider_key: "openai", is_default: true })).rejects.toMatchObject({ code: "23505" });
  });

  it("demotes the incumbent atomically when a new default is created", async () => {
    nextOutcome = { outcome: "valid" };
    const second = expectCreated(await createProviderCredential({ name: "Default B", isDefault: true }));
    expect(second.isDefault).toBe(true);
    const defaults = await sql<{ id: string }[]>`
      SELECT id FROM organization_credentials
       WHERE org_id = ${orgId} AND family = 'provider' AND provider_key = 'openai'
         AND is_default AND deleted_at IS NULL
    `;
    // Never two, and never zero.
    expect(defaults.length).toBe(1);
    expect(defaults[0]!.id).toBe(second.id);
  });

  it("keeps defaults independent across providers", async () => {
    nextOutcome = { outcome: "valid" };
    const anthropic = expectCreated(await createProviderCredential({ name: "Anthropic default", providerKey: "anthropic", isDefault: true }));
    expect(anthropic.isDefault).toBe(true);
    const openaiDefaults = await sql<{ id: string }[]>`
      SELECT id FROM organization_credentials
       WHERE org_id = ${orgId} AND provider_key = 'openai' AND is_default AND deleted_at IS NULL
    `;
    // Promoting an Anthropic key must not disturb which OpenAI account a Call bills.
    expect(openaiDefaults.length).toBe(1);
  });

  it("promotes an existing credential idempotently", async () => {
    nextOutcome = { outcome: "valid" };
    const target = expectCreated(await createProviderCredential({ name: "Promote me", providerKey: "groq" }));
    expect(target.isDefault).toBe(false);

    const first = await inject({ method: "POST", url: `/dashboard/v1/credentials/${target.id}/default`, headers: { cookie } });
    expect(first.statusCode).toBe(200);
    expect(json<any>(first).isDefault).toBe(true);

    const again = await inject({ method: "POST", url: `/dashboard/v1/credentials/${target.id}/default`, headers: { cookie } });
    expect(again.statusCode).toBe(200);
    expect(json<any>(again).isDefault).toBe(true);
  });

  it("survives concurrent promotions without ever producing two defaults", async () => {
    nextOutcome = { outcome: "valid" };
    const candidates = await Promise.all([
      createProviderCredential({ name: "Race A", providerKey: "mistral" }),
      createProviderCredential({ name: "Race B", providerKey: "mistral" }),
      createProviderCredential({ name: "Race C", providerKey: "mistral" }),
    ]).then((responses) => responses.map((response) => json<any>(response).id));

    const results = await Promise.allSettled(candidates.map((id) => inject({
      method: "POST", url: `/dashboard/v1/credentials/${id}/default`, headers: { cookie },
    })));
    // Some may lose the row lock and fail; none may leave the invariant broken.
    expect(results.some((result) => result.status === "fulfilled")).toBe(true);

    const defaults = await sql<{ id: string }[]>`
      SELECT id FROM organization_credentials
       WHERE org_id = ${orgId} AND provider_key = 'mistral' AND is_default AND deleted_at IS NULL
    `;
    expect(defaults.length).toBeLessThanOrEqual(1);
  });

  it("refuses to make a customer-server credential a default", async () => {
    const serverAuth = json<any>(await inject({
      method: "POST", url: "/dashboard/v1/credentials", headers: { cookie },
      payload: { kind: "hmac", name: `Signing ${Math.random()}`, signingSecret: "s3cret" },
    }));
    const response = await inject({
      method: "POST", url: `/dashboard/v1/credentials/${serverAuth.id}/default`, headers: { cookie },
    });
    // A server-auth credential is chosen by explicit reference, never implicitly.
    expect(response.statusCode).toBe(409);
    expect(errorCode(response)).toBe("CREDENTIAL_NOT_DEFAULTABLE");
  });
});

describe("capability eligibility narrows to the right providers", () => {
  it("does not offer a model key where a voice key is required", async () => {
    nextOutcome = { outcome: "valid" };
    const anthropic = expectCreated(await createProviderCredential({ name: "Claude key", providerKey: "anthropic" }));
    const elevenlabs = expectCreated(await createProviderCredential({ name: "Voice key", providerKey: "elevenlabs" }));

    const voice = json<any[]>(await inject({
      method: "GET", url: "/dashboard/v1/credentials?capability=provider_voice", headers: { cookie },
    }));
    expect(voice.some((row) => row.id === elevenlabs.id)).toBe(true);
    // The confusion the capability model exists to prevent: family alone would have offered
    // an Anthropic key as a voice credential, since both are in the `provider` family.
    expect(voice.some((row) => row.id === anthropic.id)).toBe(false);

    const model = json<any[]>(await inject({
      method: "GET", url: "/dashboard/v1/credentials?capability=provider_model", headers: { cookie },
    }));
    expect(model.some((row) => row.id === anthropic.id)).toBe(true);
    expect(model.some((row) => row.id === elevenlabs.id)).toBe(false);
  });

  it("never offers a provider key for a customer-server capability", async () => {
    const eligible = json<any[]>(await inject({
      method: "GET", url: "/dashboard/v1/credentials?capability=runtime_server_auth", headers: { cookie },
    }));
    expect(eligible.every((row) => row.family === "server_auth")).toBe(true);
  });

  it("never offers a customer-server credential for a provider capability", async () => {
    const eligible = json<any[]>(await inject({
      method: "GET", url: "/dashboard/v1/credentials?capability=provider_model", headers: { cookie },
    }));
    // Otherwise a customer's webhook signing secret would be offered as a model provider key.
    expect(eligible.every((row) => row.family === "provider")).toBe(true);
  });
});

describe("tenancy, authorization and disclosure", () => {
  it("returns 404 rather than 403 for another organization's credential", async () => {
    nextOutcome = { outcome: "valid" };
    const mine = expectCreated(await createProviderCredential({ name: "Mine", providerKey: "cartesia" }));
    const stranger = await signup(`stranger-${Date.now()}@example.com`, "Another Org");

    for (const path of ["verify", "default"]) {
      const response = await inject({
        method: "POST", url: `/dashboard/v1/credentials/${mine.id}/${path}`,
        headers: { cookie: stranger.cookie },
      });
      // 404, not 403: a 403 would confirm the id exists somewhere, turning the pair into an
      // existence oracle for other tenants' credential ids.
      expect(response.statusCode, path).toBe(404);
    }

    const missing = await inject({
      method: "POST", url: "/dashboard/v1/credentials/cred_does_not_exist/verify",
      headers: { cookie: stranger.cookie },
    });
    // Indistinguishable from the cross-tenant response.
    expect(missing.statusCode).toBe(404);
  });

  it("keeps the secret out of the audit trail and the outbox", async () => {
    nextOutcome = { outcome: "valid" };
    const apiKey = "sk-live-must-not-be-recorded";
    const created = expectCreated(await createProviderCredential({ name: "Audited", providerKey: "groq", apiKey }));
    await inject({ method: "POST", url: `/dashboard/v1/credentials/${created.id}/verify`, headers: { cookie } });
    await inject({
      method: "POST", url: `/dashboard/v1/credentials/${created.id}/rotate`,
      headers: { cookie }, payload: { secret: "sk-live-also-must-not-be-recorded" },
    });

    const audits = await sql<{ metadata: unknown }[]>`
      SELECT metadata FROM audit_events WHERE org_id = ${orgId} AND resource_id = ${created.id}
    `;
    expect(audits.length).toBeGreaterThan(0);
    const serializedAudit = JSON.stringify(audits);
    expect(serializedAudit).not.toContain(apiKey);
    expect(serializedAudit).not.toContain("sk-live-also-must-not-be-recorded");
    // The OUTCOME is auditable; what was verified is not recordable.
    expect(serializedAudit).toContain("provider");

    const outbox = await sql<{ payload: unknown }[]>`SELECT payload FROM outbox_events WHERE org_id = ${orgId}`;
    const serializedOutbox = JSON.stringify(outbox);
    expect(serializedOutbox).not.toContain(apiKey);
    expect(serializedOutbox).not.toContain("sk-live-also-must-not-be-recorded");
  });

  it("records which secret version a rotation produced, so attribution can name one", async () => {
    nextOutcome = { outcome: "valid" };
    const created = expectCreated(await createProviderCredential({ name: "Attributable", providerKey: "google" }));
    await inject({
      method: "POST", url: `/dashboard/v1/credentials/${created.id}/rotate`,
      headers: { cookie }, payload: { secret: "sk-live-v2" },
    });
    const [audit] = await sql<{ metadata: any }[]>`
      SELECT metadata FROM audit_events
       WHERE org_id = ${orgId} AND resource_id = ${created.id} AND action = 'credential.rotated'
    `;
    expect(audit!.metadata.secretVersion).toBe(2);
    expect(audit!.metadata.providerKey).toBe("google");
  });

  it("requires credential:write to verify or promote, not merely credential:read", async () => {
    nextOutcome = { outcome: "valid" };
    const target = expectCreated(await createProviderCredential({ name: "RBAC target", providerKey: "openrouter" }));

    const viewerEmail = `viewer-${Date.now()}@example.com`;
    const viewer = await signup(viewerEmail, "Viewer Own Org");
    await sql`
      INSERT INTO organization_memberships (org_id, user_id, role, created_at, updated_at)
      VALUES (${orgId}, ${viewer.body.user.id}, 'viewer', now(), now())
    `;
    const login = await inject({
      method: "POST", url: "/dashboard/v1/auth/login", payload: { email: viewerEmail, password: PASSWORD },
    });
    const switched = await inject({
      method: "POST", url: "/dashboard/v1/auth/switch-organization",
      headers: { cookie: sessionCookie(login.headers["set-cookie"]) },
      payload: { organizationId: orgId },
    });
    const viewerCookie = sessionCookie(switched.headers["set-cookie"]) ?? sessionCookie(login.headers["set-cookie"]);

    for (const path of ["verify", "default"]) {
      const denied = await inject({
        method: "POST", url: `/dashboard/v1/credentials/${target.id}/${path}`, headers: { cookie: viewerCookie },
      });
      // Verification sends the customer's key over the network and mutates stored state. It
      // reads like a read and is not one.
      expect(denied.statusCode, path).toBe(403);
    }
  });

  it("decrypts a credential written under a rotated key version", async () => {
    // The defect this closes was a `keyVersion !== 1` rejection, recorded as an open release
    // risk: it refused a legitimately rotated credential this deployment CAN decrypt, which is
    // exactly the state the encryption-rotation tooling produces.
    const serverAuth = json<any>(await inject({
      method: "POST", url: "/dashboard/v1/credentials", headers: { cookie },
      payload: {
        kind: "oauth2", name: `Rotated key version ${Math.random()}`,
        tokenUrl: "https://identity.example.com/oauth/token", clientId: "client-abc", clientSecret: "oauth-secret",
      },
    }));
    // Claim a key version this deployment does not hold, which is what a half-finished key
    // rotation looks like from a reader's side.
    await sql`UPDATE organization_credentials SET key_version = 7 WHERE id = ${serverAuth.id}`;
    await expect(app.get(CredentialService).resolveClientSecret(orgId, serverAuth.id))
      .rejects.toMatchObject({ code: "CREDENTIAL_KEY_VERSION_UNSUPPORTED" });

    // Back on a version the keyring holds, it decrypts -- the guard never was about version 1.
    await sql`UPDATE organization_credentials SET key_version = 1 WHERE id = ${serverAuth.id}`;
    const resolved = await app.get(CredentialService).resolveClientSecret(orgId, serverAuth.id);
    expect(resolved.clientSecret).toBe("oauth-secret");
  });
});

describe("the provider catalogue reports what a deployment can actually do", () => {
  it("tells a client which providers accept a credential", async () => {
    const rows = json<any[]>(await inject({
      method: "GET", url: "/dashboard/v1/catalog/providers?kind=model", headers: { cookie },
    }));
    const byKey = new Map(rows.map((row) => [row.key, row]));
    expect(byKey.get("openai")).toMatchObject({ acceptsCredential: true, executable: true, selectable: true });
    // Catalogued and credential-bearing, but no adapter drives it yet: holding the key is
    // meaningful, and admission must still refuse a Call rather than start one it cannot end.
    expect(byKey.get("anthropic")).toMatchObject({ acceptsCredential: true, executable: false, selectable: true });
    expect(byKey.get("custom-llm")).toMatchObject({ acceptsCredential: false });
    expect(byKey.get("openai")?.credentialFields).toEqual([
      { name: "apiKey", label: "API Key", secret: true, required: true, maxLength: 8192 },
    ]);
  });

  it("serves the two provider categories the catalogue previously had no room for", async () => {
    for (const kind of ["cloud", "observability"]) {
      const rows = json<any[]>(await inject({
        method: "GET", url: `/dashboard/v1/catalog/providers?kind=${kind}`, headers: { cookie },
      }));
      expect(rows.length, kind).toBeGreaterThan(0);
      expect(rows.every((row) => row.kind === kind), kind).toBe(true);
    }
  });

  it("lists the managed voice provider the runtime actually drives, and not its superseded twin", async () => {
    const rows = json<any[]>(await inject({
      method: "GET", url: "/dashboard/v1/catalog/providers?kind=voice", headers: { cookie },
    }));
    const keys = rows.map((row) => row.key);
    expect(keys).toContain("acalys");
    // `vapi` is de-listed: it was catalogued while no adapter had ever driven it, so it
    // advertised a provider every Call would refuse.
    expect(keys).not.toContain("vapi");
    expect(rows.find((row) => row.key === "acalys")).toMatchObject({ executable: true, acceptsCredential: false });
  });

  it("never reports a phone provider as credential-bearing", async () => {
    const rows = json<any[]>(await inject({
      method: "GET", url: "/dashboard/v1/catalog/providers?kind=phone", headers: { cookie },
    }));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.acceptsCredential === false)).toBe(true);
    const byKey = new Map(rows.map((row) => [row.key, row]));
    expect(byKey.get("twilio")?.phoneNumberCapabilities).toEqual({
      registration: { available: true, reasonCode: null },
      inboundVoice: true,
      outboundVoice: false,
      // T7 4a: SMS send, delivery reports and inbound texts on Twilio numbers.
      sms: true,
    });
    // Telnyx takes numbers and answers their calls; it does not place calls yet. SMS phase 3B: US texts.
    expect(byKey.get("telnyx")?.phoneNumberCapabilities).toEqual({
      registration: { available: true, reasonCode: null },
      inboundVoice: true,
      outboundVoice: false,
      sms: true,
    });
    for (const provider of ["acalys", "acalys-sip", "byo-sip"]) {
      expect(byKey.get(provider)?.phoneNumberCapabilities.registration, provider)
        .toMatchObject({ available: false });
    }
  });
});

describe("the registry and its catalogue projection have not drifted", () => {
  /**
   * The whole arrangement rests on `provider_catalog_entries` being a projection of
   * `provider-registry.ts`. That is a claim about two artifacts maintained in different
   * languages by different edits -- exactly the kind of claim that quietly stops being true.
   *
   * Modelled on the completeness test guarding `encrypted-domain-registry.ts`, which exists
   * because adding an encrypted column without registering it is the failure that file
   * prevents. Same failure shape here: adding a provider to one and not the other.
   */
  it("stores exactly the rows the registry projects, with matching identity", async () => {
    const rows = await sql<{
      id: string; kind: string; provider_key: string; display_name: string;
      sort_order: number; enabled: boolean; accepts_credential: boolean;
    }[]>`
      SELECT id, kind, provider_key, display_name, sort_order, enabled, accepts_credential
        FROM provider_catalog_entries ORDER BY id
    `;
    const projected = [...projectedCatalogRows()].sort((a, b) => a.id.localeCompare(b.id));

    expect(rows.map((row) => row.id)).toEqual(projected.map((row) => row.id));

    for (const [index, row] of rows.entries()) {
      const expected = projected[index]!;
      expect({
        kind: row.kind,
        providerKey: row.provider_key,
        displayName: row.display_name,
        sortOrder: row.sort_order,
        enabled: row.enabled,
        acceptsCredential: row.accepts_credential,
      }, row.id).toEqual({
        kind: expected.kind,
        providerKey: expected.providerKey,
        displayName: expected.displayName,
        sortOrder: expected.sortOrder,
        enabled: expected.enabled,
        acceptsCredential: expected.acceptsCredential,
      });
    }
  });

  it("marks a provider credential-bearing in the database exactly when the registry has a probe", async () => {
    // The database is what actually refuses the insert, so a registry that enabled a provider
    // the column had not would produce a connect flow the database rejects -- and the reverse
    // would let a credential be stored for a provider nothing can verify.
    const rows = await sql<{ provider_key: string; accepts_credential: boolean }[]>`
      SELECT DISTINCT provider_key, accepts_credential FROM provider_catalog_entries ORDER BY provider_key
    `;
    for (const row of rows) {
      const projected = projectedCatalogRows().find((entry) => entry.providerKey === row.provider_key);
      expect(row.accepts_credential, row.provider_key).toBe(projected!.acceptsCredential);
    }
  });
});
