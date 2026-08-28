import { describe, expect, it } from "vitest";
import type { RuntimeContextMessage } from "../../src/modules/runtime/runtime-adapters.js";
import { projectContext } from "../../src/modules/runtime/runtime-context-plan.js";

/**
 * Identity has to survive the projection, or the durable snapshot cannot name what the model saw.
 *
 * The projection is where history is cut down, so it is also the only place identity can be
 * quietly lost -- a mode that rebuilt messages instead of carrying them would leave the snapshot
 * guessing, and a guess here mis-attributes conversation to the wrong member forever.
 */

function envelope(id: string, role: "user" | "assistant", content: string): RuntimeContextMessage {
  return { logicalMessageId: id, message: { role, content } };
}

const PLAN = { includePreviousSystemPrompt: false, variableMode: "all" as const };

describe("projectContext over identity envelopes", () => {
  const history: RuntimeContextMessage[] = [
    envelope("m1", "user", "one"),
    envelope("m2", "assistant", "two"),
    envelope("m3", "user", "three"),
  ];

  it("preserves logical identity through a last-n projection", () => {
    const result = projectContext({ ...PLAN, historyMode: "last-n", lastMessageCount: 2 }, history, {}, 0);
    expect(result.messages.map((entry) => entry.logicalMessageId)).toEqual(["m2", "m3"]);
  });

  it("preserves logical identity through a full projection", () => {
    const result = projectContext({ ...PLAN, historyMode: "full" }, history, {}, 0);
    expect(result.messages.map((entry) => entry.logicalMessageId)).toEqual(["m1", "m2", "m3"]);
  });

  it("carries nothing for none", () => {
    const result = projectContext({ ...PLAN, historyMode: "none" }, history, {}, 0);
    expect(result.messages).toEqual([]);
  });

  it("drops the outgoing member's own turns for previous-assistant", () => {
    const result = projectContext({ ...PLAN, historyMode: "previous-assistant" }, history, {}, 1);
    expect(result.messages.map((entry) => entry.logicalMessageId)).toEqual(["m1"]);
  });

  it("preserves logical identity through the user-assistant filter", () => {
    // The filter drops rows out of the middle, which is exactly where a positional id scheme
    // would start naming the wrong message.
    const withToolTraffic: RuntimeContextMessage[] = [
      envelope("m1", "user", "one"),
      {
        logicalMessageId: "m2",
        message: { role: "assistant", content: "", toolCalls: [{ callId: "c1", name: "charge", arguments: "{}" }] },
      },
      { logicalMessageId: "m3", message: { role: "tool", content: "{}", toolCallId: "c1" } },
      envelope("m4", "assistant", "done"),
    ];
    const result = projectContext({ ...PLAN, historyMode: "user-assistant" }, withToolTraffic, {}, 0);
    expect(result.messages.map((entry) => entry.logicalMessageId)).toEqual(["m1", "m4"]);
  });

  it("carries nothing for summary and still asks for one", () => {
    const result = projectContext({ ...PLAN, historyMode: "summary" }, history, {}, 0);
    expect(result.messages).toEqual([]);
    expect(result.summaryRequired).toBe(true);
  });

  it("copies the inner message rather than sharing it", () => {
    // The arriving member must not be able to mutate the call's own history through the envelope.
    const result = projectContext({ ...PLAN, historyMode: "full" }, history, {}, 0);
    result.messages[0]!.message.content = "tampered";
    expect(history[0]!.message.content).toBe("one");
  });

  it("keeps the internal identity out of the provider-facing message", () => {
    // `RuntimeConversationMessage` is what reaches an LLM. An Acalys row id must never ride
    // along inside it, so the envelope is the only place the identity is allowed to live.
    const result = projectContext({ ...PLAN, historyMode: "full" }, history, {}, 0);
    for (const entry of result.messages) {
      expect(Object.keys(entry.message).sort()).toEqual(["content", "role"]);
      expect(JSON.stringify(entry.message)).not.toContain("logicalMessageId");
    }
  });
});
