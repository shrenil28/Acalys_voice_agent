import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * Reordering Assistants within a folder, against a real backend and a real PostgreSQL.
 *
 * The dashboard could reorder its local list but had no endpoint to save it to, so the order
 * was lost on reload. `position` and its (organization, folder, position) index already
 * existed; only the write did not.
 *
 * The ordering is applied in one transaction, so what is asserted here is the whole-set
 * contract: an incomplete or foreign list is refused rather than partially applied, because a
 * partial apply leaves the omitted Assistants holding stale positions that collide with the
 * new ones.
 */

const PASSWORD = "correct-horse-battery-staple";

let app: NestFastifyApplication;
let sql: ReturnType<typeof postgres>;
let cookie: string;
let orgId: string;

function inject(options: any) {
  return app.getHttpAdapter().getInstance().inject(options);
}

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

async function signup(email: string, organizationName: string) {
  const response = await inject({
    method: "POST",
    url: "/dashboard/v1/auth/signup",
    payload: { email, password: PASSWORD, organizationName },
  });
  expect(response.statusCode).toBe(201);
  return { cookie: sessionCookie(response.headers["set-cookie"]), body: json<any>(response) };
}

async function createAssistant(name: string, as: string = cookie): Promise<string> {
  const response = await inject({
    method: "POST", url: "/dashboard/v1/assistants", headers: { cookie: as }, payload: { name },
  });
  expect(response.statusCode).toBe(201);
  return json<any>(response).id;
}

function reorder(assistantIds: string[], folderId: string | null = null, as: string = cookie) {
  return inject({
    method: "PUT",
    url: "/dashboard/v1/assistants/order",
    headers: { cookie: as },
    payload: folderId === null ? { assistantIds } : { folderId, assistantIds },
  });
}

/** Stored order, straight from PostgreSQL rather than from the response. */
async function storedOrder(folderId: string | null): Promise<string[]> {
  const rows = folderId === null
    ? await sql<{ id: string }[]>`
        SELECT id FROM assistants
        WHERE org_id = ${orgId} AND folder_id IS NULL AND deleted_at IS NULL
        ORDER BY position ASC, created_at ASC`
    : await sql<{ id: string }[]>`
        SELECT id FROM assistants
        WHERE org_id = ${orgId} AND folder_id = ${folderId} AND deleted_at IS NULL
        ORDER BY position ASC, created_at ASC`;
  return rows.map((row) => row.id);
}

beforeAll(async () => {
  await recreateTestDatabase();
  app = await createIntegrationApp();
  const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
  sql = postgres(url, { max: 4, prepare: false });

  const owner = await signup("assistant-order@example.com", "Assistant Order Org");
  cookie = owner.cookie;
  orgId = owner.body.organization.id;
});

afterAll(async () => {
  await sql?.end({ timeout: 5 });
  await app?.close();
});

