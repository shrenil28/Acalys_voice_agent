import { describe, expect, it, vi } from "vitest";
import type {
  SquadHandoffDestinationEntity,
  SquadHandoffToolEntity,
} from "../../src/modules/squads/squad.types.js";
import type { RuntimeContextMessage } from "../../src/modules/runtime/runtime-adapters.js";
import { applyVariableAliases, planHandoff } from "../../src/modules/runtime/runtime-handoff.js";

/**
 * What a handoff should DO, decided from stored configuration and the state of the call.
 *
 * The cases that matter are the ones where getting it wrong is invisible: a caller passed on
 * when the author said not to, a loop that keeps going, or a member receiving history it was
 * specifically not meant to see.
 */

const destination = (over: Partial<SquadHandoffDestinationEntity> = {}): SquadHandoffDestinationEntity => ({
  id: "sqhd_1",
  kind: "member",
  toMemberName: "specialist",
  toAssistantId: "asst_2",
  toSquadId: null,
  entryMemberName: null,
  server: null,
  transientSquad: null,
  parameters: {},
  assistantOverrides: {},
  squadOverrides: {},
  contextEngineeringPlan: null,
  variableExtractionPlan: null,
  condition: "",
  message: "One moment.",
  ...over,
});

const tool = (over: Partial<SquadHandoffToolEntity> = {}): SquadHandoffToolEntity => ({
  id: "sqht_1",
  name: "handoff_to_specialist",
  defaultResultMessage: "",
  messages: [],
  rejectionPlan: { mode: "never", conditions: [], operator: "and", message: "" },
  contextEngineeringPlan: { historyMode: "full", includePreviousSystemPrompt: false, variableMode: "all" },
  variableExtractionPlan: { fields: [] },
  variableAliases: [],
  destinations: [destination()],
  ...over,
});

// Envelopes, because that is what the session holds; the decisions below read only the content.
const messages: RuntimeContextMessage[] = [
  { logicalMessageId: "m1", message: { role: "user", content: "hello" } },
  { logicalMessageId: "m2", message: { role: "assistant", content: "hi" } },
  { logicalMessageId: "m3", message: { role: "user", content: "my card is 4111" } },
  { logicalMessageId: "m4", message: { role: "assistant", content: "done" } },
];

const plan = (over: Partial<Parameters<typeof planHandoff>[0]> = {}) =>
  planHandoff({
    tool: tool(),
    destination: destination(),
    policy: {},
    state: { handoffsSoFar: 0, squadDepth: 0, handoverIndex: 2 },
    messages,
    variables: { tier: "gold" },
    ...over,
  });

describe("rejection", () => {
  it("keeps the caller put when the plan's conditions hold", () => {
    const outcome = plan({
      tool: tool({
        rejectionPlan: {
          mode: "on-condition",
          operator: "and",
          conditions: [{ kind: "regex", pattern: "card", role: "user", position: "any", negate: false }],
          message: "I can help with that myself, {{tier}} member.",
        },
      }),
    });
    expect(outcome.decision).toBe("rejected");
    // The refusal line is rendered, so it can name what the call already knows.
    expect((outcome as { spoken: string }).spoken).toBe("I can help with that myself, gold member.");
  });

  it("transfers when the conditions do not hold", () => {
    const outcome = plan({
      tool: tool({
        rejectionPlan: {
          mode: "on-condition",
          operator: "and",
          conditions: [{ kind: "regex", pattern: "refund", role: "user", position: "any", negate: false }],
          message: "no",
        },
      }),
    });
    expect(outcome.decision).toBe("transfer");
  });

  /**
   * Rejection is checked BEFORE the limit. A handoff the author said should not happen is not
   * the same as one the caller ran out of, and the two say different things out loud.
   */
  it("is decided before the handoff limit", () => {
    const outcome = plan({
      state: { handoffsSoFar: 99, squadDepth: 0, handoverIndex: 2 },
      tool: tool({
        rejectionPlan: {
          mode: "on-condition",
          operator: "and",
          conditions: [{ kind: "regex", pattern: "card", role: "user", position: "any", negate: false }],
          message: "staying with you",
        },
      }),
    });
    expect(outcome.decision).toBe("rejected");
  });
});

