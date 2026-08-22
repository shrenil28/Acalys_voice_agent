/**
 * A handoff edge from one squad member to another. The condition is what the
 * routing model matches on; the message is spoken before the transfer lands.
 */
export type SquadDestination = {
  id: string;
  toAssistantId: string;
  condition: string;
  message: string;
};

/** The named handoff tool a member exposes, e.g. `handoff_to_assistant`. */
export type SquadHandoffTool = {
  id: string;
  name: string;
  destinations: SquadDestination[];
};

export type SquadMember = {
  id: string;
  assistantId: string;
  /** Denormalised so list rows render without a lookup into the assistants store. */
  assistantName: string;
  description: string;
  handoffTools: SquadHandoffTool[];
  /** Canvas position, persisted so the graph reopens as the user arranged it. */
  position: { x: number; y: number };
};

/** Model/voice/transcriber settings applied to every member of the squad. */
export type SquadOverrides = {
  model: {
    provider: string;
    model: string;
    temperature: number;
    maxTokens: string;
  };
  voice: {
    provider: string;
    voiceId: string;
  };
  transcriber: {
    provider: string;
    model: string;
    language: string;
  };
};

export type SquadVariable = {
  id: string;
  name: string;
  value: string;
};

export type AcalysSquad = {
  id: string;
  name: string;
  members: SquadMember[];
  overrides: SquadOverrides;
  variables: SquadVariable[];
  createdAt: string;
  updatedAt: string;
};

export const DEFAULT_SQUAD_OVERRIDES: SquadOverrides = {
  model: { provider: "openai", model: "", temperature: 1, maxTokens: "" },
  voice: { provider: "acalys", voiceId: "" },
  transcriber: { provider: "deepgram", model: "", language: "en-US" },
};
