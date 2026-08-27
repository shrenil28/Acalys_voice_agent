import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { calls } from "../../src/common/db/schema.js";
import { CallService } from "../../src/modules/calls/call.service.js";
import { callSquadTargets, squads } from "../../src/modules/squads/squad.schema.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";
import { seedSquads } from "../helpers/squad-fixtures.js";

function json<T>(response: { body: string }): T { return JSON.parse(response.body) as T; }

type PgDiagnostic = {
  code?: unknown;
  constraintName?: unknown;
  detail?: unknown;
  message?: unknown;
};

function pgDiagnostics(error: unknown): PgDiagnostic[] {
  const seen = new Set<unknown>();
  const diagnostics: PgDiagnostic[] = [];
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const value = current as Record<string, unknown>;
    diagnostics.push({
      code: value.code,
      constraintName: value.constraint_name ?? value.constraint,
      detail: value.detail,
      message: value.message,
    });
    current = value.cause;
  }
  return diagnostics;
}

async function expectPgFailure(
  operation: PromiseLike<unknown>,
  code: string,
  constraintName?: string,
  messageIncludes?: string,
): Promise<void> {
  let received: unknown;
  try {
    await operation;
  } catch (error) {
    received = error;
  }

  expect(received, `Expected PostgreSQL ${code}, but the statement succeeded`).toBeDefined();
  const diagnostics = pgDiagnostics(received);
  const rendered = JSON.stringify(diagnostics, null, 2);
  expect(
    diagnostics.some((item) => item.code === code),
    `Expected PostgreSQL ${code}; received ${rendered}`,
  ).toBe(true);
  if (constraintName) {
    expect(
      diagnostics.some((item) => item.constraintName === constraintName),
      `Expected constraint ${constraintName}; received ${rendered}`,
    ).toBe(true);
  }
  if (messageIncludes) {
    expect(
      diagnostics.some((item) => typeof item.message === "string" && item.message.includes(messageIncludes)),
      `Expected message containing "${messageIncludes}"; received ${rendered}`,
    ).toBe(true);
  }
}

async function signup(app: NestFastifyApplication, email: string, organizationName: string) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/auth/signup",
    payload: { email, password: "correct-horse-battery-staple", organizationName },
  });
  expect(response.statusCode).toBe(201);
  return { cookie: sessionCookie(response.headers["set-cookie"]), body: json<any>(response) };
}

async function createPublishedAssistant(app: NestFastifyApplication, cookie: string, name: string) {
  const created = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name },
  });
  expect(created.statusCode).toBe(201);
  const assistant = json<any>(created);
  const published = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
    headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
  });
  expect(published.statusCode).toBe(200);
  return assistant;
}

async function persistSquad(db: Database, orgId: string, id: string, name: string, entryAssistantId: string) {
  await seedSquads(db, [{ id, orgId, name, entryAssistantId }]);
  return { id, name, entryAssistantId };
}

async function createWebCall(app: NestFastifyApplication, cookie: string, target: { assistantId?: string; squadId?: string }) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
    payload: { transport: { type: "web" }, ...target },
  });
  expect(response.statusCode).toBe(201);
  return json<any>(response);
}

async function createApiKey(app: NestFastifyApplication, cookie: string, name: string, allowedAssistants: string[]) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST", url: "/dashboard/v1/api-keys", headers: { cookie },
    payload: { name, scopes: ["call:read", "call:write"], allowedAssistants },
  });
  expect(response.statusCode).toBe(201);
  return json<any>(response).token as string;
}

