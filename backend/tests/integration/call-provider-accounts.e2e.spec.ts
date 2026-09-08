import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import {
  PROVIDER_CREDENTIAL_VERIFIER,
  type ProviderCredentialVerifier,
  type ProviderVerificationOutcome,
} from "../../src/modules/credentials/provider-credential-verifier.js";
import { CallDispatcherService } from "../../src/modules/calls/call-dispatcher.service.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Which provider account a Call is admitted against, frozen at admission.
 *
 * Against a real backend and a real PostgreSQL, because the behaviour under test is a trigger
 * that judges an immutable row, a partial unique index deciding which credential is the
 * default, and a freeze that has to happen in the same transaction as the Assistant version.
 *
 * A large part of this writes directly to PostgreSQL, past every service, to prove that the
 * closed key allowlist and the reference checks hold against something that is genuinely
 * trying to violate them.
 */

const PASSWORD = "correct-horse-battery-staple";

let app: NestFastifyApplication;
let sql: ReturnType<typeof postgres>;
let cookie: string;
let orgId: string;
let assistantId: string;
const phoneNumberId = "pn_provider_accounts";
let nextOutcome: ProviderVerificationOutcome = { outcome: "valid" };

function inject(options: any) {
  return app.getHttpAdapter().getInstance().inject(options);
}

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

function errorCode(response: { body: string }): string | undefined {
  return json<any>(response).error?.code;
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

/** An Assistant published on the defaults, which are providers this deployment can drive. */
async function publishedAssistant(name: string): Promise<string> {
  const created = await inject({
    method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name },
  });
  if (created.statusCode !== 201) throw new Error(`assistant create failed: ${created.body}`);
  const assistant = json<any>(created);
  const published = await inject({
    method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
    headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
  });
  if (published.statusCode !== 200) throw new Error(`publish failed: ${published.body}`);
  return assistant.id;
}

async function createCall(overrides: Record<string, unknown> = {}) {
  return inject({
    method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
    payload: { transport: { type: "web" }, assistantId, ...overrides },
  });
}

async function createProviderCredential(providerKey: string, overrides: Record<string, unknown> = {}) {
  const response = await inject({
    method: "POST", url: "/dashboard/v1/credentials", headers: { cookie },
    payload: {
      kind: "api_key",
      name: `${providerKey} ${Math.random().toString(36).slice(2, 10)}`,
      providerKey,
      apiKey: `sk-live-${Math.random().toString(36).slice(2, 12)}`,
      isDefault: true,
      ...overrides,
    },
  });
  if (response.statusCode !== 201) throw new Error(`credential create failed: ${response.body}`);
  return json<any>(response);
}

/** Fails with the response body rather than letting `undefined.id` surface much later. */
async function createdCall(overrides: Record<string, unknown> = {}) {
  const response = await createCall(overrides);
  if (response.statusCode !== 201) {
    throw new Error(`expected 201, got ${response.statusCode}: ${response.body}`);
  }
  return json<any>(response);
}

async function frozenAccounts(callId: string) {
  const [row] = await sql<{ provider_credentials: any[]; warnings: any[] }[]>`
    SELECT provider_credentials, warnings FROM call_runtime_resolutions WHERE call_id = ${callId}
  `;
  return row;
}

beforeAll(async () => {
  await recreateTestDatabase();
  app = await createIntegrationApp();
  const verifier = app.get<ProviderCredentialVerifier>(PROVIDER_CREDENTIAL_VERIFIER);
  verifier.verify = async () => nextOutcome;

  const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
  sql = postgres(url, { max: 8, prepare: false });

  const owner = await signup(`owner-${Date.now()}@example.com`, "Provider Account Org");
  cookie = owner.cookie;
  orgId = owner.body.organization.id;
  assistantId = await publishedAssistant("Account Test Assistant");
  await sql`
    INSERT INTO phone_numbers (id, org_id, provider, number, name)
    VALUES (${phoneNumberId}, ${orgId}, 'twilio', '+14155550188', 'Owned number')
  `;
});

beforeEach(() => { nextOutcome = { outcome: "valid" }; });

afterAll(async () => {
  await sql?.end({ timeout: 5 });
  await app?.close();
});