describe.sequential("Assistant ordering", () => {
  it("persists a new order, and reports it back on the next read", async () => {
    const a = await createAssistant("Alpha");
    const b = await createAssistant("Bravo");
    const c = await createAssistant("Charlie");

    const response = await reorder([c, a, b]);
    expect(response.statusCode).toBe(200);

    // Asserted against the database rather than the response: a response can echo an order
    // without anything having been stored, which is exactly the state this endpoint fixes.
    expect(await storedOrder(null)).toEqual([c, a, b]);

    const listed = json<any>(await inject({
      method: "GET", url: "/dashboard/v1/assistants", headers: { cookie },
    }));
    const items = Array.isArray(listed) ? listed : listed.items;
    expect(items.map((item: any) => item.id)).toEqual([c, a, b]);
  });

  it("refuses an incomplete ordering rather than applying it in part", async () => {
    const before = await storedOrder(null);
    const response = await reorder([before[0]!]);
    expect(response.statusCode).toBe(422);
    // Applied in part, the omitted Assistants would keep stale positions colliding with the
    // new ones, and the resulting list would be an order nobody asked for.
    expect(await storedOrder(null)).toEqual(before);
  });

  it("refuses a duplicated id", async () => {
    const before = await storedOrder(null);
    const response = await reorder([before[0]!, before[0]!, before[1]!]);
    expect(response.statusCode).toBe(422);
    expect(await storedOrder(null)).toEqual(before);
  });

  it("does not let one organization reorder another's Assistants, or learn that they exist", async () => {
    const before = await storedOrder(null);
    const other = await signup("assistant-order-other@example.com", "Other Order Org");
    const foreign = await createAssistant("Foreign", other.cookie);

    // A foreign id mixed into a valid ordering.
    const mixed = await reorder([...before.slice(1), foreign]);
    expect(mixed.statusCode).toBe(422);

    // An entirely unknown id must be refused the same way, so the pair cannot be used to
    // tell which ids exist in some other organization.
    const unknown = await reorder([...before.slice(1), "asst_does_not_exist"]);
    expect(unknown.statusCode).toBe(422);
    expect(json<any>(mixed).error?.code).toBe(json<any>(unknown).error?.code);

    expect(await storedOrder(null)).toEqual(before);
  });

  it("keeps folders separate, since position only means anything within one", async () => {
    const folder = json<any>(await inject({
      method: "POST", url: "/dashboard/v1/assistant-folders", headers: { cookie }, payload: { name: "Group" },
    }));
    const rootBefore = await storedOrder(null);
    const moved = rootBefore[0]!;

    const move = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${moved}/move`, headers: { cookie },
      payload: { folderId: folder.id },
    });
    expect(move.statusCode).toBe(200);

    // The root ordering no longer includes the moved Assistant, so sending the old root list
    // must now be refused rather than silently dragging it back.
    const stale = await reorder(rootBefore);
    expect(stale.statusCode).toBe(422);

    const rootNow = await storedOrder(null);
    expect(rootNow).not.toContain(moved);
    expect((await reorder([...rootNow].reverse())).statusCode).toBe(200);
    expect(await storedOrder(null)).toEqual([...rootNow].reverse());
    // The folder's own ordering is untouched by the root reorder.
    expect(await storedOrder(folder.id)).toEqual([moved]);
  });

  it("serializes a reorder against a concurrent move into the same folder", async () => {
    // The reorder takes the same (organization, folder) advisory lock the move path takes.
    // Without it the two interleave: the move renumbers positions while the reorder is
    // writing them, and the folder ends up with duplicate or gapped positions belonging to
    // neither operation. Asserted rather than assumed, since the lock is invisible from
    // outside until it is missing.
    const folder = json<any>(await inject({
      method: "POST", url: "/dashboard/v1/assistant-folders", headers: { cookie }, payload: { name: "Race" },
    }));

    const ids: string[] = [];
    for (const name of ["One", "Two", "Three", "Four"]) {
      const id = await createAssistant(name);
      await inject({
        method: "POST", url: `/dashboard/v1/assistants/${id}/move`, headers: { cookie },
        payload: { folderId: folder.id },
      });
      ids.push(id);
    }
    const incoming = await createAssistant("Incoming");

    const [reordered, moved] = await Promise.all([
      reorder([...ids].reverse(), folder.id),
      inject({
        method: "POST", url: `/dashboard/v1/assistants/${incoming}/move`, headers: { cookie },
        payload: { folderId: folder.id },
      }),
    ]);

    // Whichever ran second observed the first's committed state; neither is corrupted.
    expect([200, 422]).toContain(reordered.statusCode);
    expect(moved.statusCode).toBe(200);

    const positions = await sql<{ id: string; position: number }[]>`
      SELECT id, position FROM assistants
      WHERE org_id = ${orgId} AND folder_id = ${folder.id} AND deleted_at IS NULL
      ORDER BY position ASC
    `;
    expect(positions).toHaveLength(5);
    // The invariant the lock exists to hold: every Assistant in the folder has a distinct
    // position. Interleaved writes produce collisions here.
    expect(new Set(positions.map((row) => row.position)).size).toBe(positions.length);
  });

  it("records the reorder once, as an internal event rather than a customer webhook", async () => {
    const current = await storedOrder(null);
    await reorder([...current].reverse());

    const audit = await sql<{ action: string }[]>`
      SELECT action FROM audit_events WHERE org_id = ${orgId} AND action = 'assistant.reordered'
    `;
    expect(audit.length).toBeGreaterThan(0);

    // Display order is presentation-only. One organization-scoped event, not one per
    // Assistant, and not something to wake a customer's endpoint for.
    const outbox = await sql<{ event_type: string }[]>`
      SELECT event_type FROM outbox_events
      WHERE org_id = ${orgId} AND event_type = 'assistant.reordered'
    `;
    expect(outbox.length).toBe(audit.length);
  });
});
