import { expect, vi } from "vitest";
import type {
  ModelAdapter, RuntimeModelRequest, RuntimeModelResponse, RuntimeToolCall,
} from "../../src/modules/runtime/runtime-adapters.js";

/**
 * A model double that cannot call a tool it was never offered.
 *
 * The scripted fakes this replaces let an impossible provider behaviour pass: a test could
 * script "call handoff_to_billing" while the request that reached the model advertised no such
 * tool. A real model cannot do that -- it can only call what it was told exists -- so those
 * tests proved the executor worked while saying nothing about whether the feature was
 * reachable. That is exactly how Squad handoffs came to be unreachable in production without a
 * single test noticing.
 *
 * The invariant enforced here: every tool the runtime expects the model to invoke must first
 * appear in the model request for that turn.
 */
export function strictModel(): ModelAdapter & {
  /** Every request the session actually made, in order. */
  requests: RuntimeModelRequest[];
  /** Advertised tool names for one turn, newest by default. */
  advertised(turn?: number): string[];
  /** Reply with text on the next turn. */
  says(text: string): void;
  /** Call a tool on the next turn. Fails the test if it was not advertised. */
  calls(name: string, args?: string): void;
} {
  const requests: RuntimeModelRequest[] = [];
  const queue: Array<{ kind: "text"; text: string } | { kind: "tool"; name: string; args: string }> = [];

  const generate = vi.fn(async (input: RuntimeModelRequest): Promise<RuntimeModelResponse> => {
    requests.push(input);
    const next = queue.shift();
    if (!next) return { text: "\u2026", toolCalls: [] };
    if (next.kind === "text") return { text: next.text, toolCalls: [] };

    const offered = (input.tools ?? []).map((tool) => tool.name);
    // The guard. A model that was not offered the tool could not have called it, so a test
    // expecting this call is asserting something no provider can do.
    expect(
      offered,
      `the model was asked to call "${next.name}", but that turn advertised: ${
        offered.length ? offered.join(", ") : "no tools at all"
      }`,
    ).toContain(next.name);

    const call: RuntimeToolCall = { callId: `c${requests.length}`, name: next.name, arguments: next.args };
    return { text: "", toolCalls: [call] };
  });

  return {
    generate,
    requests,
    advertised: (turn = requests.length - 1) => (requests[turn]?.tools ?? []).map((tool) => tool.name),
    says: (text: string) => { queue.push({ kind: "text", text }); },
    calls: (name: string, args = "{}") => { queue.push({ kind: "tool", name, args }); },
  };
}
