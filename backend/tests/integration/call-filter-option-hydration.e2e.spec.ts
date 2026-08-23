import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { squads } from "../../src/modules/squads/squad.schema.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

async function signup(app: NestFastifyApplication, email: string, organizationName: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/auth/signup",
    payload: { email, password: "correct-horse-battery-staple", organizationName },
  });
  expect(response.statusCode).toBe(201);
  return {
    cookie: sessionCookie(response.headers["set-cookie"]),
    body: json<{ organization: { id: string } }>(response),
  };
}

async function createAssistant(app: NestFastifyApplication, cookie: string, name: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/assistants",
    headers: { cookie },
    payload: { name },
  });
  expect(response.statusCode).toBe(201);
  return json<{ id: string; name: string }>(response);
}

describe.sequential("dashboard selected Call filter-option hydration", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let localCookie = "";
  let localOrgId = "";
  let foreignOrgId = "";
  let localAssistantId = "";
  let foreignAssistantId = "";
  const localSquadId = "sqd_hydration_local";
  const foreignSquadId = "sqd_hydration_foreign";

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);

    const local = await signup(app, "filter-hydration-local@example.com", "Hydration Local Org");
    const foreign = await signup(app, "filter-hydration-foreign@example.com", "Hydration Foreign Org");
    localCookie = local.cookie;
    localOrgId = local.body.organization.id;
    foreignOrgId = foreign.body.organization.id;

    localAssistantId = (await createAssistant(app, local.cookie, "Local Selected Assistant")).id;
    foreignAssistantId = (await createAssistant(app, foreign.cookie, "Foreign Secret Assistant")).id;

    const now = new Date();
    await db.db.insert(squads).values([
      {
        id: localSquadId,
        orgId: localOrgId,
        name: "Historical Local Squad",
        entryAssistantId: localAssistantId,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: foreignSquadId,
        orgId: foreignOrgId,
        name: "Foreign Secret Squad",
        entryAssistantId: foreignAssistantId,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await db.db.update(squads).set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(eq(squads.id, localSquadId));
  });

  afterAll(async () => {
    await app?.close();
  });

  it("hydrates selected Squads in one tenant-scoped batch and preserves deleted metadata", async () => {
    const response = await app.getHttpAdapter().getInstance().inject({
      method: "GET",
      url: `/dashboard/v1/logs/calls/filter-options/selected?kind=squad&ids=${foreignSquadId},${localSquadId},${localSquadId}`,
      headers: { cookie: localCookie },
    });

    expect(response.statusCode).toBe(200);
    expect(json<Array<{ id: string; label: string; deleted?: boolean }>>(response)).toEqual([
      { id: localSquadId, label: "Historical Local Squad", deleted: true },
    ]);
    expect(response.body).not.toContain("Foreign Secret Squad");
  });

  it("never discloses foreign Assistant labels and silently omits unknown IDs", async () => {
    const response = await app.getHttpAdapter().getInstance().inject({
      method: "GET",
      url: `/dashboard/v1/logs/calls/filter-options/selected?kind=assistant&ids=${foreignAssistantId},missing_assistant,${localAssistantId}`,
      headers: { cookie: localCookie },
    });

    expect(response.statusCode).toBe(200);
    expect(json<Array<{ id: string; label: string; deleted?: boolean }>>(response)).toEqual([
      { id: localAssistantId, label: "Local Selected Assistant", deleted: false },
    ]);
    expect(response.body).not.toContain("Foreign Secret Assistant");
  });

  it("rejects search parameters on the dedicated selected-hydration contract", async () => {
    const response = await app.getHttpAdapter().getInstance().inject({
      method: "GET",
      url: `/dashboard/v1/logs/calls/filter-options/selected?kind=squad&ids=${localSquadId}&q=secret`,
      headers: { cookie: localCookie },
    });
    expect(response.statusCode).toBe(422);
  });
});
