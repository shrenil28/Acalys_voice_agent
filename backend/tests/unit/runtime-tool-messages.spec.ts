import { describe, expect, it } from "vitest";
import {
  DEFAULT_TOOL_START_FILLERS,
  freezeToolMessages,
  planToolLifecycle,
  type ResolvedToolMessage,
} from "../../src/modules/runtime/runtime-tool-messages.js";

/*
 * A Tool's lifecycle speech -- the trusted lane. Deterministic lines owned by the Tool or the
 * runtime, decided from the frozen version, the call's arguments and the call's variables. Never
 * from what the model said.
 */

function message(overrides: Partial<ResolvedToolMessage> & Pick<ResolvedToolMessage, "trigger">): ResolvedToolMessage {
  return {
    option: "default", variantMode: false, variants: [], content: "", waitForSpoken: false,
    aiGenerated: false, endCallAfterSpoken: false, timingMs: 1_000, conditions: [],
    ...overrides,
  };
}

const plan = (
  messages: ResolvedToolMessage[],
  input: Partial<Parameters<typeof planToolLifecycle>[1]> = {},
) => planToolLifecycle(messages, {
  arguments: "{}", variables: {}, language: "en-US", async: false, random: () => 0, ...input,
});

describe("request-start", () => {
  it("speaks a reference filler when the Tool configures no start message", () => {
    expect(plan([]).start).toEqual({ text: DEFAULT_TOOL_START_FILLERS[0], blocking: false });
    expect(plan([], { random: () => 0.99 }).start?.text).toBe(DEFAULT_TOOL_START_FILLERS.at(-1));
  });

  it("speaks a filler for the default option, and only in English or an unset language", () => {
    const start = [message({ trigger: "request-start", option: "default" })];
    expect(plan(start, { language: "en-GB" }).start?.text).toBe(DEFAULT_TOOL_START_FILLERS[0]);
    expect(plan(start, { language: "" }).start?.text).toBe(DEFAULT_TOOL_START_FILLERS[0]);
    // An English filler in a Spanish call is not a default; it is a defect.
    expect(plan(start, { language: "es-ES" }).start).toBeNull();
    expect(plan([], { language: "fr" }).start).toBeNull();
  });

  it("is silent for none, and speaks custom content rendered against the call's variables", () => {
    expect(plan([message({ trigger: "request-start", option: "none" })]).start).toBeNull();
    expect(plan(
      [message({ trigger: "request-start", option: "custom", content: "Checking your order, {{name}}." })],
      { variables: { name: "Ada" } },
    ).start).toEqual({ text: "Checking your order, Ada.", blocking: false });
    // A custom message nobody wrote says nothing, rather than falling back to a filler.
    expect(plan([message({ trigger: "request-start", option: "custom", content: "  " })]).start).toBeNull();
  });

  it("picks one non-empty variant in variant mode", () => {
    const start = [message({ trigger: "request-start", variantMode: true, variants: ["", "First", "Second"] })];
    expect(plan(start, { random: () => 0 }).start?.text).toBe("First");
    expect(plan(start, { random: () => 0.99 }).start?.text).toBe("Second");
    expect(plan([message({ trigger: "request-start", variantMode: true, variants: [" "] })]).start).toBeNull();
  });

  it("is blocking when the Tool waits for it to be spoken", () => {
    expect(plan([message({ trigger: "request-start", waitForSpoken: true })]).start?.blocking).toBe(true);
  });

  it("stays silent when its conditions do not hold, rather than falling back to a filler", () => {
    const start = [message({
      trigger: "request-start", option: "custom", content: "Large order.",
      conditions: [{ parameter: "quantity", operator: ">", value: "10" }],
    })];
    expect(plan(start, { arguments: JSON.stringify({ quantity: 50 }) }).start?.text).toBe("Large order.");
    expect(plan(start, { arguments: JSON.stringify({ quantity: 2 }) }).start).toBeNull();
  });

  it("never speaks for an async Tool", () => {
    expect(plan([], { async: true }).start).toBeNull();
    expect(plan([message({ trigger: "request-start", option: "custom", content: "Hi." })], { async: true }).start).toBeNull();
  });
});

describe("message conditions", () => {
  const gated = (operator: ResolvedToolMessage["conditions"][number]["operator"], value: string) => [message({
    trigger: "request-complete", content: "Matched.",
    conditions: [{ parameter: "order.status", operator, value }],
  })];
  const withStatus = (status: unknown) => JSON.stringify({ order: { status } });

  it("compares numbers as numbers and text exactly", () => {
    expect(plan(gated(">=", "3"), { arguments: withStatus("10") }).complete).not.toBeNull();
    expect(plan(gated("<", "3"), { arguments: withStatus(10) }).complete).toBeNull();
    expect(plan(gated("==", "shipped"), { arguments: withStatus("shipped") }).complete).not.toBeNull();
    expect(plan(gated("==", "shipped"), { arguments: withStatus("Shipped") }).complete).toBeNull();
    expect(plan(gated("!=", "shipped"), { arguments: withStatus("pending") }).complete).not.toBeNull();
    expect(plan(gated("==", "true"), { arguments: withStatus(true) }).complete).not.toBeNull();
    // Ordering text is not a comparison anybody configured on purpose.
    expect(plan(gated(">", "a"), { arguments: withStatus("b") }).complete).toBeNull();
  });

  it("holds no condition on an argument the model did not send, != included", () => {
    expect(plan(gated("!=", "shipped"), { arguments: "{}" }).complete).toBeNull();
    expect(plan(gated("==", "x"), { arguments: withStatus({ nested: "x" }) }).complete).toBeNull();
  });

  it("reads own properties only, and treats unreadable arguments as holding nothing", () => {
    const polluted = [message({
      trigger: "request-complete", content: "Matched.",
      conditions: [{ parameter: "constructor", operator: "!=", value: "x" }],
    })];
    expect(plan(polluted).complete).toBeNull();
    // Unconditional messages still apply when the arguments cannot be parsed.
    expect(plan(gated("==", "x"), { arguments: "{not json" }).complete).toBeNull();
    expect(plan([message({ trigger: "request-complete", content: "Done." })], { arguments: "{not json" }).complete?.text).toBe("Done.");
  });

  it("requires every condition to hold", () => {
    const both = [message({
      trigger: "request-complete", content: "Both.",
      conditions: [
        { parameter: "a", operator: "==", value: "1" },
        { parameter: "b", operator: "==", value: "2" },
      ],
    })];
    expect(plan(both, { arguments: JSON.stringify({ a: 1, b: 2 }) }).complete).not.toBeNull();
    expect(plan(both, { arguments: JSON.stringify({ a: 1, b: 3 }) }).complete).toBeNull();
  });
});

