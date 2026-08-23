import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { assistants, phoneNumbers } from "../../src/common/db/schema.js";
import { CallService } from "../../src/modules/calls/call.service.js";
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

async function createPublishedAssistant(app: NestFastifyApplication, cookie: string, name: string) {
  const created = await app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/assistants",
    headers: { cookie },
    payload: { name },
  });
  expect(created.statusCode).toBe(201);
  const assistant = json<{ id: string; name: string }>(created);
  const published = await app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: `/dashboard/v1/assistants/${assistant.id}/publish`,
    headers: { cookie, "if-match": created.headers.etag as string },
    payload: {},
  });
  expect(published.statusCode).toBe(200);
  return assistant;
}

async function createWebCall(
  app: NestFastifyApplication,
  cookie: string,
  target: { assistantId?: string; squadId?: string },
) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/calls",
    headers: { cookie },
    payload: { transport: { type: "web" }, ...target },
  });
  expect(response.statusCode).toBe(201);
  return json<{ id: string }>(response);
}

async function createPhoneCall(
  app: NestFastifyApplication,
  cookie: string,
  assistantId: string,
  phoneNumberId: string,
  customerNumber: string,
) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/calls",
    headers: { cookie },
    payload: { assistantId, phoneNumberId, customer: { number: customerNumber } },
  });
  expect(response.statusCode).toBe(201);
  return json<{ id: string }>(response);
}

type HydratedOption = { id: string; label: string; deleted?: boolean };