describe("limits", () => {
  it("stops a chain at the operator's ceiling", () => {
    const outcome = plan({
      policy: { maxHandoffsPerCall: 3 },
      state: { handoffsSoFar: 3, squadDepth: 0, handoverIndex: 2 },
    });
    expect(outcome).toMatchObject({ decision: "limit-reached", action: "refuse" });
  });

  it("honours an operator who would rather end the call", () => {
    const outcome = plan({
      policy: { maxHandoffsPerCall: 1, onLimitReached: "end-call" },
      state: { handoffsSoFar: 1, squadDepth: 0, handoverIndex: 2 },
    });
    expect(outcome).toMatchObject({ decision: "limit-reached", action: "end-call" });
  });

  it("bounds Squad-to-Squad nesting separately from the handoff count", () => {
    const squadDestination = destination({
      kind: "squad", toMemberName: null, toAssistantId: null, toSquadId: "sqd_2",
    });
    expect(plan({
      destination: squadDestination,
      policy: { maxSquadNestingDepth: 2 },
      state: { handoffsSoFar: 0, squadDepth: 2, handoverIndex: 2 },
    })).toMatchObject({ decision: "limit-reached" });

    expect(plan({
      destination: squadDestination,
      policy: { maxSquadNestingDepth: 2 },
      state: { handoffsSoFar: 0, squadDepth: 1, handoverIndex: 2 },
    }).decision).toBe("transfer");
  });

  /**
   * A stored policy that no longer parses must not read as "no limits". The defaults keep the
   * bound in place, which is the entire reason the policy exists.
   */
  it("falls back to the defaults rather than to no limit", () => {
    const outcome = plan({
      policy: { maxHandoffsPerCall: "not a number" },
      state: { handoffsSoFar: 25, squadDepth: 0, handoverIndex: 2 },
    });
    expect(outcome.decision).toBe("limit-reached");
  });
});

describe("targets", () => {
  it("carries destination overrides through to the target", () => {
    const outcome = plan({
      destination: destination({ assistantOverrides: { voice: { speed: 1.2 } } }),
    });
    expect(outcome).toMatchObject({
      decision: "transfer",
      target: { kind: "member", memberName: "specialist", assistantOverrides: { voice: { speed: 1.2 } } },
    });
  });

  it("lets a Squad destination omit its entry member", () => {
    const outcome = plan({
      destination: destination({
        kind: "squad", toMemberName: null, toAssistantId: null, toSquadId: "sqd_2", entryMemberName: null,
      }),
    });
    expect(outcome).toMatchObject({ decision: "transfer", target: { kind: "squad", entryMemberName: null } });
  });

  it("refuses a transient Squad when the operator has disallowed them", () => {
    const transient = destination({
      kind: "transient-squad", toMemberName: null, toAssistantId: null, transientSquad: { members: [] },
    });
    expect(plan({ destination: transient, policy: { allowTransientSquads: false } }))
      .toMatchObject({ decision: "unsupported", reason: "transient_squads_disabled" });
    // Allowed by default, because the capability exists and the operator decides.
    expect(plan({ destination: transient }).decision).toBe("transfer");
  });

  it("carries routing parameters to a dynamic destination", () => {
    const outcome = plan({
      destination: destination({
        kind: "dynamic", toMemberName: null, toAssistantId: null,
        server: { url: "https://routing.example.com" },
        parameters: { customerIntent: { type: "string" } },
      }),
    });
    expect(outcome).toMatchObject({
      decision: "transfer",
      target: { kind: "dynamic", parameters: { customerIntent: { type: "string" } } },
    });
  });
});

