export type AssistantToolBindingEntity = {
  toolId: string;
  versionMode: "latest" | "pinned";
  toolVersionId: string | null;
  resolvedVersionId: string;
  resolvedVersionLabel: string;
};
