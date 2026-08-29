import { describe, expect, it } from "vitest";
import {
  compositionBody,
  entryNameOf,
  toEditorSquad,
  type WireSquad,
} from "@/lib/api/squads";

/**
 * The editor sends the WHOLE graph on every save, so anything the mapping forgets to carry is
 * not merely missing from the UI -- it is erased from the server by the next unrelated edit.
 * These tests are about that: what survives a load-then-save round trip.
 */

const names = (id: string) => ({ asst_a: "Alpha", asst_b: "Beta" })[id];

function wireSquad(overrides: Partial<WireSquad> = {}): WireSquad {
  return {
    id: "sqd_1",
    name: "Front Desk",
    entryMemberName: "greeter",
    overrides: { model: { provider: "anthropic", model: "claude", temperature: 0.4, maxTokens: "" } },
    variables: [{ name: "clinic", value: "Wellness" }],
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-02T00:00:00.000Z",
    members: [
      {
        id: "sqm_1",
        assistantId: "asst_a",
        transientAssistant: null,
        memberName: "greeter",
        assistantOverrides: { model: { temperature: 0.9 } },
        description: "Greets",
        canvasX: 120,
        canvasY: 40,
        handoffTools: [
          {
            id: "sqht_1",
            name: "handoff_to_specialist",
            parameters: { type: "object", properties: { intent: { type: "string" } }, required: ["intent"] },
            defaultResultMessage: "Transferring.",
            messages: [
              {
                type: "request-start",
                variants: [
                  { contentMode: "custom", content: "One moment.", blocking: true },
                  { contentMode: "none", content: "", blocking: false },
                ],
              },
            ],
            rejectionPlan: { mode: "strict" },
            contextEngineeringPlan: { history: "full" },
            variableExtractionPlan: { fields: ["name"] },
            destinations: [
              {
                id: "sqhd_1",
                kind: "member",
                toMemberName: "specialist",
                toSquadId: null,
                entryMemberName: null,
                server: null,
                assistantOverrides: { variableValues: { tier: "premium", verifiedCaller: "{{ customer.number }}" } },
                contextEngineeringPlan: null,
                variableExtractionPlan: null,
                condition: "caller needs billing",
                message: "Connecting you.",
              },
            ],
          },
        ],
      },
      {
        id: "sqm_2",
        assistantId: "asst_b",
        transientAssistant: null,
        memberName: "specialist",
        assistantOverrides: {},
        description: "",
        canvasX: 640,
        canvasY: 40,
        handoffTools: [],
      },
    ],
    ...overrides,
  };
}

