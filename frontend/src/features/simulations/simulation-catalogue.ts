/**
 * The fixed catalogue behind the simulation editor: tester personalities, the
 * provider/model lists its advanced settings offer, and the tools a scenario can
 * mock.
 */

import type { SimulationPersonality } from "@/types/acalys-simulation";

export const PERSONALITY_PRESETS: { name: string; behavior: string }[] = [
  {
    name: "Skeptical Sam (Default)",
    behavior:
      'You are a cautious caller who questions everything. You ask "are you sure?" and "how do you know that?" frequently. You\'re wary of scams and occasionally ask to verify that you\'re speaking with a legitimate representative. You want explanations for why things work the way they do. You\'re not hostile, just careful with your information and decisions. You appreciate when agents take time to explain rather than just asserting things.',
  },
  {
    name: "Rushed Riley",
    behavior:
      "You are in a hurry and say so early. You interrupt long explanations, ask for the shortest path to what you need, and get audibly impatient when put on hold. You will hang up if the call drags without progress.",
  },
  {
    name: "Confused Casey",
    behavior:
      "You are unsure what you need and describe your problem vaguely. You mix up details, correct yourself, and need the agent to ask clarifying questions. You respond well to patient, step-by-step guidance.",
  },
  {
    name: "Friendly Fran",
    behavior:
      "You are warm and chatty, happy to answer questions and easily steered. You volunteer extra detail and thank the agent often. Use this personality to check the happy path.",
  },
];

export const MODEL_PROVIDERS = ["OpenAI", "Anthropic", "Google", "Groq"] as const;

export const MODELS_BY_PROVIDER: Record<string, string[]> = {
  OpenAI: ["GPT-4.1", "GPT-4.1 mini", "GPT-4o", "o4-mini"],
  Anthropic: ["Claude Sonnet 4.5", "Claude Opus 4.1", "Claude Haiku 4.5"],
  Google: ["Gemini 2.5 Pro", "Gemini 2.5 Flash"],
  Groq: ["Llama 3.3 70B", "Kimi K2"],
};

/** "Use assistant default" leaves the tested agent's own transcriber in place. */
export const TRANSCRIBER_PROVIDERS = [
  "Use assistant default",
  "Deepgram",
  "AssemblyAI",
  "Gladia",
  "Speechmatics",
] as const;

export const TRANSCRIBER_LANGUAGES = ["en-US", "en-GB", "es-ES", "fr-FR", "de-DE", "hi-IN", "pt-BR"];

export const TRANSCRIBER_MODELS = ["Nova 3", "Nova 2", "Whisper Large v3", "Universal"];

export const VOICE_PROVIDERS = ["11labs", "Acalys", "PlayHT", "Cartesia", "Azure"] as const;

export const VOICE_IDS: Record<string, string[]> = {
  "11labs": ["sarah", "rachel", "adam", "george"],
  Acalys: ["elliot", "harper", "rohan"],
  PlayHT: ["jennifer", "will"],
  Cartesia: ["sonic-english", "sonic-multilingual"],
  Azure: ["en-US-JennyNeural", "en-US-GuyNeural"],
};

/** Tools a scenario can return canned results for. */
export const MOCKABLE_TOOLS = ["Lookup order", "Check availability", "Transfer call", "Send SMS", "End call"];

/** Structured outputs a success criterion can assert on. */
export const EVALUABLE_OUTPUTS: string[] = [];

export function defaultPersonality(): SimulationPersonality {
  const preset = PERSONALITY_PRESETS[0];
  return {
    name: preset.name,
    behavior: preset.behavior,
    startsFirst: "Assistant or squad",
    modelProvider: "OpenAI",
    model: "GPT-4.1",
    transcriberProvider: "Use assistant default",
    transcriberLanguage: "",
    transcriberModel: "",
    voiceProvider: "11labs",
    voiceId: "sarah",
  };
}

export function createSimulation() {
  return {
    id: crypto.randomUUID(),
    scenarioName: "",
    intent: "",
    personality: defaultPersonality(),
    successCriteria: [],
    variables: [],
    toolMocks: [],
    webhookOnStart: false,
    webhookOnEnd: false,
  };
}
