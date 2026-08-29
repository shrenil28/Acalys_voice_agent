import type { Principal } from "../../common/http/request-context.js";

export type WriteContext = { principal: Principal; requestId?: string };

export type SquadHandoffDestinationEntity = {
  id: string;
  kind: "member" | "dynamic" | "squad" | "transient-squad";
  toMemberName: string | null;
  toAssistantId: string | null;
  toSquadId: string | null;
  entryMemberName: string | null;
  server: Record<string, unknown> | null;
  /** A Squad defined inline, with no saved identity. */
  transientSquad: Record<string, unknown> | null;
  /** Extra arguments a dynamic destination's routing server receives. */
  parameters: Record<string, unknown>;
  /** Layered configuration; most specific wins -- destination over member over Squad. */
  assistantOverrides: Record<string, unknown>;
  squadOverrides: Record<string, unknown>;
  /**
   * Plans stated by this destination, layered over the tool's.
   *
   * `null` inherits the tool's plan; an object -- including an empty one -- replaces it. The
   * two are not interchangeable: an empty plan is a decision to carry nothing.
   */
  contextEngineeringPlan: Record<string, unknown> | null;
  variableExtractionPlan: Record<string, unknown> | null;
  condition: string;
  message: string;
};

export type SquadHandoffToolEntity = {
  id: string;
  name: string;
  parameters?: Record<string, unknown>;
  /** Spoken when the runtime returns no result of its own. */
  defaultResultMessage: string;
  messages: Record<string, unknown>[];
  rejectionPlan: Record<string, unknown>;
  contextEngineeringPlan: Record<string, unknown>;
  variableExtractionPlan: Record<string, unknown>;
  /** Derived variables, applied after extraction so they can build on what it produced. */
  variableAliases: unknown[];
  destinations: SquadHandoffDestinationEntity[];
};

export type SquadMemberEntity = {
  id: string;
  assistantId: string | null;
  transientAssistant: Record<string, unknown> | null;
  memberName: string;
  assistantOverrides: Record<string, unknown>;
  description: string;
  canvasX: number;
  canvasY: number;
  handoffTools: SquadHandoffToolEntity[];
};

export type SquadEntity = {
  id: string;
  name: string;
  /**
   * The member the call starts at.
   *
   * Exposed as a name rather than the stored `entryAssistantId` because that is
   * how the rest of the graph addresses members, and a transient entry member
   * has no Assistant id to expose.
   */
  entryMemberName: string;
  overrides: Record<string, unknown>;
  variables: unknown[];
  /** Operator-configurable handoff limits the runtime enforces. */
  handoffPolicy: Record<string, unknown>;
  members: SquadMemberEntity[];
  createdAt: string;
  updatedAt: string;
};

export type SquadWithRevision = { entity: SquadEntity; revision: number };
