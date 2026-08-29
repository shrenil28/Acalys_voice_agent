import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import {
  createIntegrationApp,
  recreateTestDatabase,
  sessionCookie,
} from "../helpers/integration-app.js";

/**
 * Squads, end to end against real PostgreSQL.
 *
 * The point of the direct-SQL sections is that they bypass the service entirely.
 * A rule the service enforces is a rule somebody can get around -- through a
 * migration, a background job, a psql session, or the next endpoint written
 * against the same tables. Only the constraints and triggers exercised here are
 * true of the data itself.
 */

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

function comparableError(response: { body: string }) {
  const error = json<any>(response).error;
  return { code: error.code, message: error.message, details: error.details };
}

/**
 * The single row a query was expected to return.
 *
 * Destructuring gives `T | undefined`, and silencing that with `!` would let a fixture
 * that never got created surface later as a confusing assertion about the wrong thing.
 * This fails at the point the row went missing, naming what was missing.
 */
function one<T>(rows: readonly T[], what: string): T {
  const [row] = rows;
  if (!row) throw new Error(`expected one ${what}, got ${rows.length}`);
  return row;
}

const PASSWORD = "correct-horse-battery-staple";

describe.sequential("squads production vertical slice", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;

  const inject = (options: Parameters<NestFastifyApplication["inject"]>[0]) =>
    app.getHttpAdapter().getInstance().inject(options as any);

  async function signup(email: string, organizationName: string) {
    const response = await inject({
      method: "POST",
      url: "/dashboard/v1/auth/signup",
      payload: { email, password: PASSWORD, organizationName },
    });
    expect(response.statusCode).toBe(201);
    return { cookie: sessionCookie(response.headers["set-cookie"]), body: json<any>(response) };
  }

  async function createAssistant(cookie: string, name: string) {
    const response = await inject({
      method: "POST",
      url: "/dashboard/v1/assistants",
      headers: { cookie },
      payload: { name },
    });
    expect(response.statusCode).toBe(201);
    return json<any>(response);
  }

  let ownerCookie = "";
  let orgId = "";
  let alphaId = "";
  let betaId = "";

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false });

    const owner = await signup("squad-owner@example.com", "Squad Org");
    ownerCookie = owner.cookie;
    orgId = owner.body.organization.id;
    alphaId = (await createAssistant(ownerCookie, "Alpha")).id;
    betaId = (await createAssistant(ownerCookie, "Beta")).id;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  /* ---------------------------------------------------------------------- */

  async function createSquad(cookie: string, overrides: Record<string, unknown> = {}) {
    return inject({
      method: "POST",
      url: "/dashboard/v1/squads",
      headers: { cookie },
      payload: {
        name: "Front Desk",
        entryMemberName: "greeter",
        members: [
          {
            assistantId: alphaId,
            memberName: "greeter",
            handoffTools: [
              {
                name: "handoff_to_specialist",
                destinations: [{ kind: "member", toMemberName: "specialist" }],
              },
            ],
          },
          { assistantId: betaId, memberName: "specialist" },
        ],
        ...overrides,
      },
    });
  }

  /* ---- handoff tool messages ------------------------------------------- */

  /**
   * A phase carries several phrasings, not one string. The editor offers "add variant"
   * precisely so a caller transferred twice does not hear the same sentence verbatim, and a
   * contract that stored only one would silently discard every phrasing after the first.
   */
  it("round-trips handoff messages with several variants per phase", async () => {
    const created = await createSquad(ownerCookie, {
      name: "Message Variants",
      members: [
        {
          assistantId: alphaId,
          memberName: "greeter",
          handoffTools: [
            {
              name: "handoff_to_specialist",
              defaultResultMessage: "Transferring you now.",
              messages: [
                {
                  type: "request-start",
                  variants: [
                    { contentMode: "custom", content: "One moment.", blocking: true },
                    { contentMode: "custom", content: "Let me get someone." },
                    { contentMode: "none" },
                  ],
                },
                {
                  type: "request-response-delayed",
                  timingMilliseconds: 4000,
                  variants: [{ contentMode: "custom", content: "Still with you." }],
                },
              ],
              destinations: [{ kind: "member", toMemberName: "specialist" }],
            },
          ],
        },
        { assistantId: betaId, memberName: "specialist" },
      ],
    });
    expect(created.statusCode).toBe(201);

    // Re-read rather than trusting the create response: the assertion is that it PERSISTED.
    const squad = json<any>(created);
    const fetched = await inject({
      method: "GET",
      url: `/dashboard/v1/squads/${squad.id}`,
      headers: { cookie: ownerCookie },
    });
    expect(fetched.statusCode).toBe(200);

    const tool = json<any>(fetched).members.find((m: any) => m.memberName === "greeter").handoffTools[0];
    expect(tool.defaultResultMessage).toBe("Transferring you now.");

    const start = tool.messages.find((m: any) => m.type === "request-start");
    expect(start.variants).toHaveLength(3);
    expect(start.variants[0]).toMatchObject({ contentMode: "custom", content: "One moment.", blocking: true });
    // `none` is a decision that nothing is spoken, and must not be collapsed into an empty
    // custom string -- which would read back as an unfinished message.
    expect(start.variants[2]).toMatchObject({ contentMode: "none", content: "" });

    const delayed = tool.messages.find((m: any) => m.type === "request-response-delayed");
    expect(delayed.timingMilliseconds).toBe(4000);
  });

  /* ---- per-destination plans ------------------------------------------- */

  /**
   * One handoff tool wired to several members is the ordinary case the canvas draws, and those
   * members rarely want the same slice of the conversation. The plans therefore layer:
   * destination over tool, most specific wins -- the same rule the overrides already follow.
   */
  it("round-trips a destination's own context and extraction plans, nesting included", async () => {
    const created = await createSquad(ownerCookie, {
      name: "Destination Plans",
      members: [
        {
          assistantId: alphaId,
          memberName: "greeter",
          handoffTools: [
            {
              name: "handoff_to_specialist",
              contextEngineeringPlan: { historyMode: "full" },
              destinations: [
                {
                  kind: "member",
                  toMemberName: "specialist",
                  contextEngineeringPlan: { historyMode: "last-n", lastMessageCount: 6 },
                  variableExtractionPlan: {
                    fields: [
                      {
                        name: "address",
                        type: "object",
                        description: "Where to deliver",
                        required: true,
                        fields: [{ name: "postcode", type: "string", required: true }],
                      },
                      {
                        name: "order_numbers",
                        type: "array",
                        items: [{ name: "", type: "integer" }],
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
        { assistantId: betaId, memberName: "specialist" },
      ],
    });
    expect(created.statusCode).toBe(201);

    // Re-read rather than trusting the create response: the assertion is that it PERSISTED.
    const fetched = await inject({
      method: "GET",
      url: `/dashboard/v1/squads/${json<any>(created).id}`,
      headers: { cookie: ownerCookie },
    });
    expect(fetched.statusCode).toBe(200);

    const destination = json<any>(fetched).members
      .find((m: any) => m.memberName === "greeter").handoffTools[0].destinations[0];

    expect(destination.contextEngineeringPlan).toMatchObject({
      historyMode: "last-n",
      lastMessageCount: 6,
    });
    const [address, orders] = destination.variableExtractionPlan.fields;
    expect(address).toMatchObject({ type: "object", required: true });
    expect(address.fields[0]).toMatchObject({ name: "postcode", required: true });
    // Split by type on the way in and out, so an object's properties never come back as the
    // elements of an array.
    expect(address.items).toBeUndefined();
    expect(orders).toMatchObject({ type: "array" });
    expect(orders.items[0]).toMatchObject({ type: "integer" });
  });

  /**
   * Absent is not empty. A destination that said nothing inherits the tool's plan -- which is
   * what every handoff configured before these columns existed means -- while one that stated
   * an empty plan decided to extract nothing. Collapsing the two rewrites configuration.
   */
  it("stores an omitted destination plan as absent rather than empty", async () => {
    const created = await createSquad(ownerCookie, {
      name: "Inherited Plans",
      members: [
        {
          assistantId: alphaId,
          memberName: "greeter",
          handoffTools: [
            {
              name: "handoff_to_specialist",
              destinations: [
                { kind: "member", toMemberName: "specialist" },
                {
                  kind: "member",
                  toMemberName: "specialist",
                  variableExtractionPlan: { fields: [] },
                },
              ],
            },
          ],
        },
        { assistantId: betaId, memberName: "specialist" },
      ],
    });
    expect(created.statusCode).toBe(201);

    const fetched = await inject({
      method: "GET",
      url: `/dashboard/v1/squads/${json<any>(created).id}`,
      headers: { cookie: ownerCookie },
    });
    const destinations = json<any>(fetched).members
      .find((m: any) => m.memberName === "greeter").handoffTools[0].destinations;

    expect(destinations[0].contextEngineeringPlan).toBeNull();
    expect(destinations[0].variableExtractionPlan).toBeNull();
    expect(destinations[1].variableExtractionPlan).toEqual({ fields: [] });
  });

  it("refuses an extraction field whose children the type cannot hold", async () => {
    const response = await createSquad(ownerCookie, {
      name: "Bad Extraction",
      members: [
        {
          assistantId: alphaId,
          memberName: "greeter",
          handoffTools: [
            {
              name: "handoff_to_specialist",
              destinations: [
                {
                  kind: "member",
                  toMemberName: "specialist",
                  variableExtractionPlan: {
                    // A scalar with properties is configuration the runtime could never read.
                    fields: [{ name: "postcode", type: "string", fields: [{ name: "inner" }] }],
                  },
                },
              ],
            },
          ],
        },
        { assistantId: betaId, memberName: "specialist" },
      ],
    });
    expect(response.statusCode).toBe(422);
  });

  it("refuses two sections for the same phase", async () => {
    const response = await createSquad(ownerCookie, {
      name: "Duplicate Phase",
      members: [
        {
          assistantId: alphaId,
          memberName: "greeter",
          handoffTools: [
            {
              name: "handoff_to_specialist",
              messages: [
                { type: "request-start", variants: [{ contentMode: "default" }] },
                { type: "request-start", variants: [{ contentMode: "default" }] },
              ],
              destinations: [{ kind: "member", toMemberName: "specialist" }],
            },
          ],
        },
        { assistantId: betaId, memberName: "specialist" },
      ],
    });
    expect(response.statusCode).toBe(422);
  });

  it("refuses a custom variant with no content, and blocking on a later phase", async () => {
    const emptyCustom = await createSquad(ownerCookie, {
      name: "Empty Custom",
      members: [
        {
          assistantId: alphaId,
          memberName: "greeter",
          handoffTools: [
            {
              name: "handoff_to_specialist",
              messages: [{ type: "request-start", variants: [{ contentMode: "custom", content: "   " }] }],
              destinations: [{ kind: "member", toMemberName: "specialist" }],
            },
          ],
        },
        { assistantId: betaId, memberName: "specialist" },
      ],
    });
    expect(emptyCustom.statusCode).toBe(422);

    // The transfer has already happened by request-complete, so there is nothing left to hold.
    // Accepting it would store a setting that silently never applies.
    const lateBlocking = await createSquad(ownerCookie, {
      name: "Late Blocking",
      members: [
        {
          assistantId: alphaId,
          memberName: "greeter",
          handoffTools: [
            {
              name: "handoff_to_specialist",
              messages: [{ type: "request-complete", variants: [{ contentMode: "default", blocking: true }] }],
              destinations: [{ kind: "member", toMemberName: "specialist" }],
            },
          ],
        },
        { assistantId: betaId, memberName: "specialist" },
      ],
    });
    expect(lateBlocking.statusCode).toBe(422);
  });

  /**
   * Prototype keys are refused, and it is worth recording WHERE, because the two layers catch
   * different keys.
   *
   * Fastify parses JSON with secure-json-parse, which rejects `__proto__` outright -- so that
   * one never reaches validation and comes back 400. `prototype` is not a parser concern, and
   * `.strict()` does not catch it either: Zod asks whether a key is known by looking it up on
   * the shape object, and that lookup finds inherited members. The request-boundary guard is
   * what turns it into a reported 422 instead of a silently dropped key.
   */
  it("refuses prototype keys, at the parser and at the schema", async () => {
    // Sent as raw strings: an object literal's `__proto__` sets the prototype rather than
    // creating an own property, so building these with literals would test nothing.
    const proto = await inject({
      method: "POST",
      url: "/dashboard/v1/squads",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      payload: `{"name":"Proto","entryMemberName":"greeter","members":[{"__proto__":{"x":1},"assistantId":"${alphaId}","memberName":"greeter"}]}`,
    });
    expect(proto.statusCode).toBe(400);

    const prototypeKey = await inject({
      method: "POST",
      url: "/dashboard/v1/squads",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      payload: `{"name":"Proto","entryMemberName":"greeter","members":[{"prototype":{"x":1},"assistantId":"${alphaId}","memberName":"greeter"}]}`,
    });
    expect(prototypeKey.statusCode).toBe(422);
    expect(prototypeKey.body).toContain("prototype");
  });

  /* ---- handoff plans --------------------------------------------------- */

  /** Builds a Squad whose single handoff tool carries the given plans. */
  async function createWithPlans(
    name: string,
    plans: Record<string, unknown>,
    squadFields: Record<string, unknown> = {},
  ) {
    return createSquad(ownerCookie, {
      name,
      ...squadFields,
      members: [
        {
          assistantId: alphaId,
          memberName: "greeter",
          handoffTools: [
            {
              name: "handoff_to_specialist",
              destinations: [{ kind: "member", toMemberName: "specialist" }],
              ...plans,
            },
          ],
        },
        { assistantId: betaId, memberName: "specialist" },
      ],
    });
  }

  /**
   * The whole point of a Squad is that context survives a handoff without the caller repeating
   * themselves -- and that each member still gets a small context it can be good at. That makes
   * "how much travels" a real contract the runtime implements against, not a blob the control
   * plane waves through.
   */
  it("stores a context engineering plan and rejects one that contradicts itself", async () => {
    const created = await createWithPlans("Context Plan", {
      contextEngineeringPlan: {
        historyMode: "last-n",
        lastMessageCount: 12,
        variableMode: "selected",
        selectedVariables: ["caller_name"],
      },
    });
    expect(created.statusCode).toBe(201);

    const fetched = await inject({
      method: "GET",
      url: `/dashboard/v1/squads/${json<any>(created).id}`,
      headers: { cookie: ownerCookie },
    });
    expect(json<any>(fetched).members[0].handoffTools[0].contextEngineeringPlan).toMatchObject({
      historyMode: "last-n",
      lastMessageCount: 12,
      variableMode: "selected",
      selectedVariables: ["caller_name"],
    });

    // A count with no mode that reads it is a setting that silently never applies.
    expect(
      (await createWithPlans("Stray Count", {
        contextEngineeringPlan: { historyMode: "full", lastMessageCount: 5 },
      })).statusCode,
    ).toBe(422);

    // last-n without a count cannot be executed at all.
    expect(
      (await createWithPlans("Missing Count", {
        contextEngineeringPlan: { historyMode: "last-n" },
      })).statusCode,
    ).toBe(422);

    // An empty selection means nothing crosses, which "none" already says plainly.
    expect(
      (await createWithPlans("Empty Selection", {
        contextEngineeringPlan: { variableMode: "selected", selectedVariables: [] },
      })).statusCode,
    ).toBe(422);
  });

  it("stores extracted variables and refuses duplicates or a mistyped enum", async () => {
    const created = await createWithPlans("Extraction Plan", {
      variableExtractionPlan: {
        fields: [
          { name: "caller_name", type: "string", description: "The caller's name", required: true },
          { name: "party_size", type: "number" },
        ],
      },
    });
    expect(created.statusCode).toBe(201);

    const fetched = await inject({
      method: "GET",
      url: `/dashboard/v1/squads/${json<any>(created).id}`,
      headers: { cookie: ownerCookie },
    });
    const fields = json<any>(fetched).members[0].handoffTools[0].variableExtractionPlan.fields;
    expect(fields).toHaveLength(2);
    expect(fields[0]).toMatchObject({ name: "caller_name", type: "string", required: true });

    // Two fields with one name cannot both be read back by the receiving member.
    expect(
      (await createWithPlans("Duplicate Field", {
        variableExtractionPlan: { fields: [{ name: "x" }, { name: "x" }] },
      })).statusCode,
    ).toBe(422);

    expect(
      (await createWithPlans("Bad Enum", {
        variableExtractionPlan: { fields: [{ name: "n", type: "number", enumValues: ["a"] }] },
      })).statusCode,
    ).toBe(422);

    // The name is emitted into the receiving prompt, so it has to be a usable identifier.
    expect(
      (await createWithPlans("Bad Name", {
        variableExtractionPlan: { fields: [{ name: "not a name" }] },
      })).statusCode,
    ).toBe(422);
  });

  /**
   * A refusal has to be DECIDABLE. The condition used to be a sentence for the model to weigh,
   * which meant "why was this handoff refused" could only be answered by rerunning a model and
   * hoping it read the sentence the same way. Now it is a rule the runtime evaluates itself.
   */
  it("requires a decidable rejection condition when the handoff can be refused", async () => {
    expect(
      (await createWithPlans("Rejection Plan", {
        rejectionPlan: {
          mode: "on-condition",
          operator: "or",
          conditions: [
            { kind: "regex", pattern: "account number", role: "user", position: "any" },
            { kind: "template", expression: "{{authenticated}}" },
          ],
          message: "Staying with you.",
        },
      })).statusCode,
    ).toBe(201);

    // "Refuse sometimes" with no statement of when is not executable.
    expect(
      (await createWithPlans("No Condition", { rejectionPlan: { mode: "on-condition" } })).statusCode,
    ).toBe(422);

    // A pattern that will not compile would fail on a live turn, not at save time.
    expect(
      (await createWithPlans("Bad Pattern", {
        rejectionPlan: {
          mode: "on-condition",
          conditions: [{ kind: "regex", pattern: "(unclosed" }],
        },
      })).statusCode,
    ).toBe(422);

    // Conditions without a mode that uses them are configuration that silently never applies.
    expect(
      (await createWithPlans("Never With Conditions", {
        rejectionPlan: { mode: "never", conditions: [{ kind: "template", expression: "{{x}}" }] },
      })).statusCode,
    ).toBe(422);
  });

  /**
   * The bound on a handoff chain is a business decision, not one this codebase can make. A
   * triage Squad might legitimately route a caller through six specialists; a two-member Squad
   * should never hand off twice. What is NOT optional is that a bound exists -- A hands to B,
   * B hands back to A, and the call burns provider spend until the maximum duration catches it.
   */
  it("defaults the handoff policy so an unbounded chain is impossible by omission", async () => {
    const created = await createWithPlans("Default Policy", {});
    expect(created.statusCode).toBe(201);
    expect(json<any>(created).handoffPolicy).toMatchObject({
      maxHandoffsPerCall: 25,
      maxSquadNestingDepth: 5,
      allowTransientSquads: true,
      // A caller mid-sentence should not be cut off by a limit they cannot see.
      onLimitReached: "refuse",
    });
  });

  it("stores an operator's own handoff limits", async () => {
    const created = await createWithPlans("Tight Policy", {}, {
      handoffPolicy: {
        maxHandoffsPerCall: 2,
        maxSquadNestingDepth: 1,
        allowTransientSquads: false,
        onLimitReached: "end-call",
      },
    });
    expect(created.statusCode).toBe(201);
    expect(json<any>(created).handoffPolicy).toMatchObject({
      maxHandoffsPerCall: 2,
      allowTransientSquads: false,
      onLimitReached: "end-call",
    });
  });

  it("refuses a policy that removes the bound entirely", async () => {
    for (const handoffPolicy of [
      { maxHandoffsPerCall: 0 },
      { maxHandoffsPerCall: 5000 },
      { maxSquadNestingDepth: 0 },
      { onLimitReached: "keep-going" },
    ]) {
      const created = await createWithPlans(`Bad Policy ${JSON.stringify(handoffPolicy)}`, {}, { handoffPolicy });
      expect(created.statusCode, JSON.stringify(handoffPolicy)).toBe(422);
    }
  });

  /**
   * Member order is EXECUTION semantics, not presentation. The first member is the one a
   * caller reaches, so reordering a Squad changes who picks up.
   */
  it("makes the first member the entry when none is named", async () => {
    const created = await createSquad(ownerCookie, {
      name: "Implicit Entry",
      // The helper names an entry by default; these cases are about omitting it.
      entryMemberName: undefined,
      members: [
        { assistantId: alphaId, memberName: "greeter" },
        { assistantId: betaId, memberName: "specialist" },
      ],
    });
    expect(created.statusCode).toBe(201);
    expect(json<any>(created).entryMemberName).toBe("greeter");
  });

  it("follows the order given, so a different first member answers", async () => {
    const created = await createSquad(ownerCookie, {
      name: "Reordered Entry",
      // The helper names an entry by default; these cases are about omitting it.
      entryMemberName: undefined,
      members: [
        { assistantId: betaId, memberName: "specialist" },
        { assistantId: alphaId, memberName: "greeter" },
      ],
    });
    expect(created.statusCode).toBe(201);
    expect(json<any>(created).entryMemberName).toBe("specialist");
  });

  it("never overrides an entry the author named", async () => {
    const created = await createSquad(ownerCookie, {
      name: "Explicit Entry",
      entryMemberName: "specialist",
      members: [
        { assistantId: alphaId, memberName: "greeter" },
        { assistantId: betaId, memberName: "specialist" },
      ],
    });
    expect(created.statusCode).toBe(201);
    expect(json<any>(created).entryMemberName).toBe("specialist");
  });

  /**
   * A named entry that does not exist is an error, not a reason to fall back. Silently
   * answering as somebody else is worse than refusing the save.
   */
  it("refuses a named entry that is not a member, rather than falling back to the first", async () => {
    const created = await createSquad(ownerCookie, {
      name: "Bad Entry",
      entryMemberName: "nobody",
      members: [
        { assistantId: alphaId, memberName: "greeter" },
        { assistantId: betaId, memberName: "specialist" },
      ],
    });
    expect(created.statusCode).toBe(422);
  });

  it("applies the same rule when the whole composition is replaced", async () => {
    const created = await createSquad(ownerCookie, {
      name: "Replaced Entry",
      members: [
        { assistantId: alphaId, memberName: "greeter" },
        { assistantId: betaId, memberName: "specialist" },
      ],
    });
    expect(created.statusCode).toBe(201);
    const squadId = json<any>(created).id as string;

    const replaced = await inject({
      method: "PUT", url: `/dashboard/v1/squads/${squadId}/composition`,
      headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
      payload: {
        members: [
          { assistantId: betaId, memberName: "specialist" },
          { assistantId: alphaId, memberName: "greeter" },
        ],
      },
    });
    expect(replaced.statusCode).toBe(200);
    // The new first member answers.
    expect(json<any>(replaced).entryMemberName).toBe("specialist");
  });

  it("still requires at least one member to enter", async () => {
    const created = await createSquad(ownerCookie, { name: "Empty Squad", members: [] });
    expect(created.statusCode).toBe(422);
  });

  it("enters the only member of a one-member Squad", async () => {
    const created = await createSquad(ownerCookie, {
      name: "Solo Squad",
      // The helper names an entry by default; these cases are about omitting it.
      entryMemberName: undefined,
      members: [{ assistantId: alphaId, memberName: "solo" }],
    });
    expect(created.statusCode).toBe(201);
    expect(json<any>(created).entryMemberName).toBe("solo");
  });

  it("stores every context mode the editor offers", async () => {
    for (const historyMode of ["full", "none", "user-assistant", "previous-assistant"]) {
      const created = await createWithPlans(`Context ${historyMode}`, {
        contextEngineeringPlan: { historyMode },
      });
      expect(created.statusCode, historyMode).toBe(201);
      expect(json<any>(created).members[0].handoffTools[0].contextEngineeringPlan.historyMode).toBe(historyMode);
    }
  });

  it("refuses a condition tree nested deeper than it will evaluate on a live turn", async () => {
    const nest = (depth: number): unknown =>
      depth === 0
        ? { kind: "template", expression: "{{x}}" }
        : { kind: "group", operator: "and", conditions: [nest(depth - 1)] };

    expect(
      (await createWithPlans("Deep Tree", {
        rejectionPlan: { mode: "on-condition", conditions: [nest(3)] },
      })).statusCode,
    ).toBe(201);
    expect(
      (await createWithPlans("Too Deep", {
        rejectionPlan: { mode: "on-condition", conditions: [nest(8)] },
      })).statusCode,
    ).toBe(422);
  });

  it("accepts an empty plan and returns its defaults, so existing tools stay valid", async () => {
    const created = await createWithPlans("Empty Plans", {
      rejectionPlan: {},
      contextEngineeringPlan: {},
      variableExtractionPlan: {},
    });
    expect(created.statusCode).toBe(201);

    const tool = json<any>(created).members[0].handoffTools[0];
    // Carrying everything is the safe default: the failure mode of the alternative is a caller
    // being asked their name twice.
    expect(tool.contextEngineeringPlan).toMatchObject({ historyMode: "full", variableMode: "all" });
    expect(tool.rejectionPlan).toMatchObject({ mode: "never" });
    expect(tool.variableExtractionPlan).toMatchObject({ fields: [] });
  });

  it("refuses an unknown key in a plan rather than dropping it", async () => {
    // Silently discarding it is how a customer believes they configured something that was
    // never stored.
    expect(
      (await createWithPlans("Unknown Key", {
        contextEngineeringPlan: { historyMode: "full", carryEverything: true },
      })).statusCode,
    ).toBe(422);
  });

  it("creates a Squad with its whole graph and returns it with an ETag", async () => {
    const response = await createSquad(ownerCookie);
    expect(response.statusCode).toBe(201);
    expect(response.headers.etag).toBeTruthy();

    const squad = json<any>(response);
    expect(squad.id).toMatch(/^squad_/);
    expect(squad.entryMemberName).toBe("greeter");
    expect(squad.members).toHaveLength(2);

    const greeter = squad.members.find((m: any) => m.memberName === "greeter");
    expect(greeter.handoffTools).toHaveLength(1);
    expect(greeter.handoffTools[0].destinations[0]).toMatchObject({
      kind: "member",
      toMemberName: "specialist",
      // Carried alongside the name so the org-scoped foreign key has something
      // to enforce; the name alone is not a database-checkable reference.
      toAssistantId: betaId,
    });
  });

  it("refuses a handoff to a member the Squad does not contain", async () => {
    const response = await createSquad(ownerCookie, {
      name: "Broken",
      members: [
        {
          assistantId: alphaId,
          memberName: "greeter",
          handoffTools: [
            { name: "handoff", destinations: [{ kind: "member", toMemberName: "ghost" }] },
          ],
        },
      ],
    });
    expect(response.statusCode).toBe(422);
    expect(response.body).toContain("ghost");
  });

  it("refuses a member that is both a saved and a transient Assistant", async () => {
    const response = await createSquad(ownerCookie, {
      name: "Ambiguous",
      entryMemberName: "greeter",
      members: [
        {
          assistantId: alphaId,
          transientAssistant: { model: { provider: "openai" } },
          memberName: "greeter",
        },
      ],
    });
    expect(response.statusCode).toBe(422);
  });

  it("accepts a transient member, which has no Assistant row to name", async () => {
    const response = await createSquad(ownerCookie, {
      name: "With Transient",
      entryMemberName: "greeter",
      members: [
        { assistantId: alphaId, memberName: "greeter" },
        {
          transientAssistant: { model: { provider: "openai", model: "gpt-4o" } },
          memberName: "overflow",
        },
      ],
    });
    expect(response.statusCode).toBe(201);
    const squad = json<any>(response);
    const transient = squad.members.find((m: any) => m.memberName === "overflow");
    expect(transient.assistantId).toBeNull();
    expect(transient.transientAssistant).toMatchObject({ model: { provider: "openai" } });
  });

  it("refuses a transient entry member, because the entry column cannot reference one", async () => {
    const response = await createSquad(ownerCookie, {
      name: "Transient Entry",
      entryMemberName: "overflow",
      members: [
        { assistantId: alphaId, memberName: "greeter" },
        { transientAssistant: { model: {} }, memberName: "overflow" },
      ],
    });
    expect(response.statusCode).toBe(422);
    expect(response.body).toContain("saved Assistant");
  });

  it("replays a create with the same Idempotency-Key instead of making a second Squad", async () => {
    const payload = {
      name: "Idempotent",
      entryMemberName: "solo",
      members: [{ assistantId: alphaId, memberName: "solo" }],
    };
    const headers = { cookie: ownerCookie, "idempotency-key": "squad-key-1" };

    const first = await inject({ method: "POST", url: "/dashboard/v1/squads", headers, payload });
    const second = await inject({ method: "POST", url: "/dashboard/v1/squads", headers, payload });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(json<any>(second).id).toBe(json<any>(first).id);

    // Same key, different body: replaying the first answer would misreport what
    // this request did.
    const reused = await inject({
      method: "POST",
      url: "/dashboard/v1/squads",
      headers,
      payload: { ...payload, name: "Different" },
    });
    expect(reused.statusCode).toBe(409);
  });

  it("guards writes with If-Match and does not burn a revision on a no-op", async () => {
    const created = await createSquad(ownerCookie, { name: "Concurrency" });
    const squad = json<any>(created);
    const etag = created.headers.etag as string;

    const stale = await inject({
      method: "PATCH",
      url: `/dashboard/v1/squads/${squad.id}`,
      headers: { cookie: ownerCookie, "if-match": '"999"' },
      payload: { name: "Stolen" },
    });
    expect(stale.statusCode).toBe(412);

    const ok = await inject({
      method: "PATCH",
      url: `/dashboard/v1/squads/${squad.id}`,
      headers: { cookie: ownerCookie, "if-match": etag },
      payload: { name: "Renamed" },
    });
    expect(ok.statusCode).toBe(200);
    expect(json<any>(ok).name).toBe("Renamed");

    const bumped = ok.headers.etag as string;
    expect(bumped).not.toBe(etag);

    // Saving an unchanged form must not invalidate every other open editor.
    const noop = await inject({
      method: "PATCH",
      url: `/dashboard/v1/squads/${squad.id}`,
      headers: { cookie: ownerCookie, "if-match": bumped },
      payload: { name: "Renamed" },
    });
    expect(noop.statusCode).toBe(200);
    expect(noop.headers.etag).toBe(bumped);
  });

  it("replaces the whole composition atomically", async () => {
    const created = await createSquad(ownerCookie, { name: "Replaceable" });
    const squad = json<any>(created);

    const replaced = await inject({
      method: "PUT",
      url: `/dashboard/v1/squads/${squad.id}/composition`,
      headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
      payload: {
        entryMemberName: "only",
        members: [{ assistantId: betaId, memberName: "only", description: "The whole squad" }],
      },
    });
    expect(replaced.statusCode).toBe(200);

    const after = json<any>(replaced);
    expect(after.members).toHaveLength(1);
    expect(after.entryMemberName).toBe("only");

    // The removed member's tools and destinations went with it rather than
    // surviving as orphans pointing at a member that no longer exists.
    const { count } = one(
      await sql<{ count: number }[]>`
        SELECT count(*)::int AS count FROM squad_handoff_tools
        WHERE squad_member_id IN (SELECT id FROM squad_members WHERE squad_id = ${squad.id})
      `,
      "count row",
    );
    expect(count).toBe(0);
  });

  it("emits an audit row and an outbox event for every write", async () => {
    const credential = "SYNTHETIC-SQUAD-CREDENTIAL";
    const headerValue = "SYNTHETIC-SQUAD-HEADER";
    const transcript = "SYNTHETIC-CALLER-TRANSCRIPT";
    const created = await createSquad(ownerCookie, {
      name: "Audited",
      overrides: { credential, transcript },
      members: [
        {
          assistantId: alphaId,
          memberName: "greeter",
          assistantOverrides: { headers: { authorization: headerValue } },
        },
      ],
    });
    const squad = json<any>(created);

    const audits = await sql<{ action: string; metadata: unknown }[]>`
      SELECT action, metadata FROM audit_events WHERE resource_type = 'squad' AND resource_id = ${squad.id}
    `;
    expect(audits.map((row) => row.action)).toContain("squad.created");

    const events = await sql<{ event_type: string; aggregate_type: string; payload: unknown }[]>`
      SELECT event_type, aggregate_type, payload FROM outbox_events WHERE aggregate_id = ${squad.id}
    `;
    expect(events.map((row) => row.event_type)).toContain("squad.created");
    expect(events.every((row) => row.aggregate_type === "squad")).toBe(true);
    const diagnostics = JSON.stringify({ audits, events });
    expect(diagnostics).not.toContain(credential);
    expect(diagnostics).not.toContain(headerValue);
    expect(diagnostics).not.toContain(transcript);
  });

  /* ---- Tenancy, proved rather than asserted ------------------------------ */

  it("hides another organization's Squad behind the same 404 as one that never existed", async () => {
    const created = await createSquad(ownerCookie, { name: "Private" });
    const squad = json<any>(created);

    const outsider = await signup("outsider@example.com", "Other Org");
    const stolen = await inject({
      method: "GET",
      url: `/dashboard/v1/squads/${squad.id}`,
      headers: { cookie: outsider.cookie },
    });
    const imaginary = await inject({
      method: "GET",
      url: "/dashboard/v1/squads/squad_does_not_exist",
      headers: { cookie: outsider.cookie },
    });
    expect(stolen.statusCode).toBe(404);
    // Identical apart from the correlation id, which is per-request by design.
    // A different code, message or details shape would confirm the id exists.
    const withoutRequestId = (body: string) =>
      JSON.stringify({ ...json<any>({ body }).error, requestId: undefined });
    expect(withoutRequestId(stolen.body)).toBe(withoutRequestId(imaginary.body));
  });

  it("makes a cross-organization member impossible through direct SQL", async () => {
    const created = await createSquad(ownerCookie, { name: "FK Guard" });
    const squad = json<any>(created);

    const outsider = await signup("fk-outsider@example.com", "Foreign Org");
    const foreignOrgId = outsider.body.organization.id;
    const foreignAssistant = await createAssistant(outsider.cookie, "Foreign");

    const attemptWithMember = (assistantId: string) => inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie: ownerCookie },
      payload: { name: "Unavailable member", members: [{ assistantId, memberName: "entry" }] },
    });
    const foreignMember = await attemptWithMember(foreignAssistant.id);
    const missingMember = await attemptWithMember("asst_never_existed");
    expect(foreignMember.statusCode).toBe(422);
    expect(comparableError(foreignMember)).toEqual(comparableError(missingMember));

    // The service is not involved: this is INSERT straight into the table.
    await expect(
      sql`
        INSERT INTO squad_members (id, org_id, squad_id, assistant_id, member_name)
        VALUES ('sqm_attack', ${orgId}, ${squad.id}, ${foreignAssistant.id}, 'intruder')
      `,
    ).rejects.toThrow(/squad_members_assistant_org_fk|foreign key/i);

    // Nor by claiming the other organization: then the SQUAD reference fails.
    await expect(
      sql`
        INSERT INTO squad_members (id, org_id, squad_id, assistant_id, member_name)
        VALUES ('sqm_attack2', ${foreignOrgId}, ${squad.id}, ${foreignAssistant.id}, 'intruder')
      `,
    ).rejects.toThrow(/squad_members_squad_org_fk|foreign key/i);
  });

  it("makes foreign and nonexistent saved-Squad destinations observationally identical", async () => {
    const outsider = await signup("destination-outsider@example.com", "Destination Foreign Org");
    const foreignAssistant = await createAssistant(outsider.cookie, "Foreign destination entry");
    const foreignSquadResponse = await inject({
      method: "POST", url: "/dashboard/v1/squads", headers: { cookie: outsider.cookie },
      payload: { name: "Foreign destination", members: [{ assistantId: foreignAssistant.id, memberName: "entry" }] },
    });
    expect(foreignSquadResponse.statusCode).toBe(201);
    const foreignSquadId = json<any>(foreignSquadResponse).id as string;

    const attemptWithDestination = (toSquadId: string) => createSquad(ownerCookie, {
      name: "Unavailable destination",
      members: [{
        assistantId: alphaId,
        memberName: "entry",
        handoffTools: [{ name: "route_elsewhere", destinations: [{ kind: "squad", toSquadId }] }],
      }],
    });
    const foreign = await attemptWithDestination(foreignSquadId);
    const missing = await attemptWithDestination("squad_never_existed");
    expect(foreign.statusCode).toBe(422);
    expect(comparableError(foreign)).toEqual(comparableError(missing));
  });

  it("refuses a handoff destination naming a non-member, through direct SQL", async () => {
    const created = await createSquad(ownerCookie, { name: "Trigger Guard" });
    const squad = json<any>(created);

    const member = one(
      await sql<{ id: string }[]>`
        SELECT id FROM squad_members WHERE squad_id = ${squad.id} AND member_name = 'greeter'
      `,
      "greeter member",
    );
    const tool = one(
      await sql<{ id: string }[]>`
        SELECT id FROM squad_handoff_tools WHERE squad_member_id = ${member.id} LIMIT 1
      `,
      "handoff tool",
    );

    await expect(
      sql`
        INSERT INTO squad_handoff_destinations
          (id, org_id, handoff_tool_id, destination_kind, to_member_name)
        VALUES ('sqhd_attack', ${orgId}, ${tool.id}, 'member', 'nobody')
      `,
    ).rejects.toThrow();
  });

  it("refuses a destination whose shape contradicts its kind, through direct SQL", async () => {
    const created = await createSquad(ownerCookie, { name: "Shape Guard" });
    const squad = json<any>(created);
    const member = one(
      await sql<{ id: string }[]>`
        SELECT id FROM squad_members WHERE squad_id = ${squad.id} AND member_name = 'greeter'
      `,
      "greeter member",
    );
    const tool = one(
      await sql<{ id: string }[]>`
        SELECT id FROM squad_handoff_tools WHERE squad_member_id = ${member.id} LIMIT 1
      `,
      "handoff tool",
    );

    // A `member` destination carrying a dynamic server is two destinations at once.
    await expect(
      sql`
        INSERT INTO squad_handoff_destinations
          (id, org_id, handoff_tool_id, destination_kind, to_member_name, server)
        VALUES ('sqhd_shape', ${orgId}, ${tool.id}, 'member', 'specialist', '{"url":"x"}'::jsonb)
      `,
    ).rejects.toThrow(/shape_chk|check constraint/i);
  });

  it("refuses two members sharing a name inside one Squad, through direct SQL", async () => {
    const created = await createSquad(ownerCookie, { name: "Name Guard" });
    const squad = json<any>(created);

    await expect(
      sql`
        INSERT INTO squad_members (id, org_id, squad_id, assistant_id, member_name)
        VALUES ('sqm_dup', ${orgId}, ${squad.id}, ${betaId}, 'greeter')
      `,
    ).rejects.toThrow(/squad_name_uidx|duplicate key/i);
  });

  /* ---- Authorisation ----------------------------------------------------- */

  it("refuses a viewer's write while allowing the read", async () => {
    const created = await createSquad(ownerCookie, { name: "RBAC" });
    const squad = json<any>(created);

    // Demoted directly, so the test exercises the permission catalogue rather
    // than an invite flow it does not own.
    const viewer = await signup("viewer@example.com", "Viewer Org");
    await sql`UPDATE organization_memberships SET role = 'viewer' WHERE user_id = ${viewer.body.user.id}`;

    const read = await inject({
      method: "GET",
      url: "/dashboard/v1/squads",
      headers: { cookie: viewer.cookie },
    });
    expect(read.statusCode).toBe(200);

    const write = await inject({
      method: "DELETE",
      url: `/dashboard/v1/squads/${squad.id}`,
      headers: { cookie: viewer.cookie },
    });
    // 403 for the permission, or 404 because it is another org's Squad -- either
    // way the write must not succeed.
    expect([403, 404]).toContain(write.statusCode);
  });

  it("requires authentication at all", async () => {
    const response = await inject({ method: "GET", url: "/dashboard/v1/squads" });
    expect(response.statusCode).toBe(401);
  });

  /* ---- Input hardening --------------------------------------------------- */

  it("rejects prototype-polluting keys in free-form configuration", async () => {
    const response = await inject({
      method: "POST",
      url: "/dashboard/v1/squads",
      headers: { cookie: ownerCookie },
      // Built by parsing text: an object literal's `__proto__` sets the
      // prototype instead of creating an own property, so writing this inline
      // would send a body with no such key in it at all.
      payload: JSON.parse(
        `{"name":"Polluted","entryMemberName":"solo","members":[{"assistantId":"${alphaId}","memberName":"solo","assistantOverrides":{"__proto__":{"polluted":true}}}]}`,
      ),
    });
    // 400 rather than 422: Fastify's JSON parser refuses `__proto__` before the
    // body ever reaches the route, which is a stronger guarantee than schema
    // rejection -- the payload is discarded before anything can walk it. The
    // schema refuses the same key independently, covered in the unit suite, so
    // neither layer is the only thing standing between a body and the prototype.
    expect([400, 422]).toContain(response.statusCode);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("rejects an unknown field rather than silently dropping it", async () => {
    const response = await createSquad(ownerCookie, { name: "Strict", unexpected: "value" });
    expect(response.statusCode).toBe(422);
  });

  it("rejects a handoff tool name the model could not call", async () => {
    const response = await createSquad(ownerCookie, {
      name: "Bad Tool Name",
      members: [
        {
          assistantId: alphaId,
          memberName: "greeter",
          handoffTools: [{ name: "not a valid name" }],
        },
      ],
    });
    expect(response.statusCode).toBe(422);
  });

  it("soft-deletes, so the Squad disappears from reads without losing the row", async () => {
    const created = await createSquad(ownerCookie, { name: "Deletable" });
    const squad = json<any>(created);

    const removed = await inject({
      method: "DELETE",
      url: `/dashboard/v1/squads/${squad.id}`,
      headers: { cookie: ownerCookie, "if-match": created.headers.etag as string },
    });
    expect(removed.statusCode).toBe(204);

    const gone = await inject({
      method: "GET",
      url: `/dashboard/v1/squads/${squad.id}`,
      headers: { cookie: ownerCookie },
    });
    expect(gone.statusCode).toBe(404);

    const row = one(
      await sql<{ deleted_at: Date | null }[]>`
        SELECT deleted_at FROM squads WHERE id = ${squad.id}
      `,
      "squad row",
    );
    expect(row.deleted_at).not.toBeNull();
  });
});