describe("an organization with no credentials keeps working", () => {
  it("falls back to the platform account, and records that it did", async () => {
    // The compatibility path, and the reason this is a fallback rather than a refusal: every
    // organization that existed before Round 1 has no provider credential at all.
    const created = await createCall();
    expect(created.statusCode).toBe(201);
    const call = json<any>(created);

    const row = await frozenAccounts(call.id);
    const byProvider = new Map(row!.provider_credentials.map((entry: any) => [entry.providerKey, entry]));
    expect([...byProvider.keys()].sort()).toEqual(["deepgram", "openai"]);
    expect(byProvider.get("openai")).toEqual({
      providerKey: "openai", source: "platform", platformAccount: "openai",
    });
    expect(byProvider.get("deepgram")).toEqual({
      providerKey: "deepgram", source: "platform", platformAccount: "deepgram",
    });
    // No credential to be unverified about.
    expect(row!.warnings.some((w: any) => w.code === "PROVIDER_CREDENTIAL_UNVERIFIED")).toBe(false);
  });
});

describe("an organization that brings its own key", () => {
  it("freezes the reference and the secret version, and never the material", async () => {
    nextOutcome = { outcome: "valid" };
    const credential = await createProviderCredential("openai");

    const call = await createdCall();
    const row = await frozenAccounts(call.id);
    const openai = row!.provider_credentials.find((entry: any) => entry.providerKey === "openai");

    expect(openai).toEqual({
      providerKey: "openai",
      source: "organization",
      credentialId: credential.id,
      secretVersion: 1,
    });
    // Deepgram still falls back: the organization brought only an OpenAI key.
    const deepgram = row!.provider_credentials.find((entry: any) => entry.providerKey === "deepgram");
    expect(deepgram.source).toBe("platform");

    // Nothing resembling material anywhere in the frozen row.
    const serialized = JSON.stringify(row!.provider_credentials).toLowerCase();
    for (const forbidden of ["ciphertext", "apikey", "sk-live", "plaintext"]) {
      expect(serialized, forbidden).not.toContain(forbidden);
    }
  });

  it("keeps the frozen account after the credential is rotated", async () => {
    // The reference is frozen, not the material. A rotation moves the credential's secret
    // version and legitimately leaves this row describing the one that was current at
    // admission -- which is what makes attribution able to say "admitted under v1".
    const credential = await createProviderCredential("openai");
    const call = await createdCall();
    const before = await frozenAccounts(call.id);
    expect(before!.provider_credentials.find((e: any) => e.providerKey === "openai").secretVersion).toBe(1);

    const rotated = await inject({
      method: "POST", url: `/dashboard/v1/credentials/${credential.id}/rotate`,
      headers: { cookie }, payload: { secret: "sk-live-rotated-value" },
    });
    expect(rotated.statusCode).toBe(200);
    expect(json<any>(rotated).secretVersion).toBe(2);

    const after = await frozenAccounts(call.id);
    // Unchanged: the resolution is immutable, and the Call still bills the same account.
    expect(after!.provider_credentials).toEqual(before!.provider_credentials);
  });

  it("keeps the frozen reference after the credential is deleted", async () => {
    const credential = await createProviderCredential("openai");
    const call = await createdCall();
    const before = await frozenAccounts(call.id);

    const deleted = await inject({
      method: "DELETE", url: `/dashboard/v1/credentials/${credential.id}`, headers: { cookie },
    });
    expect(deleted.statusCode).toBe(204);

    const after = await frozenAccounts(call.id);
    // History is not rewritten by a later deletion: the Call really was admitted against it.
    expect(after!.provider_credentials).toEqual(before!.provider_credentials);
  });

  it("records a durable warning when the credential was never confirmed", async () => {
    // Round 1 stores an unverified key rather than blocking onboarding during a provider
    // outage. Refusing here would make that decision pointless; saying nothing would leave an
    // operator with no explanation when the Call fails at its first synthesis.
    nextOutcome = { outcome: "inconclusive", failureCode: "provider_unavailable" };
    await createProviderCredential("openai");

    const call = await createdCall();
    const row = await frozenAccounts(call.id);
    expect(row!.warnings).toContainEqual({
      code: "PROVIDER_CREDENTIAL_UNVERIFIED",
      message: "This Call was admitted against a provider credential that has not been verified against its provider.",
    });
    expect(row!.provider_credentials.find((e: any) => e.providerKey === "openai").source).toBe("organization");
  });
});