describe("request-response-delayed", () => {
  it("treats messages sharing a timing as variants and different timings as staged lines, in order", () => {
    const delayed = plan([
      message({ trigger: "request-response-delayed", timingMs: 8_000, variants: ["Still going."] }),
      message({ trigger: "request-response-delayed", timingMs: 2_000, variants: ["Almost there."] }),
      message({ trigger: "request-response-delayed", timingMs: 2_000, variants: ["Nearly done."] }),
    ], { random: () => 0.99 }).delayed;
    expect(delayed).toEqual([
      { text: "Nearly done.", afterMilliseconds: 2_000 },
      { text: "Still going.", afterMilliseconds: 8_000 },
    ]);
  });

  it("skips a none message and one with nothing to say, and falls back to content", () => {
    expect(plan([
      message({ trigger: "request-response-delayed", option: "none", variants: ["Muted."] }),
      message({ trigger: "request-response-delayed", timingMs: 3_000, variants: [""] }),
      message({ trigger: "request-response-delayed", timingMs: 5_000, content: "From content." }),
    ]).delayed).toEqual([{ text: "From content.", afterMilliseconds: 5_000 }]);
  });
});

describe("request-complete and request-failed", () => {
  it("speaks the configured line and can end the call after it", () => {
    expect(plan([message({ trigger: "request-complete", content: "Booked for {{day}}.", endCallAfterSpoken: true })], {
      variables: { day: "Monday" },
    }).complete).toEqual({ text: "Booked for Monday.", asSystemHint: false, endCallAfterSpoken: true });
  });

  it("makes an AI-generated line a hint for the model, which never ends the call itself", () => {
    expect(plan([message({ trigger: "request-failed", content: "Apologise and offer a callback.", aiGenerated: true, endCallAfterSpoken: true })]).failed)
      .toEqual({ text: "Apologise and offer a callback.", asSystemHint: true, endCallAfterSpoken: false });
  });

  it("has nothing for none or for empty content, so the model answers", () => {
    expect(plan([message({ trigger: "request-complete", option: "none", content: "Hidden." })]).complete).toBeNull();
    expect(plan([message({ trigger: "request-complete", content: "   " })]).complete).toBeNull();
    expect(plan([]).complete).toBeNull();
  });

  it("never speaks a failed line for an async Tool", () => {
    expect(plan([message({ trigger: "request-failed", content: "Failed." })], { async: true }).failed).toBeNull();
    expect(plan([message({ trigger: "request-complete", content: "Done." })], { async: true }).complete?.text).toBe("Done.");
  });
});

describe("freezing a Tool version's messages", () => {
  const input = (overrides: Record<string, unknown> = {}) => ({
    trigger: "request-start" as const, option: "custom" as const, variantMode: false, variants: [],
    waitForSpoken: false, content: "Hello {{name}}.", aiGenerated: false, endCallAfterSpoken: false,
    timingMs: 1_000, conditions: [], ...overrides,
  });

  it("freezes the runtime shape", () => {
    expect(freezeToolMessages([input({ conditions: [{ parameter: " quantity ", operator: ">", value: "1" }] })])).toEqual({
      messages: [{
        trigger: "request-start", option: "custom", variantMode: false, variants: [], waitForSpoken: false,
        content: "Hello {{name}}.", aiGenerated: false, endCallAfterSpoken: false, timingMs: 1_000,
        conditions: [{ parameter: "quantity", operator: ">", value: "1" }],
      }],
    });
  });

  it("refuses a line that would be spoken with broken Liquid", () => {
    expect(freezeToolMessages([input({ content: "Hi {% if %}" })])).toEqual({ refusal: "tool_message_template_invalid" });
    expect(freezeToolMessages([input({ content: "", variants: ["ok", "{% for %}"] })])).toEqual({ refusal: "tool_message_template_invalid" });
  });

  it("refuses a condition whose parameter can never be read", () => {
    expect(freezeToolMessages([input({ conditions: [{ parameter: "a b", operator: "==", value: "1" }] })]))
      .toEqual({ refusal: "tool_message_condition_invalid" });
    expect(freezeToolMessages([input({ conditions: [{ parameter: "", operator: "==", value: "1" }] })]))
      .toEqual({ refusal: "tool_message_condition_invalid" });
  });
});