describe("context and messages", () => {
  it("carries the history the plan asks for and nothing more", () => {
    const outcome = plan({
      tool: tool({
        contextEngineeringPlan: { historyMode: "previous-assistant", includePreviousSystemPrompt: false, variableMode: "all" },
      }),
    });
    const context = (outcome as { context: { messages: RuntimeContextMessage[] } }).context;
    expect(context.messages).toHaveLength(2);
    expect(JSON.stringify(context.messages)).not.toContain("4111");
  });

  /**
   * The destination is the only layer that knows why THIS handoff is happening. The same
   * member reached from "billing escalation" and from "general enquiry" can legitimately need
   * a different slice of the conversation, which a tool-level plan cannot express.
   */
  it("prefers the destination's context plan over the tool's", () => {
    const outcome = plan({
      tool: tool({
        contextEngineeringPlan: { historyMode: "full", includePreviousSystemPrompt: false, variableMode: "all" },
      }),
      destination: destination({
        contextEngineeringPlan: {
          historyMode: "previous-assistant",
          includePreviousSystemPrompt: false,
          variableMode: "all",
        },
      }),
    });
    expect(outcome).toMatchObject({ contextPlanType: "previous-assistant" });
  });

  it("inherits the tool's plan only when the destination states none", () => {
    const carryEverything = tool({
      contextEngineeringPlan: { historyMode: "full", includePreviousSystemPrompt: false, variableMode: "all" },
    });

    expect(plan({ tool: carryEverything, destination: destination({ contextEngineeringPlan: null }) }))
      .toMatchObject({ contextPlanType: "full" });

    // An empty plan is a DECISION -- carry the defaults -- not the absence of one. Treating it
    // as unset would ignore a choice the author made.
    expect(
      plan({
        tool: carryEverything,
        destination: destination({
          contextEngineeringPlan: { historyMode: "none", includePreviousSystemPrompt: false, variableMode: "all" },
        }),
      }),
    ).toMatchObject({ contextPlanType: "none" });
  });

  it("renders a start message and reports whether it blocks the transfer", () => {
    const outcome = plan({
      tool: tool({
        messages: [{
          type: "request-start",
          variants: [{ contentMode: "custom", content: "Transferring you now, {{tier}} member.", blocking: true, language: "" }],
        }],
      }),
    });
    expect(outcome).toMatchObject({
      startMessage: { text: "Transferring you now, gold member.", blocking: true },
    });
  });

  it("prefers a variant in the caller's language", () => {
    const outcome = plan({
      language: "es-ES",
      tool: tool({
        messages: [{
          type: "request-start",
          variants: [
            { contentMode: "custom", content: "One moment.", blocking: false, language: "" },
            { contentMode: "custom", content: "Un momento.", blocking: false, language: "es-ES" },
          ],
        }],
      }),
    });
    expect((outcome as { startMessage: { text: string } }).startMessage.text).toBe("Un momento.");
  });

  it("falls back to the untagged variant when the language has none", () => {
    const outcome = plan({
      language: "de-DE",
      tool: tool({
        messages: [{
          type: "request-start",
          variants: [
            { contentMode: "custom", content: "One moment.", blocking: false, language: "" },
            { contentMode: "custom", content: "Un momento.", blocking: false, language: "es-ES" },
          ],
        }],
      }),
    });
    expect((outcome as { startMessage: { text: string } }).startMessage.text).toBe("One moment.");
  });

  it("speaks nothing for a variant that chose silence", () => {
    const outcome = plan({
      tool: tool({
        messages: [{ type: "request-start", variants: [{ contentMode: "none", content: "", blocking: false, language: "" }] }],
      }),
    });
    expect((outcome as { startMessage: unknown }).startMessage).toBeNull();
  });

  it("skips a phase whose conditions do not hold", () => {
    const outcome = plan({
      tool: tool({
        messages: [{
          type: "request-start",
          conditions: [{ kind: "regex", pattern: "refund", role: "user", position: "any", negate: false }],
          variants: [{ contentMode: "custom", content: "never spoken", blocking: false, language: "" }],
        }],
      }),
    });
    expect((outcome as { startMessage: unknown }).startMessage).toBeNull();
  });

  it("reports a completion message delivered as a system hint that ends the call", () => {
    const outcome = plan({
      tool: tool({
        messages: [{
          type: "request-complete",
          role: "system",
          endCallAfterSpoken: true,
          variants: [{ contentMode: "custom", content: "Wrap up warmly.", blocking: false, language: "" }],
        }],
      }),
    });
    expect(outcome).toMatchObject({
      completeMessage: { text: "Wrap up warmly.", asSystemHint: true, endCallAfterSpoken: true },
    });
  });

  it("varies phrasing across repeated transfers", () => {
    const spy = vi.spyOn(Math, "random").mockReturnValue(0.9);
    try {
      const outcome = plan({
        tool: tool({
          messages: [{
            type: "request-start",
            variants: [
              { contentMode: "custom", content: "One moment.", blocking: false, language: "" },
              { contentMode: "custom", content: "Bear with me.", blocking: false, language: "" },
            ],
          }],
        }),
      });
      expect((outcome as { startMessage: { text: string } }).startMessage.text).toBe("Bear with me.");
    } finally {
      spy.mockRestore();
    }
  });

  it("reports the failure and delayed lines, with the delay the author set", () => {
    const outcome = plan({
      tool: tool({
        messages: [
          { type: "request-failed", variants: [{ contentMode: "custom", content: "Sorry {{tier}} member, they're busy.", blocking: false, language: "" }] },
          { type: "request-response-delayed", timingMilliseconds: 750, variants: [{ contentMode: "custom", content: "Still connecting.", blocking: false, language: "" }] },
        ],
      }),
    });
    expect(outcome).toMatchObject({
      failedMessage: { text: "Sorry gold member, they're busy." },
      delayedMessage: { text: "Still connecting.", afterMilliseconds: 750 },
    });
  });

  it("gives a delayed line with no stated timing the documented default, rather than never speaking it", () => {
    const outcome = plan({
      tool: tool({
        messages: [{ type: "request-response-delayed", variants: [{ contentMode: "custom", content: "Still connecting.", blocking: false, language: "" }] }],
      }),
    });
    expect(outcome).toMatchObject({ delayedMessage: { text: "Still connecting.", afterMilliseconds: 2_000 } });
  });

  it("keeps silent failure and delayed phases silent", () => {
    const silent = { contentMode: "none", content: "", blocking: false, language: "" };
    const outcome = plan({
      tool: tool({
        messages: [
          { type: "request-failed", variants: [silent] },
          { type: "request-response-delayed", variants: [silent] },
        ],
      }),
    });
    expect(outcome).toMatchObject({ failedMessage: null, delayedMessage: null });
  });

  it("carries the failure line on a destination this deployment cannot run", () => {
    const outcome = plan({
      policy: { allowTransientSquads: false },
      destination: destination({ kind: "transient-squad", toMemberName: null, toAssistantId: null, transientSquad: { members: [] } }),
      tool: tool({
        messages: [{ type: "request-failed", variants: [{ contentMode: "custom", content: "They're unavailable.", blocking: false, language: "" }] }],
      }),
    });
    expect(outcome).toMatchObject({ decision: "unsupported", failedMessage: { text: "They're unavailable." } });
  });
});

describe("variable aliases", () => {
  it("derives new variables from ones the call already holds", () => {
    expect(applyVariableAliases(
      [{ name: "greeting", expression: "Hello {{customer.first}}" }],
      { customer: { first: "Ada" } },
    )).toMatchObject({ greeting: "Hello Ada" });
  });

  it("applies in order, so a later alias can build on an earlier one", () => {
    expect(applyVariableAliases(
      [
        { name: "full", expression: "{{first}} {{last}}" },
        { name: "shout", expression: "{{full}}!" },
      ],
      { first: "Ada", last: "Lovelace" },
    )).toMatchObject({ full: "Ada Lovelace", shout: "Ada Lovelace!" });
  });

  it("ignores a malformed alias rather than failing the handoff", () => {
    const output = applyVariableAliases([{ nope: true }, { name: "ok", expression: "{{x}}" }], { x: "1" });
    expect(output).toMatchObject({ ok: "1" });
  });
});
