import { api } from "./client";
import {
  DEFAULT_SQUAD_OVERRIDES,
  HANDOFF_MESSAGE_TYPES,
  type AcalysSquad,
  type HandoffMessageSection,
  type HandoffMessageType,
  type SquadDestination,
  type SquadHandoffTool,
  type SquadMember,
  type SquadMemberOverrides,
  type SquadOverrides,
  type SquadVariable,
} from "@/types/acalys-squad";

/* -------------------------------------------------------------------------- */
/* Wire shapes                                                                 */
/* -------------------------------------------------------------------------- */

type WireVariant = { contentMode: "default" | "none" | "custom"; content: string; blocking: boolean };

type WireMessage = { type: HandoffMessageType; variants: WireVariant[]; timingMilliseconds?: number };

type WireDestination = {
  id: string;
  kind: "member" | "dynamic" | "squad";
  toMemberName: string | null;
  toSquadId: string | null;
  entryMemberName: string | null;
  server: Record<string, unknown> | null;
  condition: string;
  message: string;
};

type WireTool = {
  id: string;
  name: string;
  defaultResultMessage: string;
  messages: WireMessage[];
  rejectionPlan: Record<string, unknown>;
  contextEngineeringPlan: Record<string, unknown>;
  variableExtractionPlan: Record<string, unknown>;
  destinations: WireDestination[];
};

type WireMember = {
  id: string;
  assistantId: string | null;
  transientAssistant: Record<string, unknown> | null;
  memberName: string;
  assistantOverrides: Record<string, unknown>;
  description: string;
  canvasX: number;
  canvasY: number;
  handoffTools: WireTool[];
};

export type WireSquad = {
  id: string;
  name: string;
  entryMemberName: string;
  overrides: Record<string, unknown>;
  variables: { name: string; value: string }[];
  members: WireMember[];
  createdAt: string;
  updatedAt: string;
};

/* -------------------------------------------------------------------------- */
/* Wire -> editor                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Squad-wide overrides come back as an open object, because the control plane treats provider
 * settings as the adapter's business. The editor needs every field present to render its
 * controls, so absent keys fall back to the defaults rather than rendering `undefined` into an
 * input and turning it into an uncontrolled one.
 */
function toSquadOverrides(raw: Record<string, unknown>): SquadOverrides {
  const section = <T,>(key: string, fallback: T): T => {
    const value = raw[key];
    return value && typeof value === "object" ? { ...fallback, ...(value as object) } : fallback;
  };
  return {
    model: section("model", DEFAULT_SQUAD_OVERRIDES.model),
    voice: section("voice", DEFAULT_SQUAD_OVERRIDES.voice),
    transcriber: section("transcriber", DEFAULT_SQUAD_OVERRIDES.transcriber),
  };
}

function toDestination(wire: WireDestination): SquadDestination {
  const base = { id: wire.id, condition: wire.condition, message: wire.message };
  if (wire.kind === "dynamic") return { ...base, kind: "dynamic", server: wire.server ?? {} };
  if (wire.kind === "squad") {
    return {
      ...base,
      kind: "squad",
      toSquadId: wire.toSquadId ?? "",
      entryMemberName: wire.entryMemberName ?? "",
    };
  }
  return { ...base, kind: "member", toMemberName: wire.toMemberName ?? "" };
}

function toMessageSection(wire: WireMessage): HandoffMessageSection {
  return {
    id: crypto.randomUUID(),
    type: wire.type,
    variants: wire.variants.map((variant) => ({
      id: crypto.randomUUID(),
      mode: variant.contentMode,
      content: variant.content,
      blocking: variant.blocking,
    })),
    ...(wire.timingMilliseconds === undefined ? {} : { timingMilliseconds: wire.timingMilliseconds }),
  };
}

function toTool(wire: WireTool): SquadHandoffTool {
  return {
    id: wire.id,
    name: wire.name,
    defaultResultMessage: wire.defaultResultMessage,
    messages: wire.messages.map(toMessageSection),
    destinations: wire.destinations.map(toDestination),
    rejectionPlan: wire.rejectionPlan,
    contextEngineeringPlan: wire.contextEngineeringPlan,
    variableExtractionPlan: wire.variableExtractionPlan,
  };
}

