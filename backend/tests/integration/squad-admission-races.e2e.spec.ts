import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { callRuntimeResolutions } from "../../src/common/db/schema.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

const json = <T>(response: { body: string }): T => JSON.parse(response.body) as T;

describe.sequential("Squad Call admission PostgreSQL races", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let cookie = "";
  let alpha = "";
  let beta = "";

  const inject = (options: Parameters<NestFastifyApplication["inject"]>[0]) =>
    app.getHttpAdapter().getInstance().inject(options as any);

  async function publishedAssistant(name: string): Promise<string> {
    const created = await inject({ method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name } });
    expect(created.statusCode).toBe(201);
    const id = json<any>(created).id as string;
    const published = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${id}/publish`,
      headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
    });
    expect(published.statusCode).toBe(200);
    return id;
  }

  async function createSquad(name: string, first = alpha, second = beta) {
    const response = await inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
      payload: {
        name,
        overrides: { generation: "old" },
        members: [
          {
            assistantId: first, memberName: "alpha",
            handoffTools: [{ name: "handoff_to_beta", destinations: [{ kind: "member", toMemberName: "beta" }] }],
          },
          { assistantId: second, memberName: "beta" },
        ],
      },
    });
    expect(response.statusCode).toBe(201);
    return response;
  }

  async function call(squadId: string) {
    return inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, squadId },
    });
  }

  async function resolutionFor(response: { body: string }) {
    const [resolution] = await db.db.select().from(callRuntimeResolutions)
      .where(eq(callRuntimeResolutions.callId, json<any>(response).id)).limit(1);
    expect(resolution).toBeDefined();
    return resolution!;
  }

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    const signup = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "squad-races@example.com", password: "correct-horse-battery-staple", organizationName: "Squad Races" },
    });
    expect(signup.statusCode).toBe(201);
    cookie = sessionCookie(signup.headers["set-cookie"]);
    alpha = await publishedAssistant("Race Alpha");
    beta = await publishedAssistant("Race Beta");
  });

  afterAll(async () => { await app?.close(); });

  it("admits either the old or new complete Squad update", async () => {
    const squad = await createSquad("Update race");
    const id = json<any>(squad).id as string;
    const [callResult, updateResult] = await Promise.all([
      call(id),
      inject({
        method: "PATCH", url: `/dashboard/v1/squads/${id}`,
        headers: { cookie, "if-match": squad.headers.etag as string }, payload: { overrides: { generation: "new" } },
      }),
    ]);
    expect(callResult.statusCode).toBe(201);
    expect(updateResult.statusCode).toBe(200);
    expect(["old", "new"]).toContain((await resolutionFor(callResult)).squadOverrides.generation);
  });

  it("admits a complete historical graph or returns not-found against Squad delete", async () => {
    const squad = await createSquad("Delete race");
    const id = json<any>(squad).id as string;
    const [callResult, deleteResult] = await Promise.all([
      call(id),
      inject({ method: "DELETE", url: `/dashboard/v1/squads/${id}`, headers: { cookie, "if-match": squad.headers.etag as string } }),
    ]);
    expect(deleteResult.statusCode).toBe(204);
    expect([201, 404]).toContain(callResult.statusCode);
    if (callResult.statusCode === 201) {
      const resolution = await resolutionFor(callResult);
      expect(resolution.squadMembers.map((member) => member.memberName)).toEqual(["alpha", "beta"]);
      expect(resolution.squadMembers.every((member) => Boolean(member.assistantVersionId))).toBe(true);
    }
  });

  it("freezes either published Assistant version around a concurrent publish", async () => {
    const squad = await createSquad("Publish race");
    const id = json<any>(squad).id as string;
    const current = await inject({ method: "GET", url: `/dashboard/v1/assistants/${beta}`, headers: { cookie } });
    const [callResult, publishResult] = await Promise.all([
      call(id),
      inject({
        method: "POST", url: `/dashboard/v1/assistants/${beta}/publish`,
        headers: { cookie, "if-match": current.headers.etag as string }, payload: {},
      }),
    ]);
    expect(callResult.statusCode).toBe(201);
    expect([200, 409]).toContain(publishResult.statusCode);
    const resolution = await resolutionFor(callResult);
    expect(resolution.squadMembers).toHaveLength(2);
    expect(resolution.squadMembers.every((member) => Boolean(member.assistantVersionId))).toBe(true);
  });

  it("admits the old Assistant atomically or returns not-found against Assistant delete", async () => {
    const doomed = await publishedAssistant("Doomed member");
    const squad = await createSquad("Assistant delete race", doomed, beta);
    const id = json<any>(squad).id as string;
    const current = await inject({ method: "GET", url: `/dashboard/v1/assistants/${doomed}`, headers: { cookie } });
    const [callResult, deleteResult] = await Promise.all([
      call(id),
      inject({
        method: "DELETE", url: `/dashboard/v1/assistants/${doomed}`,
        headers: { cookie, "if-match": current.headers.etag as string },
      }),
    ]);
    expect(deleteResult.statusCode).toBe(204);
    expect([201, 404]).toContain(callResult.statusCode);
    if (callResult.statusCode === 201) {
      expect((await resolutionFor(callResult)).squadMembers[0]!.assistantId).toBe(doomed);
    }
  });

  it("admits exactly the old or reversed member order, never a mixed composition", async () => {
    const squad = await createSquad("Reorder race");
    const id = json<any>(squad).id as string;
    const [callResult, reorderResult] = await Promise.all([
      call(id),
      inject({
        method: "PUT", url: `/dashboard/v1/squads/${id}/composition`,
        headers: { cookie, "if-match": squad.headers.etag as string },
        payload: { members: [{ assistantId: beta, memberName: "beta" }, { assistantId: alpha, memberName: "alpha" }] },
      }),
    ]);
    expect(callResult.statusCode).toBe(201);
    expect(reorderResult.statusCode).toBe(200);
    const resolution = await resolutionFor(callResult);
    const names = resolution.squadMembers.map((member) => member.memberName);
    expect([["alpha", "beta"], ["beta", "alpha"]]).toContainEqual(names);
    expect(resolution.squadEntryMemberName).toBe(names[0]);
  });
});
