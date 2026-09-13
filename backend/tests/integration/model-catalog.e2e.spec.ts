import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { MODEL_CATALOG } from "../../src/modules/model-catalog/model-registry.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * The model catalogue endpoint against a real backend and PostgreSQL.
 *
 * The lists are code-owned and proven in the unit suite; what only a real database can show is
 * that an operator's `enabled = false` on a provider row withdraws that provider's models, and
 * that the endpoint sits behind the same session and permission boundary as the rest of the
 * dashboard catalogue.
 */

type CatalogResponse = {
  provider: string;
  kind: string;
  source: "reference" | "none";
  reason: string | null;
  executable: boolean;
  selectable: boolean;
  models: { values: string[]; acceptsUnlisted: boolean } | null;
  languages: { values: string[]; acceptsUnlisted: boolean } | null;
  voices: { values: string[]; acceptsUnlisted: boolean } | null;
};

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

describe.sequential("model catalogue", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let cookie: string;

  const get = (url: string, sessionCookieValue?: string) =>
    app.getHttpAdapter().getInstance().inject({ method: "GET", url, headers: sessionCookieValue ? { cookie: sessionCookieValue } : {} });

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
    if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
    sql = postgres(url, { max: 1, prepare: false });

    const signup = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: "/dashboard/v1/auth/signup",
      payload: { email: "model-catalog-viewer@example.com", password: "correct-horse-battery-staple", organizationName: "Model Catalogue" },
    });
    expect(signup.statusCode).toBe(201);
    cookie = sessionCookie(signup.headers["set-cookie"]);
    // The least-privileged dashboard role. Choosing a model is part of editing an Assistant, and
    // a viewer who can read an Assistant must be able to read what its settings mean.
    await sql`UPDATE organization_memberships SET role = 'viewer' WHERE user_id = ${json<any>(signup).user.id}`;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  it("refuses a request without a session", async () => {
    const response = await get("/dashboard/v1/catalog/models");
    expect(response.statusCode).toBe(401);
  });

  it("serves a viewer the code-owned catalogue for model, transcriber and voice providers only", async () => {
    const response = await get("/dashboard/v1/catalog/models", cookie);
    expect(response.statusCode).toBe(200);
    const body = json<CatalogResponse[]>(response);
    expect(body.length).toBeGreaterThan(40);

    for (const item of body) {
      expect(["model", "transcriber", "voice"]).toContain(item.kind);
      const catalog = MODEL_CATALOG.find((entry) => entry.kind === item.kind && entry.providerKey === item.provider);
      expect(catalog, `${item.kind}:${item.provider}`).toBeDefined();
      expect(item.source).toBe(catalog!.source);
      if (catalog!.source === "reference") {
        expect(item.reason).toBeNull();
        expect(item.models).toEqual(catalog!.models);
        expect(item.languages).toEqual(catalog!.languages);
        expect(item.voices).toEqual(catalog!.voices);
      }
    }
    // The superseded managed-voice row is disabled in the provider catalogue, so it is not served.
    expect(body.some((item) => item.kind === "voice" && item.provider === "vapi")).toBe(false);
  });

  it("serves OpenAI as a closed model list that includes the default model and can execute", async () => {
    const body = json<CatalogResponse[]>(await get("/dashboard/v1/catalog/models?kind=model&provider=openai", cookie));
    expect(body).toHaveLength(1);
    expect(body[0]!.executable).toBe(true);
    expect(body[0]!.selectable).toBe(true);
    expect(body[0]!.models?.acceptsUnlisted).toBe(false);
    expect(body[0]!.models?.values).toContain("gpt-4o");
  });

  it("serves a list that accepts unlisted values as open, with its known values", async () => {
    const body = json<CatalogResponse[]>(await get("/dashboard/v1/catalog/models?kind=transcriber&provider=deepgram", cookie));
    expect(body).toHaveLength(1);
    expect(body[0]!.models?.acceptsUnlisted).toBe(true);
    expect(body[0]!.models?.values).toContain("nova-3");
    expect(body[0]!.languages?.values.length).toBeGreaterThan(50);
  });

  it("serves a provider with no reference lists with its reason, never with invented lists", async () => {
    const body = json<CatalogResponse[]>(await get("/dashboard/v1/catalog/models?kind=model&provider=mistral", cookie));
    expect(body).toHaveLength(1);
    expect(body[0]!.source).toBe("none");
    expect(body[0]!.reason?.length).toBeGreaterThan(40);
    expect(body[0]!.models).toBeNull();
  });

  it("filters by kind", async () => {
    const body = json<CatalogResponse[]>(await get("/dashboard/v1/catalog/models?kind=voice", cookie));
    expect(body.length).toBeGreaterThan(0);
    expect(body.every((item) => item.kind === "voice")).toBe(true);
  });

  it("returns an empty list, not an error, for a well-formed provider it does not know", async () => {
    const response = await get("/dashboard/v1/catalog/models?provider=not-a-provider", cookie);
    expect(response.statusCode).toBe(200);
    expect(json<CatalogResponse[]>(response)).toEqual([]);
  });

  it.each([
    ["an unknown kind", "?kind=phone"],
    ["a malformed provider", "?provider=Open%20AI"],
    ["an unknown parameter", "?providers=openai"],
  ])("rejects %s with 422", async (_label, query) => {
    const response = await get(`/dashboard/v1/catalog/models${query}`, cookie);
    expect(response.statusCode).toBe(422);
  });

  it("withdraws a provider's models when an operator disables its provider row, without a deploy", async () => {
    await sql`UPDATE provider_catalog_entries SET enabled = false WHERE id = 'provider_model_groq'`;
    try {
      const body = json<CatalogResponse[]>(await get("/dashboard/v1/catalog/models?kind=model", cookie));
      expect(body.some((item) => item.provider === "groq")).toBe(false);
      expect(body.some((item) => item.provider === "openai")).toBe(true);
    } finally {
      await sql`UPDATE provider_catalog_entries SET enabled = true WHERE id = 'provider_model_groq'`;
    }
  });
});
