import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { and, eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { calls, squads } from "../../src/common/db/schema.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

function hasPgDiagnostic(error: unknown, code: string, messageIncludes: string): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const value = current as Record<string, unknown>;
    if (
      value.code === code
      && typeof value.message === "string"
      && value.message.includes(messageIncludes)
    ) return true;
    current = value.cause;
  }
  return false;
}

async function expectImmutable(operation: PromiseLike<unknown>): Promise<void> {
  let received: unknown;
  try {
    await operation;
  } catch (error) {
    received = error;
  }
  expect(received, "Expected direct SQL target mutation to be rejected").toBeDefined();
  expect(hasPgDiagnostic(received, "23514", "call request identity is immutable")).toBe(true);
}

async function signup(app: NestFastifyApplication) {
  const response = await app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/auth/signup",
    payload: {
      email: "calls-squad-target-immutability@example.com",
      password: "correct-horse-battery-staple",
      organizationName: "Calls Squad Target Immutability",
    },
  });
  expect(response.statusCode).toBe(201);
  return {
    cookie: sessionCookie(response.headers["set-cookie"]),
    orgId: json<any>(response).organization.id as string,
  };
}

async function createPublishedAssistant(app: NestFastifyApplication, cookie: string): Promise<string> {
  const created = await app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: "/dashboard/v1/assistants",
    headers: { cookie },
    payload: { name: "Immutable Squad Entry" },
  });
  expect(created.statusCode).toBe(201);
  const assistant = json<any>(created);
  const published = await app.getHttpAdapter().getInstance().inject({
    method: "POST",
    url: `/dashboard/v1/assistants/${assistant.id}/publish`,
    headers: { cookie, "if-match": created.headers.etag as string },
    payload: {},
  });
  expect(published.statusCode).toBe(200);
  return assistant.id as string;
}

describe.sequential("Phase 1B.1 Call Squad target immutability", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let cookie = "";
  let orgId = "";
  let assistantId = "";
  let callId = "";
  const originalSquadId = "sqd_immutable_original";
  const alternateSquadId = "sqd_immutable_alternate";

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    const account = await signup(app);
    cookie = account.cookie;
    orgId = account.orgId;
    assistantId = await createPublishedAssistant(app, cookie);

    const now = new Date();
    await db.db.insert(squads).values([
      {
        id: originalSquadId,
        orgId,
        name: "Immutable Original Squad",
        entryAssistantId: assistantId,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: alternateSquadId,
        orgId,
        name: "Immutable Alternate Squad",
        entryAssistantId: assistantId,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const created = await app.getHttpAdapter().getInstance().inject({
      method: "POST",
      url: "/dashboard/v1/calls",
      headers: { cookie },
      payload: { transport: { type: "web" }, squadId: originalSquadId },
    });
    expect(created.statusCode).toBe(201);
    callId = json<any>(created).id as string;
  });

  afterAll(async () => {
    await app?.close();
  });

  it("rejects a structurally valid same-entry Squad reassignment and preserves ownership", async () => {
    const directSql = await db.client.reserve();
    try {
      await expectImmutable(
        directSql`UPDATE calls SET squad_id = ${alternateSquadId} WHERE id = ${callId}`,
      );
    } finally {
      await directSql.release();
    }

    const [stored] = await db.db.select({
      targetKind: calls.targetKind,
      squadId: calls.squadId,
      assistantId: calls.assistantId,
    }).from(calls).where(and(eq(calls.orgId, orgId), eq(calls.id, callId))).limit(1);

    expect(stored).toEqual({
      targetKind: "squad",
      squadId: originalSquadId,
      assistantId,
    });
  });

  it("rejects retargeting a persisted Squad Call into a direct Assistant Call", async () => {
    const directSql = await db.client.reserve();
    try {
      await expectImmutable(
        directSql`UPDATE calls SET target_kind = 'assistant', squad_id = NULL WHERE id = ${callId}`,
      );
    } finally {
      await directSql.release();
    }

    const [stored] = await db.db.select({
      targetKind: calls.targetKind,
      squadId: calls.squadId,
      assistantId: calls.assistantId,
    }).from(calls).where(and(eq(calls.orgId, orgId), eq(calls.id, callId))).limit(1);

    expect(stored).toEqual({
      targetKind: "squad",
      squadId: originalSquadId,
      assistantId,
    });
  });
});