/**
 * @param assistantName Resolves the saved Assistant's display name. A member whose Assistant
 * has since been deleted still has to render, so it falls back to the member name rather than
 * showing an empty row.
 */
function toMember(wire: WireMember, assistantName: (id: string) => string | undefined): SquadMember {
  return {
    id: wire.id,
    assistantId: wire.assistantId ?? "",
    ...(wire.transientAssistant ? { transientAssistant: wire.transientAssistant } : {}),
    assistantName:
      (wire.assistantId ? assistantName(wire.assistantId) : undefined) ?? wire.memberName,
    memberName: wire.memberName,
    description: wire.description,
    overrides: wire.assistantOverrides as SquadMemberOverrides,
    handoffTools: wire.handoffTools.map(toTool),
    position: { x: wire.canvasX, y: wire.canvasY },
  };
}

export function toEditorSquad(
  wire: WireSquad,
  assistantName: (id: string) => string | undefined,
  revision?: string,
): AcalysSquad {
  return {
    id: wire.id,
    name: wire.name,
    entryMemberName: wire.entryMemberName,
    ...(revision ? { revision } : {}),
    members: wire.members.map((member) => toMember(member, assistantName)),
    overrides: toSquadOverrides(wire.overrides),
    // Ids are local to the editor's list rendering and are not part of the stored variable.
    variables: wire.variables.map((variable) => ({ id: crypto.randomUUID(), ...variable })),
    createdAt: wire.createdAt,
    updatedAt: wire.updatedAt,
  };
}

/* -------------------------------------------------------------------------- */
/* Editor -> wire                                                              */
/* -------------------------------------------------------------------------- */

function fromDestination(destination: SquadDestination) {
  const base = { condition: destination.condition, message: destination.message };
  if (destination.kind === "dynamic") return { kind: "dynamic" as const, server: destination.server, ...base };
  if (destination.kind === "squad") {
    return {
      kind: "squad" as const,
      toSquadId: destination.toSquadId,
      entryMemberName: destination.entryMemberName,
      ...base,
    };
  }
  return { kind: "member" as const, toMemberName: destination.toMemberName, ...base };
}

/**
 * The server accepts at most one section per phase and at least one variant in each, so a
 * section the user emptied is dropped rather than sent to be rejected. Ordering follows the
 * canonical phase order so a save does not produce a spurious diff from list order alone.
 */
function fromMessages(sections: HandoffMessageSection[]): WireMessage[] {
  const byPhase = new Map<HandoffMessageType, HandoffMessageSection>();
  for (const section of sections) {
    if (section.variants.length > 0 && !byPhase.has(section.type)) byPhase.set(section.type, section);
  }
  return HANDOFF_MESSAGE_TYPES.flatMap((type) => {
    const section = byPhase.get(type);
    if (!section) return [];
    return [
      {
        type,
        variants: section.variants.map((variant) => ({
          contentMode: variant.mode,
          content: variant.content,
          // Only request-start can hold the transfer; the server rejects it elsewhere.
          blocking: type === "request-start" ? variant.blocking : false,
        })),
        ...(type === "request-response-delayed" && section.timingMilliseconds !== undefined
          ? { timingMilliseconds: section.timingMilliseconds }
          : {}),
      },
    ];
  });
}

function fromTool(tool: SquadHandoffTool) {
  return {
    name: tool.name,
    defaultResultMessage: tool.defaultResultMessage,
    messages: fromMessages(tool.messages),
    rejectionPlan: tool.rejectionPlan,
    contextEngineeringPlan: tool.contextEngineeringPlan,
    variableExtractionPlan: tool.variableExtractionPlan,
    destinations: tool.destinations.map(fromDestination),
  };
}

/**
 * A member as the composition endpoint accepts it.
 *
 * Ids are deliberately absent: the server owns them, and sending the editor's local ids back
 * would invite a client to claim identities it does not own.
 */
