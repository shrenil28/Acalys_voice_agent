import type { SquadEntity } from "./squad.types.js";

export function presentPublicSquad(entity: SquadEntity, orgId: string) {
  return {
    members: entity.members.map((member) => ({
      ...(member.assistantId
        ? { assistantId: member.assistantId }
        : { assistant: member.transientAssistant }),
      assistantOverrides: member.assistantOverrides,
      ...(member.handoffTools.length
        ? {
            assistantDestinations: member.handoffTools.flatMap((tool) => tool.destinations
              .filter((destination) => destination.kind === "member")
              .map((destination) => ({
                type: "assistant" as const,
                ...(destination.toAssistantId ? { assistantId: destination.toAssistantId } : {}),
                ...(destination.toMemberName ? { assistantName: destination.toMemberName } : {}),
                description: destination.condition || destination.message,
              }))),
          }
        : {}),
    })),
    id: entity.id,
    orgId,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
    name: entity.name,
    membersOverrides: entity.overrides,
  };
}