describe("a credential the provider rejected stops the Call at admission", () => {
  it("refuses rather than failing in front of a customer mid-sentence", async () => {
    const credential = await createProviderCredential("openai");
    // Drive it to `failed` the only way the API can: re-verification against a provider that
    // now rejects it. Creation cannot produce this state, because a rejected key is never
    // stored in the first place.
    nextOutcome = { outcome: "rejected", failureCode: "provider_rejected_key" };
    const verified = await inject({
      method: "POST", url: `/dashboard/v1/credentials/${credential.id}/verify`, headers: { cookie },
    });
    expect(json<any>(verified).verificationStatus).toBe("failed");

    const countCalls = async () => {
      const [row] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM calls WHERE org_id = ${orgId}`;
      return row!.n;
    };

    try {
      const before = await countCalls();
      const refused = await createCall();
      expect(refused.statusCode).toBe(422);
      expect(errorCode(refused)).toBe("PROVIDER_CREDENTIAL_REJECTED");
      // Nothing left behind: a refused admission creates no Call at all.
      expect(await countCalls()).toBe(before);
    } finally {
      // In `finally` deliberately. An assertion failing above must not leave a rejected
      // credential as this organization's default, or every later test in the file fails for a
      // reason that has nothing to do with what it was testing -- which is exactly what
      // happened while writing this.
      await inject({ method: "DELETE", url: `/dashboard/v1/credentials/${credential.id}`, headers: { cookie } });
    }
  });
});

describe("the database refuses a frozen account the application would never write", () => {
  /** The published version every raw resolution below claims, read once. */
  let publishedVersion: { id: string; label: string };

  beforeAll(async () => {
    const [row] = await sql<{ id: string; label: string }[]>`
      SELECT id, label FROM assistant_versions
       WHERE assistant_id = ${assistantId} AND published_at IS NOT NULL
       ORDER BY published_at DESC LIMIT 1
    `;
    publishedVersion = row!;
  });

  /**
   * Builds a resolution row directly, so nothing stands between it and the trigger.
   *
   * A SCHEDULED Call is the vehicle, because it is the one admission path that creates no
   * resolution of its own -- the dispatcher writes it later, and dead-letters a scheduled Call
   * that already has one. An earlier version of this helper created an ordinary Call and
   * deleted its resolution first; `reject_call_dispatch_history_delete` refuses that, so every
   * rejection below was really the DELETE failing and none of them tested the validator at all.
   * The "accepts the shape the application actually writes" case is what exposed it.
   */
  async function rawResolution(providerCredentials: unknown) {
    const scheduled = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: {
        assistantId,
        phoneNumberId,
        customer: { number: "+14155550199" },
        schedulePlan: { earliestAt: new Date(Date.now() + 3_600_000).toISOString() },
      },
    });
    if (scheduled.statusCode !== 201) throw new Error(`scheduled call failed: ${scheduled.body}`);
    const call = json<any>(scheduled);
    return sql`
      INSERT INTO call_runtime_resolutions
        (id, org_id, call_id, assistant_id, assistant_version_id, assistant_version_label,
         selected_by, provider_credentials, resolved_at, created_at)
      VALUES (${`res_${Math.random().toString(36).slice(2, 10)}`}, ${orgId}, ${call.id}, ${assistantId},
              ${publishedVersion.id}, ${publishedVersion.label},
              'current', ${sql.json(providerCredentials as never)}, now(), now())
    `;
  }

  /**
   * Asserts the rejection AND what it was rejected for.
   *
   * The reason matters more than usual here: these tests spent one iteration passing because a
   * DELETE was failing rather than the INSERT being validated. A message assertion makes a
   * rejection-for-the-wrong-reason fail loudly instead of reading as coverage.
   */
  const rejects = (promise: Promise<unknown>, reason: RegExp) =>
    expect(promise).rejects.toMatchObject({ code: "23514", message: expect.stringMatching(reason) });

  it("refuses credential material smuggled into a frozen entry", async () => {
    // The closed allowlist, tested by something actually trying to violate it.
    await rejects(rawResolution([{
      providerKey: "openai", source: "platform", platformAccount: "openai", apiKey: "sk-live-leaked",
    }]), /may not contain credential material/);
    await rejects(rawResolution([{
      providerKey: "openai", source: "organization", credentialId: "cred_x", secretVersion: 1,
      clientSecretCiphertext: "Y2lwaGVy",
    }]), /may not contain credential material/);
  });

  it("refuses an unknown source", async () => {
    await rejects(rawResolution([{ providerKey: "openai", source: "guessed" }]), /source must be organization or platform/);
  });

  it("refuses a platform entry that also claims a credential", async () => {
    await rejects(rawResolution([{
      providerKey: "openai", source: "platform", platformAccount: "openai", credentialId: "cred_x",
    }]), /must not reference an organization credential/);
  });

  it("refuses a platform entry that names no account", async () => {
    await rejects(rawResolution([{ providerKey: "openai", source: "platform" }]), /must name the Acalys account/);
    await rejects(
      rawResolution([{ providerKey: "openai", source: "platform", platformAccount: "elevenlabs" }]),
      /must name the Acalys account/,
    );
  });

  it("refuses an organization entry naming a credential that does not exist", async () => {
    await rejects(rawResolution([{
      providerKey: "openai", source: "organization", credentialId: "cred_nonexistent", secretVersion: 1,
    }]), /must be a live provider credential/);
  });

  it("refuses a credential belonging to another organization", async () => {
    const stranger = await signup(`stranger-${Date.now()}@example.com`, "Another Account Org");
    const theirs = json<any>(await inject({
      method: "POST", url: "/dashboard/v1/credentials", headers: { cookie: stranger.cookie },
      payload: { kind: "api_key", name: "Theirs", providerKey: "openai", apiKey: "sk-live-theirs" },
    }));
    // Cross-tenant reference is refused by the database, not only by the service that would
    // never construct one.
    await rejects(rawResolution([{
      providerKey: "openai", source: "organization", credentialId: theirs.id, secretVersion: 1,
    }]), /must be a live provider credential/);
  });

  it("refuses a server-auth credential posing as a provider account", async () => {
    const serverAuth = json<any>(await inject({
      method: "POST", url: "/dashboard/v1/credentials", headers: { cookie },
      payload: { kind: "bearer", name: `Server ${Math.random()}`, token: "t0ken" },
    }));
    await rejects(rawResolution([{
      providerKey: "custom-http", source: "organization", credentialId: serverAuth.id, secretVersion: 1,
    }]), /must be a live provider credential/);
  });

  it("refuses a credential belonging to a different provider than the entry claims", async () => {
    const anthropic = await createProviderCredential("anthropic", { isDefault: false });
    await rejects(rawResolution([{
      providerKey: "openai", source: "organization", credentialId: anthropic.id, secretVersion: 1,
    }]), /must be a live provider credential/);
  });

  it("refuses a secret version that does not match the credential", async () => {
    const credential = await createProviderCredential("openai", { isDefault: false });
    await rejects(rawResolution([{
      providerKey: "openai", source: "organization", credentialId: credential.id, secretVersion: 99,
    }]), /secretVersion must equal the credential secret version/);
  });

  it("refuses a deleted credential", async () => {
    const credential = await createProviderCredential("openai", { isDefault: false });
    await inject({ method: "DELETE", url: `/dashboard/v1/credentials/${credential.id}`, headers: { cookie } });
    await rejects(rawResolution([{
      providerKey: "openai", source: "organization", credentialId: credential.id, secretVersion: 1,
    }]), /must be a live provider credential/);
  });

  it("refuses two accounts for one provider", async () => {
    await rejects(rawResolution([
      { providerKey: "openai", source: "platform", platformAccount: "openai" },
      { providerKey: "openai", source: "platform", platformAccount: "openai" },
    ]), /names a provider account twice/);
  });

  it("refuses a non-array", async () => {
    await rejects(
      rawResolution({ providerKey: "openai", source: "platform", platformAccount: "openai" }),
      /provider_credentials must be an array/,
    );
  });

  it("keeps a resolution written before this column existed valid", async () => {
    // The upgrade case. `call_runtime_resolutions` is immutable, so rows admitted before
    // migration 0058 can never be backfilled -- the column default is the whole story, and it
    // has to keep passing the validator forever. Written by omitting the column entirely, which
    // is exactly what an older node does during a rolling deploy.
    const scheduled = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: {
        assistantId, phoneNumberId, customer: { number: "+14155550155" },
        schedulePlan: { earliestAt: new Date(Date.now() + 3_600_000).toISOString() },
      },
    });
    expect(scheduled.statusCode).toBe(201);
    const call = json<any>(scheduled);

    // Asserts the INSERTED ROW rather than re-reading it on another pooled connection. The
    // first version of this test inserted, then selected the row back through the shared pool
    // and found nothing; RETURNING removes the read-after-write question entirely and asserts
    // the column default directly, which is the thing under test.
    const inserted = await sql`
      INSERT INTO call_runtime_resolutions
        (id, org_id, call_id, assistant_id, assistant_version_id, assistant_version_label,
         selected_by, resolved_at, created_at)
      VALUES (${`res_legacy_${Math.random().toString(36).slice(2, 8)}`}, ${orgId}, ${call.id},
              ${assistantId}, ${publishedVersion.id}, ${publishedVersion.label},
              'current', now(), now())
      RETURNING id, provider_credentials
    `;
    expect(inserted.length).toBe(1);
    // The column default is the whole story for a row admitted before it existed.
    expect(inserted[0]!.provider_credentials).toEqual([]);
  });

  it("accepts the shape the application actually writes", async () => {
    // The counterweight to every rejection above: the permitted shape must still be permitted,
    // or these tests would pass against a validator that refuses everything.
    await expect(rawResolution([
      { providerKey: "openai", source: "platform", platformAccount: "openai" },
      { providerKey: "deepgram", source: "platform", platformAccount: "deepgram" },
    ])).resolves.toBeDefined();
  });
});

describe("the frozen row stays immutable", () => {
  it("refuses to have a provider account edited after admission", async () => {
    const call = await createdCall();
    await expect(sql`
      UPDATE call_runtime_resolutions SET provider_credentials = '[]'::jsonb WHERE call_id = ${call.id}
    `).rejects.toMatchObject({ code: "23514" });
  });
});

describe("the dispatcher admission path freezes accounts too", () => {
  /**
   * The second call site, and the one that would silently go unfrozen if only the create path
   * were wired. A scheduled Call carries no resolution at creation -- the dispatcher writes it
   * when it claims the job -- so this is the only way to prove that path decides an account.
   */
  it("decides the account when a scheduled Call is admitted, not when it was created", async () => {
    // Its own organization. The dispatcher claims the oldest eligible job across the whole
    // deployment, so sharing the fixture organization with the tests above meant claiming one
    // of their queued web Calls instead of this one.
    const tenant = await signup(`dispatch-${Date.now()}@example.com`, "Dispatcher Account Org");
    const tenantCookie = tenant.cookie;
    const tenantOrgId = tenant.body.organization.id;

    const createdAssistant = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie: tenantCookie },
      payload: { name: "Dispatcher account assistant" },
    });
    const tenantAssistant = json<any>(createdAssistant);
    await inject({
      method: "POST", url: `/dashboard/v1/assistants/${tenantAssistant.id}/publish`,
      headers: { cookie: tenantCookie, "if-match": createdAssistant.headers.etag as string }, payload: {},
    });
    const tenantPhoneId = `pn_dispatch_${Math.random().toString(36).slice(2, 8)}`;
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name)
      VALUES (${tenantPhoneId}, ${tenantOrgId}, 'twilio', '+14155550166', 'Dispatcher number')
    `;

    const credentialResponse = await inject({
      method: "POST", url: "/dashboard/v1/credentials", headers: { cookie: tenantCookie },
      payload: {
        kind: "api_key", name: "Dispatcher OpenAI", providerKey: "openai",
        apiKey: "sk-live-dispatcher", isDefault: true,
      },
    });
    expect(credentialResponse.statusCode).toBe(201);
    const credential = json<any>(credentialResponse);

    // Just ahead: a schedule plan must be in the future when created, and the claim below
    // waits on the DATABASE clock rather than this process's, which is the clock the
    // dispatcher's eligibility check actually uses.
    const earliestAt = new Date(Date.now() + 1_500);
    const scheduled = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie: tenantCookie },
      payload: {
        assistantId: tenantAssistant.id,
        phoneNumberId: tenantPhoneId,
        customer: { number: "+14155550177" },
        schedulePlan: { earliestAt: earliestAt.toISOString() },
      },
    });
    expect(scheduled.statusCode).toBe(201);
    const call = json<any>(scheduled);

    // Nothing frozen yet: a scheduled Call has made no admission decision.
    expect(await frozenAccounts(call.id)).toBeUndefined();

    await sql`
      SELECT pg_sleep(
        GREATEST(EXTRACT(EPOCH FROM (${earliestAt.toISOString()}::timestamptz - clock_timestamp())), 0) + 0.05
      )
    `;
    // The dispatcher queue is deployment-wide and claims the oldest eligible job, so the Calls
    // the tests above left queued are claimed first. Drain until ours is admitted rather than
    // assuming it is next -- asserting on the first claim made this test depend on how many
    // Calls the rest of the file happened to create.
    const dispatcher = app.get(CallDispatcherService);
    let admitted = false;
    for (let attempt = 0; attempt < 40 && !admitted; attempt += 1) {
      const claimed = await dispatcher.claimNext(`worker-provider-accounts-${attempt}`, {
        now: new Date(), leaseMs: 30_000,
      });
      if (!claimed) break;
      admitted = claimed.callId === call.id;
    }
    expect(admitted, "the scheduled Call was never admitted").toBe(true);

    const row = await frozenAccounts(call.id);
    expect(row).toBeDefined();
    const openai = row!.provider_credentials.find((entry: any) => entry.providerKey === "openai");
    expect(openai).toEqual({
      providerKey: "openai",
      source: "organization",
      credentialId: credential.id,
      secretVersion: 1,
    });
    // And the same closed shape as the create path: one policy, two call sites.
    const deepgram = row!.provider_credentials.find((entry: any) => entry.providerKey === "deepgram");
    expect(deepgram).toEqual({
      providerKey: "deepgram", source: "platform", platformAccount: "deepgram",
    });
  });

  it("dead-letters rather than crashing the worker when the account is refused", async () => {
    // The refusal path INSIDE the dispatcher transaction. At creation a refusal is a 422 the
    // caller sees; here there is no caller, so the only acceptable outcome is that this Call
    // stops and the worker carries on. An exception escaping the claim would take out the
    // dispatcher loop for every tenant on the deployment.
    const tenant = await signup(`deadletter-${Date.now()}@example.com`, "Dead Letter Account Org");
    const createdAssistant = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie: tenant.cookie },
      payload: { name: "Dead letter assistant" },
    });
    const tenantAssistant = json<any>(createdAssistant);
    await inject({
      method: "POST", url: `/dashboard/v1/assistants/${tenantAssistant.id}/publish`,
      headers: { cookie: tenant.cookie, "if-match": createdAssistant.headers.etag as string }, payload: {},
    });
    const tenantPhoneId = `pn_dl_${Math.random().toString(36).slice(2, 8)}`;
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name)
      VALUES (${tenantPhoneId}, ${tenant.body.organization.id}, 'twilio', '+14155550144', 'Dead letter number')
    `;

    const earliestAt = new Date(Date.now() + 1_500);
    const scheduled = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie: tenant.cookie },
      payload: {
        assistantId: tenantAssistant.id, phoneNumberId: tenantPhoneId,
        customer: { number: "+14155550133" },
        schedulePlan: { earliestAt: earliestAt.toISOString() },
      },
    });
    expect(scheduled.statusCode).toBe(201);
    const call = json<any>(scheduled);

    // The credential is created and driven to `failed` AFTER scheduling, so the Call was
    // schedulable and becomes unadmissible in between -- which is the real sequence: a provider
    // revokes a key while work is already queued.
    const credential = json<any>(await inject({
      method: "POST", url: "/dashboard/v1/credentials", headers: { cookie: tenant.cookie },
      payload: {
        kind: "api_key", name: "Revoked later", providerKey: "openai",
        apiKey: "sk-live-revoked-later", isDefault: true,
      },
    }));
    nextOutcome = { outcome: "rejected", failureCode: "provider_rejected_key" };
    await inject({
      method: "POST", url: `/dashboard/v1/credentials/${credential.id}/verify`, headers: { cookie: tenant.cookie },
    });

    await sql`
      SELECT pg_sleep(
        GREATEST(EXTRACT(EPOCH FROM (${earliestAt.toISOString()}::timestamptz - clock_timestamp())), 0) + 0.05
      )
    `;

    const dispatcher = app.get(CallDispatcherService);
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const claimed = await dispatcher.claimNext(`worker-dead-letter-${attempt}`, {
        now: new Date(), leaseMs: 30_000,
      });
      if (!claimed) break;
    }

    const [job] = await sql<{ state: string; last_failure_code: string | null }[]>`
      SELECT state, last_failure_code FROM call_dispatch_jobs WHERE call_id = ${call.id}
    `;
    expect(job!.state).toBe("dead_letter");
    expect(job!.last_failure_code).toBe("PROVIDER_CREDENTIAL_REJECTED");
    // Nothing was admitted: the Call has no resolution at all.
    expect(await frozenAccounts(call.id)).toBeUndefined();
  });
});
