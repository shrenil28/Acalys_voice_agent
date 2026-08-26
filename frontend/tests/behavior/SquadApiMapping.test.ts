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
      condition: "",
      message: "",
    });
    expect(destinations[2]).toEqual({
      kind: "squad",
      toSquadId: "sqd_billing",
      entryMemberName: "intake",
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

  it("fills absent override sections so the editor renders controlled inputs", () => {
    const squad = toEditorSquad(wireSquad({ overrides: {} }), names);
    expect(squad.overrides.voice).toBeDefined();
    expect(squad.overrides.transcriber).toBeDefined();
    expect(squad.overrides.model.provider).toBeTruthy();
  });
});
