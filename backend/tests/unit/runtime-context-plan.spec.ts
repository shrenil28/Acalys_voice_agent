import { describe, expect, it } from "vitest";
import type { RuntimeContextMessage, RuntimeConversationMessage } from "../../src/modules/runtime/runtime-adapters.js";
import {
  projectContext,
  projectVariables,
  type ContextPlan,
} from "../../src/modules/runtime/runtime-context-plan.js";

/**
 * What the next member of a Squad sees.
 *
 * Both failure directions are real: carry too little and the caller repeats themselves; carry
 * too much and every member pays for a transcript it cannot use -- or sees something it was
 * specifically not meant to.
 */

const spoken: RuntimeConversationMessage[] = [
  { role: "user", content: "hello" },
  { role: "assistant", content: "hi, how can I help" },
  // The handover point is here: everything below belongs to the CURRENT member.
  { role: "user", content: "my card is 4111 1111 1111 1111" },
  { role: "assistant", content: "", toolCalls: [{ callId: "c1", name: "charge", arguments: "{}" }] },
  { role: "tool", content: "{\"ok\":true}", toolCallId: "c1" },
  { role: "assistant", content: "that went through" },
];

// The projection works on identity envelopes; what each mode selects is unchanged by that.
const history: RuntimeContextMessage[] = spoken.map((message, index) => ({
  logicalMessageId: `m${index + 1}`,
  message,
}));

const HANDOVER_INDEX = 2;

const plan = (overrides: Partial<ContextPlan> = {}): ContextPlan => ({
  historyMode: "full",
  includePreviousSystemPrompt: false,
  variableMode: "all",
  ...overrides,
});

const project = (overrides: Partial<ContextPlan> = {}, variables: Record<string, unknown> = {}) =>
  projectContext(plan(overrides), history, variables, HANDOVER_INDEX, "you are the billing agent");

describe("history modes", () => {
  it("full carries everything", () => {
    expect(project().messages).toHaveLength(history.length);
  });

  it("none carries nothing", () => {
    expect(project({ historyMode: "none" }).messages).toEqual([]);
  });

  it("last-n carries only the most recent messages", () => {
    const projected = project({ historyMode: "last-n", lastMessageCount: 2 }).messages;
    expect(projected).toHaveLength(2);
    expect(projected.at(-1)!.message.content).toBe("that went through");
  });

  it("last-n without a count carries one message rather than everything", () => {
    // A validation escape must not become a licence to forward the whole transcript.
    expect(project({ historyMode: "last-n" }).messages).toHaveLength(1);
  });

  it("user-assistant keeps the spoken conversation and drops tool traffic", () => {
    const projected = project({ historyMode: "user-assistant" }).messages;
    expect(projected.map((entry) => entry.message.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(projected.some((entry) => entry.message.toolCalls?.length)).toBe(false);
    expect(JSON.stringify(projected)).not.toContain("ok");
  });

  /**
   * The mode that exists for sensitive work: the outgoing member handled a card number, and
   * the next member must not see it or the tool traffic around it.
   */
  it("previous-assistant drops everything the current member did", () => {
    const projected = project({ historyMode: "previous-assistant" }).messages;
    expect(projected).toHaveLength(2);
    expect(JSON.stringify(projected)).not.toContain("4111");
    expect(JSON.stringify(projected)).not.toContain("charge");
  });

  it("summary replays nothing and asks the runtime for a summary instead", () => {
    const projected = project({ historyMode: "summary" });
    expect(projected.messages).toEqual([]);
    expect(projected.summaryRequired).toBe(true);
  });

  it("does not flag a summary for any other mode", () => {
    expect(project().summaryRequired).toBe(false);
  });

  it("copies messages rather than sharing them", () => {
    // The next member must not be able to mutate the call's own history.
    const projected = project().messages;
    projected[0]!.message.content = "tampered";
    expect(history[0]!.message.content).toBe("hello");
  });
});

describe("the previous system prompt", () => {
  it("is withheld by default", () => {
    expect(project().previousSystemPrompt).toBeUndefined();
  });

  it("is carried separately when asked for, not as a conversation turn", () => {
    const projected = project({ includePreviousSystemPrompt: true });
    expect(projected.previousSystemPrompt).toBe("you are the billing agent");
    expect(projected.messages.some((entry) => entry.message.content.includes("billing agent"))).toBe(false);
  });
});

describe("variable modes", () => {
  const variables = { tier: "gold", ssn: "123-45-6789", locale: "en-GB" };

  it("all carries everything", () => {
    expect(projectVariables(plan(), variables)).toEqual(variables);
  });

  it("none carries nothing", () => {
    expect(projectVariables(plan({ variableMode: "none" }), variables)).toEqual({});
  });

  /**
   * An allowlist, not a denylist: a variable added later must not start travelling to members
   * that were never meant to see it.
   */
  it("selected carries only what was named", () => {
    const projected = projectVariables(
      plan({ variableMode: "selected", selectedVariables: ["tier", "locale"] }),
      variables,
    );
    expect(projected).toEqual({ tier: "gold", locale: "en-GB" });
    expect(projected.ssn).toBeUndefined();
  });

  it("ignores a selected name the call never set", () => {
    const projected = projectVariables(
      plan({ variableMode: "selected", selectedVariables: ["tier", "never_set"] }),
      variables,
    );
    expect(Object.keys(projected)).toEqual(["tier"]);
  });

  it("does not carry a prototype key through selection", () => {
    const projected = projectVariables(
      plan({ variableMode: "selected", selectedVariables: ["__proto__", "constructor"] }),
      variables,
    );
    expect(Object.keys(projected)).toEqual([]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