describe.sequential("dashboard selected Call filter-option hydration", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let callsService: CallService;
  let localCookie = "";
  let foreignCookie = "";
  let localOrgId = "";
  let foreignOrgId = "";

  let localDirectAssistantId = "";
  let localDeletedAssistantId = "";
  let localUnusedAssistantId = "";
  let localSquadOnlyAssistantId = "";
  let foreignAssistantId = "";

  const localActiveSquadId = "sqd_hydration_active";
  const localDeletedSquadId = "sqd_hydration_deleted";
  const localUnusedSquadId = "sqd_hydration_unused";
  const foreignSquadId = "sqd_hydration_foreign";

  const localPhoneId = "pn_hydration_local";
  const localDeletedPhoneId = "pn_hydration_deleted";
  const localUnusedPhoneId = "pn_hydration_unused";
  const foreignPhoneId = "pn_hydration_foreign";

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    callsService = app.get(CallService);

    const local = await signup(app, "filter-hydration-local@example.com", "Hydration Local Org");
    const foreign = await signup(app, "filter-hydration-foreign@example.com", "Hydration Foreign Org");
    localCookie = local.cookie;
    foreignCookie = foreign.cookie;
    localOrgId = local.body.organization.id;
    foreignOrgId = foreign.body.organization.id;

    localDirectAssistantId = (await createPublishedAssistant(app, localCookie, "Local Call Assistant")).id;
    localDeletedAssistantId = (await createPublishedAssistant(app, localCookie, "Historical Local Assistant")).id;
    localUnusedAssistantId = (await createPublishedAssistant(app, localCookie, "Unused Local Assistant")).id;
    localSquadOnlyAssistantId = (await createPublishedAssistant(app, localCookie, "Squad Entry Only Assistant")).id;
    foreignAssistantId = (await createPublishedAssistant(app, foreignCookie, "Foreign Secret Assistant")).id;

    const now = new Date();
    await db.db.insert(squads).values([
      {
        id: localActiveSquadId,
        orgId: localOrgId,
        name: "Active Local Squad",
        entryAssistantId: localSquadOnlyAssistantId,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: localDeletedSquadId,
        orgId: localOrgId,
        name: "Historical Local Squad",
        entryAssistantId: localSquadOnlyAssistantId,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: localUnusedSquadId,
        orgId: localOrgId,
        name: "Unused Local Squad",
        entryAssistantId: localSquadOnlyAssistantId,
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

    await db.db.insert(phoneNumbers).values([
      { id: localPhoneId, orgId: localOrgId, provider: "twilio", number: "+14155551001", name: "Local Used Number" },
      { id: localDeletedPhoneId, orgId: localOrgId, provider: "twilio", number: "+14155551002", name: "Historical Local Number" },
      { id: localUnusedPhoneId, orgId: localOrgId, provider: "twilio", number: "+14155551003", name: "Unused Local Number" },
      { id: foreignPhoneId, orgId: foreignOrgId, provider: "twilio", number: "+14155551999", name: "Foreign Secret Number" },
    ]);

    await createWebCall(app, localCookie, { squadId: localActiveSquadId });
    await createWebCall(app, localCookie, { squadId: localDeletedSquadId });
    const localDirectCall = await createWebCall(app, localCookie, { assistantId: localDirectAssistantId });
    await createWebCall(app, localCookie, { assistantId: localDeletedAssistantId });
    await createWebCall(app, foreignCookie, { squadId: foreignSquadId });
    const foreignDirectCall = await createWebCall(app, foreignCookie, { assistantId: foreignAssistantId });

    await createPhoneCall(app, localCookie, localDirectAssistantId, localPhoneId, "+14155550111");
    await createPhoneCall(app, localCookie, localDirectAssistantId, localDeletedPhoneId, "+14155550112");
    await createPhoneCall(app, foreignCookie, foreignAssistantId, foreignPhoneId, "+14155550999");

    await callsService.transition(localOrgId, localDirectCall.id, "ringing", { actorType: "worker", actorId: "hydration_test" });
    await callsService.transition(localOrgId, localDirectCall.id, "in-progress", { actorType: "worker", actorId: "hydration_test" });
    await callsService.transition(localOrgId, localDirectCall.id, "ended", {
      actorType: "worker",
      actorId: "hydration_test",
      endedReason: "local-hydration-ended",
    });
    await callsService.transition(foreignOrgId, foreignDirectCall.id, "ringing", { actorType: "worker", actorId: "hydration_test" });
    await callsService.transition(foreignOrgId, foreignDirectCall.id, "in-progress", { actorType: "worker", actorId: "hydration_test" });
    await callsService.transition(foreignOrgId, foreignDirectCall.id, "ended", {
      actorType: "worker",
      actorId: "hydration_test",
      endedReason: "foreign-secret-ended",
    });

    const deletedAt = new Date();
    await db.db.update(squads).set({ deletedAt, updatedAt: deletedAt })
      .where(and(eq(squads.orgId, localOrgId), eq(squads.id, localDeletedSquadId)));
    await db.db.update(assistants).set({ deletedAt, updatedAt: deletedAt })
      .where(and(eq(assistants.orgId, localOrgId), eq(assistants.id, localDeletedAssistantId)));
    await db.db.update(phoneNumbers).set({ deletedAt, updatedAt: deletedAt })
      .where(and(eq(phoneNumbers.orgId, localOrgId), eq(phoneNumbers.id, localDeletedPhoneId)));
  });

  afterAll(async () => {
    await app?.close();
  });

  async function hydrate(kind: "assistant" | "squad" | "phoneNumber" | "endedReason", ids: string[]) {
    return app.getHttpAdapter().getInstance().inject({
      method: "GET",
      url: `/dashboard/v1/logs/calls/filter-options/selected?kind=${kind}&ids=${encodeURIComponent(ids.join(","))}`,
      headers: { cookie: localCookie },
    });
  }

  it("hydrates only Call-associated Squads and preserves deleted historical metadata", async () => {
    const response = await hydrate("squad", [
      foreignSquadId,
      localDeletedSquadId,
      localActiveSquadId,
      localUnusedSquadId,
      "sqd_hydration_unknown",
      localDeletedSquadId,
    ]);

    expect(response.statusCode).toBe(200);
    const options = json<HydratedOption[]>(response);
    expect(options).toHaveLength(2);
    expect(options).toEqual(expect.arrayContaining([
      { id: localActiveSquadId, label: "Active Local Squad", deleted: false },
      { id: localDeletedSquadId, label: "Historical Local Squad", deleted: true },
    ]));
    expect(response.body).not.toContain("Unused Local Squad");
    expect(response.body).not.toContain("Foreign Secret Squad");
  });

  it("makes same-org unused, foreign and unknown Squad IDs indistinguishable by omission", async () => {
    for (const id of [localUnusedSquadId, foreignSquadId, "sqd_hydration_unknown"]) {
      const response = await hydrate("squad", [id]);
      expect(response.statusCode).toBe(200);
      expect(json<HydratedOption[]>(response)).toEqual([]);
    }
  });

  it("hydrates only direct Assistant-primary Call targets and never exposes unrelated Assistant metadata", async () => {
    const response = await hydrate("assistant", [
      localDirectAssistantId,
      localDeletedAssistantId,
      localUnusedAssistantId,
      localSquadOnlyAssistantId,
      foreignAssistantId,
      "asst_hydration_unknown",
    ]);

    expect(response.statusCode).toBe(200);
    const options = json<HydratedOption[]>(response);
    expect(options).toHaveLength(2);
    expect(options).toEqual(expect.arrayContaining([
      { id: localDirectAssistantId, label: "Local Call Assistant", deleted: false },
      { id: localDeletedAssistantId, label: "Historical Local Assistant", deleted: true },
    ]));
    expect(response.body).not.toContain("Unused Local Assistant");
    expect(response.body).not.toContain("Squad Entry Only Assistant");
    expect(response.body).not.toContain("Foreign Secret Assistant");
  });

  it("hydrates only Call-associated Phone Numbers and preserves deleted historical metadata", async () => {
    const response = await hydrate("phoneNumber", [
      localPhoneId,
      localDeletedPhoneId,
      localUnusedPhoneId,
      foreignPhoneId,
      "pn_hydration_unknown",
    ]);

    expect(response.statusCode).toBe(200);
    const options = json<HydratedOption[]>(response);
    expect(options).toHaveLength(2);
    expect(options).toEqual(expect.arrayContaining([
      { id: localPhoneId, label: "+14155551001", deleted: false },
      { id: localDeletedPhoneId, label: "+14155551002", deleted: true },
    ]));
    expect(response.body).not.toContain("Unused Local Number");
    expect(response.body).not.toContain("Foreign Secret Number");
  });

  it("hydrates ended reasons only from the authenticated organization's Calls", async () => {
    const response = await hydrate("endedReason", [
      "local-hydration-ended",
      "foreign-secret-ended",
      "unknown-ended-reason",
    ]);

    expect(response.statusCode).toBe(200);
    expect(json<HydratedOption[]>(response)).toEqual([
      { id: "local-hydration-ended", label: "local-hydration-ended" },
    ]);
    expect(response.body).not.toContain("foreign-secret-ended");
  });

  it("deduplicates requested IDs and accepts the exact 100-ID bound", async () => {
    const duplicate = await hydrate("squad", [localActiveSquadId, localActiveSquadId]);
    expect(duplicate.statusCode).toBe(200);
    expect(json<HydratedOption[]>(duplicate)).toEqual([
      { id: localActiveSquadId, label: "Active Local Squad", deleted: false },
    ]);

    const exactlyHundred = [
      localActiveSquadId,
      ...Array.from({ length: 99 }, (_, index) => `sqd_bound_${String(index).padStart(2, "0")}`),
    ];
    const bounded = await hydrate("squad", exactlyHundred);
    expect(bounded.statusCode).toBe(200);
    expect(json<HydratedOption[]>(bounded)).toEqual([
      { id: localActiveSquadId, label: "Active Local Squad", deleted: false },
    ]);
  });

  it("rejects over-bound, malformed, empty and unknown hydration query input", async () => {
    const overBound = Array.from({ length: 101 }, (_, index) => `sqd_over_${index}`);
    const tooMany = await hydrate("squad", overBound);
    expect(tooMany.statusCode).toBe(422);

    for (const url of [
      "/dashboard/v1/logs/calls/filter-options/selected?kind=squad&ids=",
      "/dashboard/v1/logs/calls/filter-options/selected?kind=squad&ids=%20,%20",
      `/dashboard/v1/logs/calls/filter-options/selected?kind=squad&ids=${localActiveSquadId}&q=secret`,
    ]) {
      const response = await app.getHttpAdapter().getInstance().inject({
        method: "GET",
        url,
        headers: { cookie: localCookie },
      });
      expect(response.statusCode).toBe(422);
    }
  });

  it("remains session-authenticated and dashboard-only", async () => {
    const unauthenticated = await app.getHttpAdapter().getInstance().inject({
      method: "GET",
      url: `/dashboard/v1/logs/calls/filter-options/selected?kind=squad&ids=${localActiveSquadId}`,
    });
    expect(unauthenticated.statusCode).toBe(401);
  });
});
