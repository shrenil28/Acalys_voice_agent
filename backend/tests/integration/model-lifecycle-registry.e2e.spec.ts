import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { eq, sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { modelLifecycleRecords } from "../../src/common/db/schema.js";
import { newId } from "../../src/common/security/ids.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * M2H: an authoritative model lifecycle registry.
 *
 * Only a registry record makes a model retired; unknown never blocks; a known-retired model is
 * refused on a new publish and at admission, and a later correction restores both. The registry is
 * append-only in the database itself.
 */

const PASSWORD = "correct-horse-battery-staple";
const BACKEND = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const run = promisify(execFile);

function json<T>(response: { body: string }): T { return JSON.parse(response.body) as T; }

describe.sequential("model lifecycle registry", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let cookie: string;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    const signup = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "model-lifecycle@example.com", password: PASSWORD, organizationName: "Lifecycle Org" },
    });
    expect(signup.statusCode).toBe(201);
    cookie = sessionCookie(signup.headers["set-cookie"]);
  }, 180_000);

  afterAll(async () => { await app?.close(); });

  function inject(options: Parameters<NestFastifyApplication["inject"]>[0]) {
    return app.getHttpAdapter().getInstance().inject(options as any);
  }

  type Record = {
    model: string; state: "active" | "deprecated" | "retired" | "unknown"; effectiveAt?: Date;
    replacement?: string; sourceKind?: "provider" | "operator"; recordedAt?: Date;
  };
  async function record(entry: Record) {
    const sourceKind = entry.sourceKind ?? "provider";
    await db.db.insert(modelLifecycleRecords).values({
      id: newId("modelLifecycleRecord"),
      kind: "model", providerKey: "openai", modelId: entry.model, state: entry.state,
      effectiveAt: entry.effectiveAt ?? new Date(Date.now() - 60_000),
      replacementModelId: entry.replacement ?? null,
      sourceKind,
      sourceReference: sourceKind === "provider" ? "https://platform.openai.com/docs/deprecations" : "OPS-42",
      reason: sourceKind === "operator" ? "Integration test override." : null,
      recordedBy: "ops@example.com",
      ...(entry.recordedAt ? { recordedAt: entry.recordedAt } : {}),
    });
  }

  /** An Assistant on `model`, optionally published. Returns its id and the last ETag. */
  async function assistantOn(name: string, model: string, publish: boolean) {
    const created = await inject({ method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name } });
    expect(created.statusCode).toBe(201);
    const id = json<any>(created).id as string;
    const patched = await inject({
      method: "PATCH", url: `/dashboard/v1/assistants/${id}/model`,
      headers: { cookie, "if-match": created.headers.etag as string }, payload: { model },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    let etag = patched.headers.etag as string;
    if (publish) {
      const published = await inject({ method: "POST", url: `/dashboard/v1/assistants/${id}/publish`, headers: { cookie, "if-match": etag }, payload: {} });
      expect(published.statusCode, published.body).toBe(200);
      etag = published.headers.etag as string;
    }
    return { id, etag };
  }

  const publish = (id: string, etag: string) =>
    inject({ method: "POST", url: `/dashboard/v1/assistants/${id}/publish`, headers: { cookie, "if-match": etag }, payload: {} });
  const callFor = (assistantId: string) =>
    inject({ method: "POST", url: "/dashboard/v1/calls", headers: { cookie }, payload: { transport: { type: "web" }, assistantId } });

  describe("the table itself", () => {
    it("is append-only: a record can be neither edited nor deleted", async () => {
      await record({ model: "gpt-4o-mini", state: "active" });
      await expect(db.db.execute(sql`UPDATE model_lifecycle_records SET state = 'retired' WHERE model_id = 'gpt-4o-mini'`)).rejects.toThrow();
      await expect(db.db.execute(sql`DELETE FROM model_lifecycle_records WHERE model_id = 'gpt-4o-mini'`)).rejects.toThrow();
    });

    it.each([
      ["an operator override without a reason", sql`INSERT INTO model_lifecycle_records (id, kind, provider_key, model_id, state, effective_at, source_kind, source_reference, recorded_by) VALUES ('mlr_c1', 'model', 'openai', 'm', 'retired', now(), 'operator', 'OPS-1', 'ops')`],
      ["provider data without the provider's URL", sql`INSERT INTO model_lifecycle_records (id, kind, provider_key, model_id, state, effective_at, source_kind, source_reference, recorded_by) VALUES ('mlr_c2', 'model', 'openai', 'm', 'retired', now(), 'provider', 'OPS-1', 'ops')`],
      ["a replacement on an active record", sql`INSERT INTO model_lifecycle_records (id, kind, provider_key, model_id, state, effective_at, source_kind, source_reference, recorded_by, replacement_model_id) VALUES ('mlr_c3', 'model', 'openai', 'm', 'active', now(), 'provider', 'https://x.test', 'ops', 'n')`],
      ["a provider the catalogue does not know", sql`INSERT INTO model_lifecycle_records (id, kind, provider_key, model_id, state, effective_at, source_kind, source_reference, recorded_by) VALUES ('mlr_c4', 'model', 'not-a-provider', 'm', 'retired', now(), 'provider', 'https://x.test', 'ops')`],
    ])("refuses %s", async (_name, statement) => {
      await expect(db.db.execute(statement)).rejects.toThrow();
    });
  });

  describe("publish", () => {
    it("never blocks a model with no lifecycle record, or a deprecated one", async () => {
      await assistantOn("Lifecycle unknown", "gpt-4.1", true);
      await record({ model: "gpt-4.1-mini", state: "deprecated", replacement: "gpt-4.1" });
      await assistantOn("Lifecycle deprecated", "gpt-4.1-mini", true);
    });

    it("refuses a retired model with MODEL_RETIRED naming the replacement, and a withdrawal restores it", async () => {
      await record({ model: "gpt-4-turbo", state: "retired", replacement: "gpt-4o" });
      const draft = await assistantOn("Lifecycle retired", "gpt-4-turbo", false);
      const refused = await publish(draft.id, draft.etag);
      expect(refused.statusCode, refused.body).toBe(422);
      expect(json<any>(refused).code ?? refused.body).toContain("MODEL_RETIRED");
      expect(refused.body).toContain("gpt-4o");
      expect(refused.body).not.toContain("ops@example.com");

      await record({ model: "gpt-4-turbo", state: "unknown", sourceKind: "operator" });
      const restored = await publish(draft.id, refused.headers.etag as string ?? draft.etag);
      expect([200], restored.body).toContain(restored.statusCode);
    });

    it("does not refuse a retirement that has not taken effect yet", async () => {
      await record({ model: "gpt-4o-2024-05-13", state: "retired", effectiveAt: new Date(Date.now() + 86_400_000) });
      await assistantOn("Lifecycle future", "gpt-4o-2024-05-13", true);
    });
  });

  describe("admission", () => {
    it("refuses a Call on a model retired after the Assistant was published", async () => {
      const published = await assistantOn("Lifecycle admission", "gpt-4o-2024-08-06", true);
      const before = await callFor(published.id);
      expect(before.statusCode, before.body).toBe(201);

      await record({ model: "gpt-4o-2024-08-06", state: "retired", replacement: "gpt-4o" });
      const refused = await callFor(published.id);
      expect(refused.statusCode, refused.body).toBe(422);
      expect(refused.body).toContain("MODEL_RETIRED");
    });

    it("refuses a Squad whose reachable member is on a retired model, naming the member", async () => {
      const greeter = await assistantOn("Lifecycle greeter", "gpt-4o", true);
      const billing = await assistantOn("Lifecycle billing", "gpt-4o-2024-11-20", true);
      const squad = await inject({
        method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
        payload: {
          name: "Lifecycle squad", entryMemberName: "greeter",
          members: [
            {
              assistantId: greeter.id, memberName: "greeter",
              handoffTools: [{
                name: "handoff_to_billing", destinations: [{ kind: "member", toMemberName: "billing" }],
                contextEngineeringPlan: { historyMode: "full", includePreviousSystemPrompt: false, variableMode: "all" },
              }],
            },
            { assistantId: billing.id, memberName: "billing" },
          ],
        },
      });
      expect(squad.statusCode, squad.body).toBe(201);
      await record({ model: "gpt-4o-2024-11-20", state: "retired" });
      const refused = await inject({
        method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
        payload: { transport: { type: "web" }, squadId: json<any>(squad).id },
      });
      expect(refused.statusCode, refused.body).toBe(422);
      expect(refused.body).toContain("MODEL_RETIRED");
      expect(refused.body).toContain("billing");
    });
  });

  describe("the operator CLI", () => {
    it("records through the CLI and shows the resolved state, refusing provider data without a URL", async () => {
      const env = { ...process.env, DATABASE_URL: process.env.DATABASE_URL! };
      const tsx = join(BACKEND, "node_modules", ".bin", "tsx");
      const cli = join(BACKEND, "src", "bin", "model-lifecycle.ts");

      await expect(run(tsx, [cli, "record", "--provider", "openai", "--model", "o1-preview", "--state", "retired",
        "--effective-at", "2026-01-01", "--source-kind", "provider", "--source-reference", "not-a-url", "--by", "ops@example.com"],
      { cwd: BACKEND, env })).rejects.toMatchObject({ stderr: expect.stringContaining("https://") });

      const recorded = await run(tsx, [cli, "record", "--provider", "openai", "--model", "o1-preview", "--state", "retired",
        "--effective-at", "2026-01-01", "--source-kind", "provider", "--source-reference", "https://platform.openai.com/docs/deprecations",
        "--replacement", "o1", "--by", "ops@example.com"], { cwd: BACKEND, env });
      expect(recorded.stdout).toContain("-> retired");

      const shown = await run(tsx, [cli, "show", "--provider", "openai", "--model", "o1-preview"], { cwd: BACKEND, env });
      expect(JSON.parse(shown.stdout).current).toMatchObject({ state: "retired", replacement: "o1", source: "provider" });

      const rows = await db.db.select().from(modelLifecycleRecords).where(eq(modelLifecycleRecords.modelId, "o1-preview"));
      expect(rows).toHaveLength(1);
    }, 120_000);
  });
});
