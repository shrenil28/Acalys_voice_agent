import { Injectable } from "@nestjs/common";
import { z } from "zod";
import { isSafeHttpFieldName, isSafeHttpFieldValue } from "../../common/security/outbound-http.js";
import { AssistantVersionSnapshotSchema } from "../assistants/assistant-version.schemas.js";
import { AssistantRuntimeResolver } from "../assistants/assistant-runtime-resolver.service.js";
import { PinnedHttpToolClient, type RuntimeHttpToolClient } from "./runtime-http-tool-client.js";
import type { ResolvedHandoffTarget } from "./runtime-squad-directory.js";
import type { RuntimeSquadGraph } from "./runtime-squad-resolution.service.js";

/**
 * Asking the customer's own server where a caller should go next.
 *
 * Unlike every other destination, this one is a network call on a live turn to a URL the
 * customer configured -- so it is an SSRF boundary first and a routing feature second. It goes
 * through the same pinned client Tool calls use, deliberately: a second outbound path is how
 * one of them ends up without the DNS re-resolution.
 *
 * The response is untrusted in the strongest sense. It arrives from outside and it names who a
 * caller talks to next, so every form it can take resolves through an ORG-SCOPED lookup. A
 * response naming another tenant's Assistant must resolve to nothing, not to that Assistant.
 */

const MAX_ERROR_LENGTH = 1_000;
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function containsPrototypeKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsPrototypeKey);
  if (value === null || typeof value !== "object") return false;
  return Object.keys(value).some((key) =>
    PROTOTYPE_KEYS.has(key) || containsPrototypeKey((value as Record<string, unknown>)[key]));
}

/**
 * What a routing server may answer.
 *
 * Exactly one form per response. A body carrying both an `assistantId` and a `squadId` is
 * ambiguous, and picking one would make a caller's destination depend on field order.
 */
const DynamicDestinationResponseSchema = z
  .object({
    /** A member of the Squad the caller is already in. */
    assistantName: z.string().trim().min(1).max(120).optional(),
    /** Any Assistant in the SAME organization. Resolved org-scoped, never by id alone. */
    assistantId: z.string().trim().min(1).max(100).optional(),
    /** An Assistant defined inline, validated exactly as a published one would be. */
    assistant: AssistantVersionSnapshotSchema.optional(),
    /** Another Squad in the same organization. */
    squadId: z.string().trim().min(1).max(100).optional(),
    entryMemberName: z.string().trim().min(1).max(120).optional(),
    /**
     * The server declining to route.
     *
     * Not a transport failure: the server answered, and said no. The message reaches the model
     * so the assistant can respond to it, which is why it is length-bounded.
     */
    error: z.string().max(MAX_ERROR_LENGTH).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const forms = [value.assistantName, value.assistantId, value.assistant, value.squadId, value.error]
      .filter((form) => form !== undefined).length;
    if (forms !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "A routing response must name exactly one destination, or one error.",
      });
    }
  });

export type DynamicDestinationOutcome =
  | { outcome: "resolved"; target: ResolvedHandoffTarget }
  /** The server answered and declined. The assistant should say so and carry on. */
  | { outcome: "declined"; message: string }
  /** Unreachable, unparseable, or naming something this organization cannot use. */
  | { outcome: "failed"; reason: string }
  /** A Squad the directory must enter, since it owns the nesting bound. */
  | { outcome: "squad"; squadId: string; entryMemberName: string | null };

export type DynamicDestinationRequest = {
  orgId: string;
  callId: string;
  server: Record<string, unknown>;
  /** Arguments the model supplied, so the server can route on intent it was told about. */
  parameters: Record<string, unknown>;
  /** The Squad the caller is currently in, for resolving a returned member name. */
  graph: RuntimeSquadGraph;
  /** Conversation so far, so the server can route on what was actually said. */
  messages: ReadonlyArray<{ role: string; content: string }>;
};

