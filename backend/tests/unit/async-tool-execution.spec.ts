import { describe, expect, it } from "vitest";
import {
  ASYNC_TOOL_OUTCOME_CODES,
  MAX_ASYNC_TOOL_CALL_SECONDS,
  asyncToolAcknowledgement,
  asyncToolDeadline,
  classifyAsyncDispatch,
  remainingBudgetMs,
} from "../../src/modules/runtime/async-tool-execution.js";

/*
 * Durable async Function Tool execution (owner decisions, 15 September 2026): the model is
 * acknowledged at acceptance, the result is logged and never enters the conversation, and one
 * execution has at most 300 seconds from acceptance.
 */

const acceptedAt = new Date("2026-09-15T12:00:00.000Z");

describe("an async Tool's budget", () => {
  it("runs from acceptance for the Tool's timeout, never beyond 300 seconds", () => {
    expect(asyncToolDeadline(acceptedAt, 45).toISOString()).toBe("2026-09-15T12:00:45.000Z");
    expect(asyncToolDeadline(acceptedAt, 300).getTime() - acceptedAt.getTime()).toBe(MAX_ASYNC_TOOL_CALL_SECONDS * 1_000);
    expect(asyncToolDeadline(acceptedAt, 900).getTime() - acceptedAt.getTime()).toBe(300_000);
    expect(asyncToolDeadline(acceptedAt, 0).getTime() - acceptedAt.getTime()).toBe(1_000);
  });

  it("leaves only what is left of the budget for the dispatch", () => {
    const deadline = asyncToolDeadline(acceptedAt, 60);
    expect(remainingBudgetMs(deadline, new Date("2026-09-15T12:00:20.000Z"))).toBe(40_000);
    expect(remainingBudgetMs(deadline, new Date("2026-09-15T12:05:00.000Z"))).toBe(0);
  });
});

describe("what the model is told", () => {
  it("says the action started and that no result will follow", () => {
    const ack = asyncToolAcknowledgement("send_quotation");
    expect(ack).toContain("send_quotation");
    expect(ack).toContain("started");
    expect(ack).toContain("will not be reported");
  });
});

describe("classifying one dispatch", () => {
  it("succeeds a direct Tool on any 2xx, and records what came back", () => {
    expect(classifyAsyncDispatch({ transport: { outcome: "ok", statusCode: 202, bodyBytes: 17 } }))
      .toEqual({ state: "succeeded", code: "delivered", statusCode: 202, responseBytes: 17 });
  });

  it("fails on a non-2xx status, whatever an envelope said", () => {
    expect(classifyAsyncDispatch({ transport: { outcome: "ok", statusCode: 503, bodyBytes: 0 }, envelope: { kind: "result" } }))
      .toMatchObject({ state: "failed", code: "http_status", statusCode: 503 });
  });

  it("succeeds an envelope Tool only when its server returned a result for this call", () => {
    const ok = { outcome: "ok" as const, statusCode: 200, bodyBytes: 40 };
    expect(classifyAsyncDispatch({ transport: ok, envelope: { kind: "result" } })).toMatchObject({ state: "succeeded", code: "delivered" });
    expect(classifyAsyncDispatch({ transport: ok, envelope: { kind: "error" } })).toMatchObject({ state: "failed", code: "tool_reported_error" });
    expect(classifyAsyncDispatch({ transport: ok, envelope: { kind: "invalid" } })).toMatchObject({ state: "failed", code: "invalid_response" });
  });

  it("tells a spent budget apart from an unreachable destination", () => {
    expect(classifyAsyncDispatch({ transport: { outcome: "error", timedOut: true } })).toEqual({ state: "timed_out", code: "deadline_exceeded" });
    expect(classifyAsyncDispatch({ transport: { outcome: "error", timedOut: false } })).toEqual({ state: "failed", code: "unreachable" });
  });

  it("only ever produces codes from the closed vocabulary the database allows", () => {
    const produced = [
      classifyAsyncDispatch({ transport: { outcome: "ok", statusCode: 200, bodyBytes: 0 } }).code,
      classifyAsyncDispatch({ transport: { outcome: "ok", statusCode: 500, bodyBytes: 0 } }).code,
      classifyAsyncDispatch({ transport: { outcome: "error", timedOut: true } }).code,
      classifyAsyncDispatch({ transport: { outcome: "error", timedOut: false } }).code,
    ];
    for (const code of produced) expect(ASYNC_TOOL_OUTCOME_CODES).toContain(code);
  });
});