describe("squad API mapping", () => {
  it("carries every stored field back out unchanged", () => {
    const body = compositionBody(toEditorSquad(wireSquad(), names));

    expect(body.entryMemberName).toBe("greeter");
    const greeter = body.members[0]!;
    expect(greeter).toMatchObject({
      assistantId: "asst_a",
      memberName: "greeter",
      description: "Greets",
      canvasX: 120,
      canvasY: 40,
      assistantOverrides: { model: { temperature: 0.9 } },
    });

    const tool = greeter.handoffTools[0]!;
    expect(tool.defaultResultMessage).toBe("Transferring.");
    expect(tool.parameters).toEqual({ type: "object", properties: { intent: { type: "string" } }, required: ["intent"] });
    // The three plans have no UI yet. If the editor did not hold them, saving a moved node
    // would silently wipe configuration the user never opened.
    expect(tool.rejectionPlan).toEqual({ mode: "strict" });
    expect(tool.contextEngineeringPlan).toEqual({ history: "full" });
    expect(tool.variableExtractionPlan).toEqual({ fields: ["name"] });

    expect(tool.messages[0]!.variants).toEqual([
      { contentMode: "custom", content: "One moment.", blocking: true },
      { contentMode: "none", content: "", blocking: false },
    ]);
    expect(tool.destinations[0]).toEqual({
      kind: "member",
      toMemberName: "specialist",
      condition: "caller needs billing",
      message: "Connecting you.",
      assistantOverrides: { variableValues: { tier: "premium", verifiedCaller: "{{ customer.number }}" } },
    });
  });

  it("preserves dynamic and cross-Squad destinations the canvas cannot draw", () => {
    const wire = wireSquad();
    wire.members[0]!.handoffTools[0]!.destinations.push(
      {
        id: "sqhd_2",
        kind: "dynamic",
        toMemberName: null,
        toSquadId: null,
        entryMemberName: null,
        server: { url: "https://router.example.com" },
        parameters: { type: "object", properties: { route: { type: "string" } } },
        assistantOverrides: {},
        contextEngineeringPlan: null,
        variableExtractionPlan: null,
        condition: "",
        message: "",
      },
      {
        id: "sqhd_3",
        kind: "squad",
        toMemberName: null,
        toSquadId: "sqd_billing",
        entryMemberName: "intake",
        server: null,
        assistantOverrides: {},
        squadOverrides: { variableValues: { region: "west" } },
        contextEngineeringPlan: null,
        variableExtractionPlan: null,
        condition: "billing",
        message: "",
      },
    );

    const destinations = compositionBody(toEditorSquad(wire, names)).members[0]!.handoffTools[0]!
      .destinations;

    // Neither kind has a node to draw an edge to, which is exactly why they are easy to drop.
    expect(destinations).toHaveLength(3);
    expect(destinations[1]).toEqual({
      kind: "dynamic",
      server: { url: "https://router.example.com" },
      parameters: { type: "object", properties: { route: { type: "string" } } },
      assistantOverrides: {},
      // A destination that stated no plan sends no plan. Sending `null` would be a value the
      // control plane reads as a plan, not as its absence.
      condition: "",
      message: "",
    });
    expect(destinations[2]).toEqual({
      kind: "squad",
      toSquadId: "sqd_billing",
      entryMemberName: "intake",
      assistantOverrides: {},
      squadOverrides: { variableValues: { region: "west" } },
      condition: "billing",
      message: "",
    });
  });

  it("sends a transient member inline instead of inventing an Assistant id", () => {
    const wire = wireSquad();
    wire.members[1] = {
      ...wire.members[1]!,
      assistantId: null,
      transientAssistant: { name: "Inline Specialist", model: { provider: "openai" } },
    };

    const member = compositionBody(toEditorSquad(wire, names)).members[1]!;
    expect(member).not.toHaveProperty("assistantId");
    expect(member.transientAssistant).toEqual({
      name: "Inline Specialist",
      model: { provider: "openai" },
    });
  });

  it("never sends client-minted ids for server-owned rows", () => {
    const body = compositionBody(toEditorSquad(wireSquad(), names));
    const member = body.members[0]! as Record<string, unknown>;
    expect(member.id).toBeUndefined();
    expect((body.members[0]!.handoffTools[0]! as Record<string, unknown>).id).toBeUndefined();
    expect(
      (body.members[0]!.handoffTools[0]!.destinations[0]! as Record<string, unknown>).id,
    ).toBeUndefined();
  });

  it("repairs an entry member that no longer exists rather than failing the save", () => {
    const squad = toEditorSquad(wireSquad({ entryMemberName: "greeter" }), names);
    // Deleting the entry member is ordinary editing; the server rejects a composition whose
    // entry names nobody, and the user cannot see the field to fix it.
    const withoutEntry = { ...squad, members: squad.members.filter((m) => m.memberName !== "greeter") };

    expect(entryNameOf(withoutEntry)).toBe("specialist");
    expect(compositionBody(withoutEntry).entryMemberName).toBe("specialist");
  });

  it("drops a message section the user emptied instead of sending one the server refuses", () => {
    const squad = toEditorSquad(wireSquad(), names);
    squad.members[0]!.handoffTools[0]!.messages[0]!.variants = [];

    expect(compositionBody(squad).members[0]!.handoffTools[0]!.messages).toEqual([]);
  });

  it("resolves member names to Assistant names, falling back when the Assistant is gone", () => {
    const squad = toEditorSquad(wireSquad(), (id) => (id === "asst_a" ? "Alpha" : undefined));
    expect(squad.members[0]!.assistantName).toBe("Alpha");
    // A member whose Assistant was deleted still has to render a row.
    expect(squad.members[1]!.assistantName).toBe("specialist");
  });

  it("keeps an inherited destination plan distinct from an empty one", () => {
    const wire = wireSquad();
    const destinations = wire.members[0]!.handoffTools[0]!.destinations;
    destinations.push(
      {
        ...destinations[0]!,
        id: "sqhd_inherit",
        toMemberName: "specialist",
        contextEngineeringPlan: null,
        variableExtractionPlan: null,
      },
      {
        ...destinations[0]!,
        id: "sqhd_explicit",
        toMemberName: "specialist",
        // Stated, and stated as empty: carry the defaults, extract nothing.
        contextEngineeringPlan: { historyMode: "none", includePreviousSystemPrompt: false, variableMode: "all" },
        variableExtractionPlan: { fields: [] },
      },
    );

    const editor = toEditorSquad(wire, names).members[0]!.handoffTools[0]!.destinations;
    expect(editor[1]!.contextPlan).toBeNull();
    expect(editor[1]!.extraction).toBeNull();
    expect(editor[2]!.contextPlan?.historyMode).toBe("none");
    expect(editor[2]!.extraction).toEqual([]);

    const sent = compositionBody(toEditorSquad(wire, names)).members[0]!.handoffTools[0]!.destinations;
    // Absent stays absent: the control plane reads a missing plan as "inherit the tool's", and
    // sending an empty one instead would silently narrow the handoff to carrying nothing.
    expect(sent[1]).not.toHaveProperty("contextEngineeringPlan");
    expect(sent[1]).not.toHaveProperty("variableExtractionPlan");
    expect(sent[2]).toMatchObject({ variableExtractionPlan: { fields: [] } });
  });

  it("round-trips a nested extraction plan without turning an object into an array", () => {
    const wire = wireSquad();
    wire.members[0]!.handoffTools[0]!.destinations[0]!.variableExtractionPlan = {
      fields: [
        {
          name: "address",
          type: "object",
          description: "Where to deliver",
          required: true,
          fields: [{ name: "postcode", type: "string", description: "", required: true }],
        },
        {
          name: "order_numbers",
          type: "array",
          description: "",
          required: false,
          items: [{ name: "", type: "integer", description: "", required: false }],
        },
      ],
    };

    const editor = toEditorSquad(wire, names).members[0]!.handoffTools[0]!.destinations[0]!;
    // Both nest through one `children` list, because the type already says which one it is.
    expect(editor.extraction?.[0]!.children[0]!.name).toBe("postcode");
    expect(editor.extraction?.[1]!.children[0]!.type).toBe("integer");

    const sent = compositionBody(toEditorSquad(wire, names))
      .members[0]!.handoffTools[0]!.destinations[0]! as {
        variableExtractionPlan: { fields: Record<string, unknown>[] };
      };
    const [address, orders] = sent.variableExtractionPlan.fields;
    // The split back out is what stops an object's properties arriving as array elements --
    // a shape the control plane refuses outright.
    expect(address).toMatchObject({ type: "object", fields: [{ name: "postcode" }] });
    expect(address).not.toHaveProperty("items");
    expect(orders).toMatchObject({ type: "array", items: [{ type: "integer" }] });
    expect(orders).not.toHaveProperty("fields");
  });

  it("fills absent override sections so the editor renders controlled inputs", () => {
    const squad = toEditorSquad(wireSquad({ overrides: {} }), names);
    expect(squad.overrides.voice).toBeDefined();
    expect(squad.overrides.transcriber).toBeDefined();
    expect(squad.overrides.model.provider).toBeTruthy();
  });
});

