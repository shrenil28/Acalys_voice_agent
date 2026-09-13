import type {
  AdvancedConfigStored,
  AnalysisConfig,
  ModelConfig,
  TranscriberConfig,
  VoiceConfig,
} from "../../common/db/schema.js";

export const DEFAULT_TRANSCRIBER: TranscriberConfig = {
  provider: "deepgram",
  // Deepgram's model id, not the display label "Nova 3". The runtime adapter happened to turn the
  // label into this id, but a label is not an id: "Flux General English" would become
  // `flux-general-english`, which Deepgram does not have. New Assistants start from the real id.
  model: "nova-3",
  language: "en-US",
};

export const DEFAULT_MODEL: ModelConfig = {
  provider: "openai",
  model: "gpt-4o",
  temperature: 0.7,
  firstMessageMode: "assistant-speaks-first",
  firstMessage: "Hello, how can I help you today?",
  systemPrompt: "You are a helpful voice assistant built on Acalys AI.",
};

export const DEFAULT_VOICE: VoiceConfig = {
  provider: "acalys",
  voiceId: "elliot-acalys-001",
  name: "Elliot",
};

export const DEFAULT_ANALYSIS: AnalysisConfig = {
  structuredDataSchema: "{}",
  summaryPrompt: "Summarize call outcome.",
  successEvaluationPrompt: "Did the call succeed?",
  successEvaluationRubric: "Checklist",
};

export const DEFAULT_ADVANCED: AdvancedConfigStored = {
  silenceTimeoutSeconds: 30,
  maxDurationSeconds: 600,
  backgroundSound: "off",
  recordingEnabled: true,
  transcriptPlan: { enabled: true, assistantName: "", userName: "" },
  loggingEnabled: true,
  privacyMode: false,
  fullMessageHistoryEnabled: false,
};

export const DEFAULT_TOOL = {
  type: "endCall" as const,
  name: "End Call",
  description: "Ends the call",
  enabled: true,
};