const ServerConfigSchema = z
  .object({
    url: z.string().min(1).max(2048),
    timeoutSeconds: z.number().int().min(1).max(60).optional(),
    headers: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

/**
 * Constructed through a factory rather than by Nest's parameter injection.
 *
 * `RuntimeHttpToolClient` is an interface, so it leaves no runtime type for the container to
 * resolve -- registering this class directly makes the whole module fail to start. The factory
 * also keeps the seam tests need to hand it a client that does not reach the network.
 */
@Injectable()
export class RuntimeDynamicDestinationService {
  constructor(
    private readonly assistants: AssistantRuntimeResolver,
    private readonly client: RuntimeHttpToolClient,
  ) {}

  async resolve(input: DynamicDestinationRequest): Promise<DynamicDestinationOutcome> {
    const server = ServerConfigSchema.safeParse(input.server);
    if (!server.success) return { outcome: "failed", reason: "routing_server_misconfigured" };

    const headers: Record<string, string> = { "content-type": "application/json" };
    for (const [name, value] of Object.entries(server.data.headers ?? {})) {
      // Customer-authored, so re-checked here rather than trusted from storage.
      if (!isSafeHttpFieldName(name) || !isSafeHttpFieldValue(value)) {
        return { outcome: "failed", reason: "routing_server_headers_invalid" };
      }
      headers[name] = value;
    }

    const response = await this.client.send({
      url: server.data.url,
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "handoff-destination-request",
        callId: input.callId,
        parameters: input.parameters,
        // Bounded: a long call must not grow the request without limit, and a routing decision
        // rarely needs more than the recent exchange.
        messages: input.messages.slice(-20),
      }),
      timeoutMs: (server.data.timeoutSeconds ?? 10) * 1_000,
    });

    if (response.outcome === "error") return { outcome: "failed", reason: "routing_server_unreachable" };
    if (response.statusCode < 200 || response.statusCode >= 300) {
      return { outcome: "failed", reason: `routing_server_status_${response.statusCode}` };
    }

    let body: unknown;
    try {
      body = JSON.parse(response.body);
    } catch {
      return { outcome: "failed", reason: "routing_server_response_unparseable" };
    }

    if (containsPrototypeKey(body)) return { outcome: "failed", reason: "routing_server_response_invalid" };
    const parsed = DynamicDestinationResponseSchema.safeParse(body);
    if (!parsed.success) return { outcome: "failed", reason: "routing_server_response_invalid" };
    if (parsed.data.error !== undefined) return { outcome: "declined", message: parsed.data.error };

    return this.toTarget(parsed.data, input);
  }

  private async toTarget(
    response: z.infer<typeof DynamicDestinationResponseSchema>,
    input: DynamicDestinationRequest,
  ): Promise<DynamicDestinationOutcome> {
    if (response.assistantName) {
      // Resolved against the Squad the caller is already in, so a response cannot name a member
      // of a Squad this Call was never admitted to.
      const member = input.graph.members.find((candidate) => candidate.memberName === response.assistantName);
      if (!member) return { outcome: "failed", reason: "routing_destination_not_a_member" };
      return {
        outcome: "resolved",
        target: { memberName: member.memberName, snapshot: member.snapshot, enteredSquad: false },
      };
    }

    if (response.assistant) {
      return {
        outcome: "resolved",
        target: { memberName: response.assistant.name, snapshot: response.assistant, enteredSquad: false },
      };
    }

    if (response.assistantId) {
      try {
        // Org-scoped and published-only. An id belonging to another tenant resolves to nothing
        // here rather than to that tenant's Assistant.
        const resolved = await this.assistants.resolve(input.orgId, response.assistantId, { source: "web" });
        return {
          outcome: "resolved",
          target: { memberName: resolved.snapshot.name, snapshot: resolved.snapshot, enteredSquad: false },
        };
      } catch {
        return { outcome: "failed", reason: "routing_destination_unavailable" };
      }
    }

    // Handed back for the directory to enter, because it owns Squad-to-Squad entry and the
    // nesting bound that goes with it.
    return {
      outcome: "squad",
      squadId: response.squadId!,
      entryMemberName: response.entryMemberName ?? null,
    };
  }
}