/**
 * Destination kinds that survive a load-then-save.
 *
 * The editor sends the whole graph, so a kind the mapping does not model is not merely
 * unrenderable -- it is rewritten into a different destination entirely by the next save of an
 * unrelated change. `transient-squad` fell through to `member`, producing a member destination
 * with no name, which the control plane then REJECTS: one inline-Squad destination made the
 * whole Squad unsavable from the dashboard.
 */
describe("destination kinds survive a round trip", () => {
  const names = (id: string) => ({ asst_a: "Alpha" })[id];

  function squadWith(destination: Record<string, unknown>): WireSquad {
    return {
      id: "sqd_1", name: "S", entryMemberName: "greeter",
      overrides: {}, variables: [], createdAt: "", updatedAt: "",
      members: [{
        id: "sqm_1", assistantId: "asst_a", transientAssistant: null, memberName: "greeter",
        assistantOverrides: {}, description: "", canvasX: 0, canvasY: 0,
        handoffTools: [{
          id: "sqht_1", name: "h", parameters: {}, defaultResultMessage: "", messages: [],
          rejectionPlan: {}, contextEngineeringPlan: {}, variableExtractionPlan: { fields: [] },
          variableAliases: [], destinations: [destination],
        }],
      }],
    } as unknown as WireSquad;
  }

  const roundTrip = (destination: Record<string, unknown>) =>
    (compositionBody(toEditorSquad(squadWith(destination), names)) as {
      members: { handoffTools: { destinations: Record<string, unknown>[] }[] }[];
    }).members[0]!.handoffTools[0]!.destinations[0]!;

  const base = {
    toMemberName: null, toSquadId: null, entryMemberName: null, server: null,
    assistantOverrides: {}, squadOverrides: {},
    contextEngineeringPlan: null, variableExtractionPlan: null, condition: "", message: "",
  };

  it("keeps an inline transient Squad rather than collapsing it to a member", () => {
    const out = roundTrip({
      ...base, id: "d1", kind: "transient-squad",
      transientSquad: { members: [{ memberName: "intake" }] },
      entryMemberName: "intake", squadOverrides: { region: "eu" },
    });

    expect(out).toMatchObject({
      kind: "transient-squad",
      squad: { members: [{ memberName: "intake" }] },
      entryMemberName: "intake",
      squadOverrides: { region: "eu" },
    });
  });

  it("keeps a Squad destination and its overrides", () => {
    const out = roundTrip({
      ...base, id: "d2", kind: "squad", toSquadId: "sqd_9",
      entryMemberName: "triage", squadOverrides: { tier: "gold" },
    });

    expect(out).toMatchObject({
      kind: "squad", toSquadId: "sqd_9", entryMemberName: "triage", squadOverrides: { tier: "gold" },
    });
  });

  /**
   * `entryMemberName` is optional on the wire but non-empty when present, so sending "" is a
   * validation error rather than "unset" -- and every Squad destination that simply lands on
   * the target's own entry member has no name to send.
   */
  it.each(["squad", "transient-squad"] as const)(
    "omits an absent entryMemberName on a %s destination instead of sending an empty string",
    (kind) => {
      const out = roundTrip({
        ...base, id: "d3", kind, toSquadId: "sqd_9", transientSquad: {}, entryMemberName: null,
      });

      expect(out).not.toHaveProperty("entryMemberName");
    },
  );
});