describe.sequential("Phase 1B.1 saved Squad Call ownership and filtering", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let service: CallService;
  let cookie = "";
  let orgId = "";
  let assistantA = "";
  let assistantB = "";
  let squadA = "sqd_calls_a";
  let squadB = "sqd_calls_b";
  let squadACall = "";
  let squadBCall = "";
  let directAssistantCall = "";

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    service = app.get(CallService);
    const owner = await signup(app, "calls-squad-owner@example.com", "Calls Squad Org");
    cookie = owner.cookie;
    orgId = owner.body.organization.id;
    assistantA = (await createPublishedAssistant(app, cookie, "Squad Entry Alpha")).id;
    assistantB = (await createPublishedAssistant(app, cookie, "Squad Entry Beta")).id;
    await persistSquad(db, orgId, squadA, "Historical Support Squad", assistantA);
    await persistSquad(db, orgId, squadB, "Billing Escalation Squad", assistantB);
  });

  afterAll(async () => { await app?.close(); });

  it("persists authoritative saved Squad identity and keeps Assistant/Squad primary filters disjoint", async () => {
    const firstA = await createWebCall(app, cookie, { squadId: squadA });
    const secondA = await createWebCall(app, cookie, { squadId: squadA });
    const firstB = await createWebCall(app, cookie, { squadId: squadB });
    const direct = await createWebCall(app, cookie, { assistantId: assistantA });
    squadACall = firstA.id;
    squadBCall = firstB.id;
    directAssistantCall = direct.id;

    expect(firstA).toMatchObject({ squadId: squadA, assistantId: assistantA });
    expect(secondA).toMatchObject({ squadId: squadA, assistantId: assistantA });
    expect(firstB).toMatchObject({ squadId: squadB, assistantId: assistantB });
    expect(direct.squadId).toBeUndefined();

    const [stored] = await db.db.select().from(callSquadTargets).where(eq(callSquadTargets.id, firstA.id)).limit(1);
    expect(stored).toMatchObject({ targetKind: "squad", squadId: squadA, assistantId: assistantA, orgId });

    const one = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/calls?squadIds=${squadA}&limit=100`, headers: { cookie },
    });
    expect(one.statusCode).toBe(200);
    const oneIds = json<any[]>(one).map((call) => call.id);
    expect(oneIds).toEqual(expect.arrayContaining([firstA.id, secondA.id]));
    expect(oneIds).not.toContain(firstB.id);
    expect(oneIds).not.toContain(direct.id);

    const multiple = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/calls?squadIds=${squadB},${squadA},${squadA}&types=webCall&limit=100`, headers: { cookie },
    });
    expect(multiple.statusCode).toBe(200);
    const multipleIds = json<any[]>(multiple).map((call) => call.id);
    expect(multipleIds).toEqual(expect.arrayContaining([firstA.id, secondA.id, firstB.id]));
    expect(multipleIds).not.toContain(direct.id);

    const assistantOnly = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/calls?assistantIds=${assistantA}&limit=100`, headers: { cookie },
    });
    expect(json<any[]>(assistantOnly).map((call) => call.id)).toContain(direct.id);
    expect(json<any[]>(assistantOnly).map((call) => call.id)).not.toContain(firstA.id);

    const andAcrossGroups = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/calls?assistantIds=${assistantA}&squadIds=${squadA}&limit=100`, headers: { cookie },
    });
    expect(andAcrossGroups.statusCode).toBe(200);
    expect(json<any[]>(andAcrossGroups)).toEqual([]);

    const unknown = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/calls?squadIds=sqd_unknown_same_tenant&limit=100", headers: { cookie },
    });
    expect(unknown.statusCode).toBe(200);
    expect(json<any[]>(unknown)).toEqual([]);
  });

  it("binds cursor identity to normalized Squad selection without disturbing nullable sort semantics", async () => {
    const first = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/calls?squadIds=${squadA},${squadB}&sortBy=startedAt&sortDir=desc&limit=1`, headers: { cookie },
    });
    expect(first.statusCode).toBe(200);
    const cursor = first.headers["x-next-cursor"] as string;
    expect(cursor).toBeTruthy();

    const reorderedEquivalent = await app.getHttpAdapter().getInstance().inject({
      method: "GET",
      url: `/dashboard/v1/calls?squadIds=${squadB},${squadA},${squadB}&sortBy=startedAt&sortDir=desc&limit=1&cursor=${encodeURIComponent(cursor)}`,
      headers: { cookie },
    });
    expect(reorderedEquivalent.statusCode).toBe(200);

    const removedFilter = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/calls?sortBy=startedAt&sortDir=desc&limit=1&cursor=${encodeURIComponent(cursor)}`, headers: { cookie },
    });
    expect(removedFilter.statusCode).toBe(400);
    expect(json<any>(removedFilter).error.code).toBe("CURSOR_QUERY_MISMATCH");

    const changedFilter = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/calls?squadIds=${squadA}&sortBy=startedAt&sortDir=desc&limit=1&cursor=${encodeURIComponent(cursor)}`, headers: { cookie },
    });
    expect(changedFilter.statusCode).toBe(400);
  });

  it("keeps soft-deleted Squad Calls queryable and returns deleted searchable historical options", async () => {
    await db.db.update(squads).set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(squads.orgId, orgId), eq(squads.id, squadA)));

    const historical = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/calls?id=${encodeURIComponent(squadACall)}`, headers: { cookie },
    });
    expect(historical.statusCode).toBe(200);
    expect(json<any[]>(historical)).toContainEqual(expect.objectContaining({
      id: squadACall,
      squadId: squadA,
      squadName: "Historical Support Squad",
      squadDeleted: true,
    }));

    const byName = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: "/dashboard/v1/logs/calls/filter-options?kind=squad&q=Historical%20Support&limit=25", headers: { cookie },
    });
    expect(byName.statusCode).toBe(200);
    expect(json<any[]>(byName)).toContainEqual(expect.objectContaining({ id: squadA, label: "Historical Support Squad", deleted: true }));

    const byId = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/logs/calls/filter-options?kind=squad&q=${encodeURIComponent(squadA)}&limit=25`, headers: { cookie },
    });
    expect(json<any[]>(byId)).toContainEqual(expect.objectContaining({ id: squadA, deleted: true }));

    const staleCreate = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie }, payload: { transport: { type: "web" }, squadId: squadA },
    });
    expect(staleCreate.statusCode).toBe(404);
  });

  it("enforces cross-tenant and target-state invariants even through direct SQL", async () => {
    const other = await signup(app, "calls-squad-foreign@example.com", "Calls Squad Foreign Org");
    const otherAssistant = await createPublishedAssistant(app, other.cookie, "Foreign Squad Entry");
    const otherSquad = "sqd_calls_foreign";
    await persistSquad(db, other.body.organization.id, otherSquad, "Foreign Tenant Squad", otherAssistant.id);

    const attemptCall = (squadId: string) => app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, squadId },
    });
    const foreignCreate = await attemptCall(otherSquad);
    const missingCreate = await attemptCall("sqd_calls_never_existed");
    expect(foreignCreate.statusCode).toBe(404);
    expect(json<any>(foreignCreate).error.code).toBe(json<any>(missingCreate).error.code);
    expect(json<any>(foreignCreate).error.message).toBe(json<any>(missingCreate).error.message);

    const foreignFilter = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/calls?squadIds=${otherSquad}&limit=100`, headers: { cookie },
    });
    expect(foreignFilter.statusCode).toBe(200);
    expect(json<any[]>(foreignFilter)).toEqual([]);

    const directSql = await db.client.reserve();
    try {
      await expectPgFailure(
        directSql`UPDATE calls SET target_kind = 'squad', squad_id = ${otherSquad} WHERE id = ${directAssistantCall}`,
        "23514",
        undefined,
        "call request identity is immutable",
      );

      await expectPgFailure(
        directSql`UPDATE calls SET target_kind = 'assistant', squad_id = ${squadB} WHERE id = ${directAssistantCall}`,
        "23514",
        "calls_target_identity_chk",
      );

      await expectPgFailure(
        directSql`UPDATE calls SET assistant_id = ${assistantA} WHERE id = ${squadBCall}`,
        "23514",
        undefined,
        "call request identity is immutable",
      );
    } finally {
      await directSql.release();
    }
  });

  it("requires every saved Squad member to be allowed, not only the entry Assistant", async () => {
    const allowed = await createApiKey(app, cookie, "Squad allowed key", [assistantB]);
    const denied = await createApiKey(app, cookie, "Squad denied key", [assistantA]);
    const fullyAllowed = await createApiKey(app, cookie, "Whole Squad key", [assistantA, assistantB]);

    const created = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/call", headers: { authorization: `Bearer ${allowed}` },
      payload: { transport: { type: "web" }, squadId: squadB },
    });
    expect(created.statusCode).toBe(201);
    const publicCall = json<any>(created);
    expect(publicCall).toMatchObject({ squadId: squadB, assistantId: assistantB });

    const readable = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/call/${publicCall.id}`, headers: { authorization: `Bearer ${allowed}` },
    });
    expect(readable.statusCode).toBe(200);
    expect(json<any>(readable).squadId).toBe(squadB);

    const deniedCreate = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/call", headers: { authorization: `Bearer ${denied}` },
      payload: { transport: { type: "web" }, squadId: squadB },
    });
    expect(deniedCreate.statusCode).toBe(404);

    const mixed = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
      payload: {
        name: "Entry allowed but handoff denied",
        members: [
          {
            assistantId: assistantB, memberName: "entry",
            handoffTools: [{ name: "handoff_to_hidden", destinations: [{ kind: "member", toMemberName: "hidden" }] }],
          },
          { assistantId: assistantA, memberName: "hidden" },
        ],
      },
    });
    expect(mixed.statusCode).toBe(201);
    const mixedId = json<any>(mixed).id as string;

    const entryOnly = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/call", headers: { authorization: `Bearer ${allowed}` },
      payload: { transport: { type: "web" }, squadId: mixedId },
    });
    expect(entryOnly.statusCode).toBe(404);

    const wholeGraph = await app.getHttpAdapter().getInstance().inject({
      method: "POST", url: "/call", headers: { authorization: `Bearer ${fullyAllowed}` },
      payload: { transport: { type: "web" }, squadId: mixedId },
    });
    expect(wholeGraph.statusCode).toBe(201);

    const deniedRead = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/call/${publicCall.id}`, headers: { authorization: `Bearer ${denied}` },
    });
    expect(deniedRead.statusCode).toBe(404);

    const dashboardOnlyPublicFilter = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/call?squadIds=${squadB}`, headers: { authorization: `Bearer ${allowed}` },
    });
    expect([400, 422]).toContain(dashboardOnlyPublicFilter.statusCode);
  });

  it("serializes Call creation against Squad deletion and preserves committed historical identity", async () => {
    const raceSquad = "sqd_calls_create_race";
    await persistSquad(db, orgId, raceSquad, "Create Race Squad", assistantB);

    const [createResult, deleteResult] = await Promise.allSettled([
      app.getHttpAdapter().getInstance().inject({
        method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
        payload: { transport: { type: "web" }, squadId: raceSquad },
      }),
      db.db.update(squads).set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(squads.orgId, orgId), eq(squads.id, raceSquad))),
    ]);
    expect(deleteResult.status).toBe("fulfilled");
    expect(createResult.status).toBe("fulfilled");
    if (createResult.status !== "fulfilled") throw createResult.reason;
    expect([201, 404]).toContain(createResult.value.statusCode);

    const rows = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/calls?squadIds=${raceSquad}&limit=100`, headers: { cookie },
    });
    expect(rows.statusCode).toBe(200);
    if (createResult.value.statusCode === 201) {
      const created = json<any>(createResult.value);
      expect(json<any[]>(rows)).toContainEqual(expect.objectContaining({ id: created.id, squadId: raceSquad, squadDeleted: true }));
    } else {
      expect(json<any[]>(rows)).toEqual([]);
    }
  });

  it("querying while a Squad is deleted never hides the historical Call", async () => {
    const raceSquad = "sqd_calls_query_race";
    await persistSquad(db, orgId, raceSquad, "Query Race Squad", assistantB);
    const created = await createWebCall(app, cookie, { squadId: raceSquad });

    const [queryResult, deleteResult] = await Promise.all([
      app.getHttpAdapter().getInstance().inject({
        method: "GET", url: `/dashboard/v1/calls?squadIds=${raceSquad}&limit=100`, headers: { cookie },
      }),
      db.db.update(squads).set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(squads.orgId, orgId), eq(squads.id, raceSquad))),
    ]);
    expect(deleteResult).toBeDefined();
    expect(queryResult.statusCode).toBe(200);
    expect(json<any[]>(queryResult).map((call) => call.id)).toContain(created.id);

    const after = await app.getHttpAdapter().getInstance().inject({
      method: "GET", url: `/dashboard/v1/calls?squadIds=${raceSquad}&limit=100`, headers: { cookie },
    });
    expect(json<any[]>(after)).toContainEqual(expect.objectContaining({ id: created.id, squadDeleted: true }));
  });
});