type MemberBody = {
  /** Exactly one of these is present: a member is a saved Assistant or an inline one. */
  assistantId?: string;
  transientAssistant?: Record<string, unknown>;
  memberName: string;
  assistantOverrides: Record<string, unknown>;
  description: string;
  canvasX: number;
  canvasY: number;
  handoffTools: ReturnType<typeof fromTool>[];
};

function fromMember(member: SquadMember): MemberBody {
  return {
    ...(member.transientAssistant
      ? { transientAssistant: member.transientAssistant }
      : { assistantId: member.assistantId }),
    memberName: member.memberName,
    assistantOverrides: (member.overrides ?? {}) as Record<string, unknown>,
    description: member.description,
    canvasX: member.position.x,
    canvasY: member.position.y,
    handoffTools: member.handoffTools.map(fromTool),
  };
}

export function compositionBody(squad: AcalysSquad) {
  return {
    entryMemberName: entryNameOf(squad),
    members: squad.members.map(fromMember),
  };
}

/**
 * The entry member, repaired if it no longer names a member.
 *
 * Deleting the entry member is an ordinary editing action, and the server rejects a
 * composition whose entry is absent -- so the editor resolves it to the first remaining
 * member rather than letting the save fail on something the user cannot see.
 */
export function entryNameOf(squad: AcalysSquad): string {
  const names = squad.members.map((member) => member.memberName);
  return names.includes(squad.entryMemberName) ? squad.entryMemberName : (names[0] ?? "");
}

function fromVariables(variables: SquadVariable[]) {
  return variables.map(({ name, value }) => ({ name, value }));
}

/* -------------------------------------------------------------------------- */
/* Endpoints                                                                   */
/* -------------------------------------------------------------------------- */

const PATH = "/squads";
const one = (id: string) => `${PATH}/${encodeURIComponent(id)}`;

export type NameResolver = (id: string) => string | undefined;

export async function listSquads(assistantName: NameResolver, signal?: AbortSignal): Promise<AcalysSquad[]> {
  const wire = await api.get<WireSquad[]>(`${PATH}?limit=100`, signal ? { signal } : {});
  return wire.map((squad) => toEditorSquad(squad, assistantName));
}

export async function getSquad(id: string, assistantName: NameResolver, signal?: AbortSignal): Promise<AcalysSquad> {
  const response = await api.getMeta<WireSquad>(one(id), signal ? { signal } : {});
  return toEditorSquad(response.data, assistantName, response.etag);
}

export async function createSquad(
  input: { name: string; entryMemberName: string; members: ReturnType<typeof fromMember>[] },
  assistantName: NameResolver,
): Promise<AcalysSquad> {
  const response = await api.postMeta<WireSquad>(PATH, input);
  return toEditorSquad(response.data, assistantName, response.etag);
}

export async function patchSquad(
  id: string,
  patch: { name?: string; entryMemberName?: string; overrides?: SquadOverrides; variables?: SquadVariable[] },
  assistantName: NameResolver,
  revision?: string,
): Promise<AcalysSquad> {
  const body: Record<string, unknown> = {};
  if (patch.name !== undefined) body.name = patch.name;
  if (patch.entryMemberName !== undefined) body.entryMemberName = patch.entryMemberName;
  if (patch.overrides !== undefined) body.overrides = patch.overrides;
  if (patch.variables !== undefined) body.variables = fromVariables(patch.variables);

  const response = await api.patchMeta<WireSquad>(one(id), body, revision);
  return toEditorSquad(response.data, assistantName, response.etag);
}

export async function replaceComposition(
  squad: AcalysSquad,
  assistantName: NameResolver,
): Promise<AcalysSquad> {
  const response = await api.putMeta<WireSquad>(
    `${one(squad.id)}/composition`,
    compositionBody(squad),
    squad.revision,
  );
  return toEditorSquad(response.data, assistantName, response.etag);
}

export async function deleteSquad(id: string, revision?: string): Promise<void> {
  await api.delete(one(id), revision);
}

/** Exposed for the store's create path, which builds members before a Squad exists. */
export { fromMember };
