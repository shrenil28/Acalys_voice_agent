import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

const json = <T>(response: { body: string }): T => JSON.parse(response.body) as T;

describe.sequential("public /squad contract", () => {
  let app: NestFastifyApplication;
  let cookie = "";
  let token = "";
  let alphaId = "";
  let betaId = "";

  const inject = (options: Parameters<NestFastifyApplication["inject"]>[0]) =>
    app.getHttpAdapter().getInstance().inject(options as any);

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const signup = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "public-squad@example.com", password: "correct-horse-battery-staple", organizationName: "Public Squad Org" },
    });
    expect(signup.statusCode).toBe(201);
    cookie = sessionCookie(signup.headers["set-cookie"]);
    const createAssistant = async (name: string) => {
      const response = await inject({ method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name } });
      expect(response.statusCode).toBe(201);
      return json<any>(response).id as string;
    };
    alphaId = await createAssistant("Alpha");
    betaId = await createAssistant("Beta");
    const key = await inject({
      method: "POST", url: "/dashboard/v1/api-keys", headers: { cookie },
      payload: { name: "squad-api", scopes: ["squad:read", "squad:write"] },
    });
    expect(key.statusCode).toBe(201);
    token = json<any>(key).token;
  });

  afterAll(async () => { await app?.close(); });

  it("creates, lists, gets, atomically updates and returns the deleted resource", async () => {
    const auth = { authorization: `Bearer ${token}` };
    const createdResponse = await inject({
      method: "POST", url: "/squad", headers: auth,
      payload: { members: [{ assistantId: alphaId }], memberOverrides: { region: "eu" } },
    });
    expect(createdResponse.statusCode).toBe(201);
    const created = json<any>(createdResponse);
    expect(created).toMatchObject({
      members: [{ assistantId: alphaId, assistantOverrides: {} }],
      membersOverrides: { region: "eu" },
    });
    expect(created).not.toHaveProperty("memberOverrides");
    expect(createdResponse.headers.location).toBe(`/squad/${created.id}`);

    const listed = await inject({ method: "GET", url: `/squad?idAny=${created.id}&limit=1`, headers: auth });
    expect(listed.statusCode).toBe(200);
    expect(json<any[]>(listed).map((item) => item.id)).toEqual([created.id]);

    const fetched = await inject({ method: "GET", url: `/squad/${created.id}`, headers: auth });
    expect(fetched.statusCode).toBe(200);
    expect(json<any>(fetched).id).toBe(created.id);

    const updated = await inject({
      method: "PATCH", url: `/squad/${created.id}`, headers: auth,
      payload: { members: [{ assistantId: betaId, assistantOverrides: { locale: "fr" } }], membersOverrides: { region: "us" } },
    });
    expect(updated.statusCode).toBe(200);
    expect(json<any>(updated)).toMatchObject({
      name: created.name,
      members: [{ assistantId: betaId, assistantOverrides: { locale: "fr" } }],
      membersOverrides: { region: "us" },
    });

    const removed = await inject({ method: "DELETE", url: `/squad/${created.id}`, headers: auth });
    expect(removed.statusCode).toBe(200);
    expect(json<any>(removed).id).toBe(created.id);
    expect((await inject({ method: "GET", url: `/squad/${created.id}`, headers: auth })).statusCode).toBe(404);
  });

  it("rejects unverified queries and ambiguous override aliases", async () => {
    const auth = { authorization: `Bearer ${token}` };
    expect((await inject({ method: "GET", url: "/squad?cursor=guessed", headers: auth })).statusCode).toBe(422);
    expect((await inject({
      method: "POST", url: "/squad", headers: auth,
      payload: { members: [{ assistantId: alphaId }], memberOverrides: {}, membersOverrides: {} },
    })).statusCode).toBe(422);
  });

  it("hides Squads containing an Assistant outside an API key allowlist", async () => {
    const unrestricted = { authorization: `Bearer ${token}` };
    const mixedResponse = await inject({
      method: "POST", url: "/squad", headers: unrestricted,
      payload: { name: "Mixed visibility", members: [{ assistantId: alphaId }, { assistantId: betaId }] },
    });
    expect(mixedResponse.statusCode).toBe(201);
    const mixed = json<any>(mixedResponse);

    const key = await inject({
      method: "POST", url: "/dashboard/v1/api-keys", headers: { cookie },
      payload: { name: "restricted-squad-api", scopes: ["squad:read", "squad:write"], allowedAssistants: [alphaId] },
    });
    expect(key.statusCode).toBe(201);
    const restricted = { authorization: `Bearer ${json<any>(key).token}` };

    const foreignToAllowlist = await inject({ method: "GET", url: `/squad/${mixed.id}`, headers: restricted });
    const nonexistent = await inject({ method: "GET", url: "/squad/squad_never_existed", headers: restricted });
    expect(foreignToAllowlist.statusCode).toBe(404);
    expect(json<any>(foreignToAllowlist).error.code).toBe(json<any>(nonexistent).error.code);
    expect(json<any>(foreignToAllowlist).error.message).toBe(json<any>(nonexistent).error.message);

    const listed = await inject({ method: "GET", url: `/squad?idAny=${mixed.id}`, headers: restricted });
    expect(listed.statusCode).toBe(200);
    expect(json<any[]>(listed)).toEqual([]);

    const attemptedCreate = await inject({
      method: "POST", url: "/squad", headers: restricted,
      payload: { members: [{ assistantId: alphaId }, { assistantId: betaId }] },
    });
    expect(attemptedCreate.statusCode).toBe(404);
  });
});
