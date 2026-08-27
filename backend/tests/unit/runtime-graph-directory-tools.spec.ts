import { describe, expect, it } from "vitest";
import type { AssistantVersionSnapshot } from "../../src/modules/assistants/assistant-version.schemas.js";
import { RuntimeGraphDirectory } from "../../src/modules/runtime/runtime-graph-directory.js";
import type { RuntimeSquadGraph } from "../../src/modules/runtime/runtime-squad-resolution.service.js";

const tool = (functionName: string): AssistantVersionSnapshot["tools"][number] => ({
  type: "endCall", name: functionName, description: functionName, enabled: true, functionName,
});

describe("Squad runtime tool overrides", () => {
  it("layers member append before Squad-wide append and keeps member append local", () => {
    const memberTool = tool("member_only");
    const squadTool = tool("squad_wide");
    const graph = {
      squadId: "squad", entryMemberName: "a", policy: {},
      overrides: { "tools:append": [squadTool] },
      members: [
        { memberName: "a", assistantOverrides: { "tools:append": [memberTool] }, handoffTools: [] },
        { memberName: "b", assistantOverrides: {}, handoffTools: [] },
      ],
    } as unknown as RuntimeSquadGraph;
    const directory = new RuntimeGraphDirectory(graph);

    expect(directory.toolOverridesFor("a").map((entry) => entry.functionName))
      .toEqual(["member_only", "squad_wide"]);
    expect(directory.toolOverridesFor("b").map((entry) => entry.functionName))
      .toEqual(["squad_wide"]);
  });

  it("ignores unrelated overrides and malformed append entries", () => {
    const graph = {
      squadId: "squad", entryMemberName: "a", policy: {}, overrides: { model: "ignored" },
      members: [{
        memberName: "a", handoffTools: [],
        assistantOverrides: { voice: { speed: 2 }, "tools:append": [{ type: "endCall" }] },
      }],
    } as unknown as RuntimeSquadGraph;

    expect(new RuntimeGraphDirectory(graph).toolOverridesFor("a")).toEqual([]);
  });
});
