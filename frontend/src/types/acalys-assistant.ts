export type ConfigCardSection = "transcriber" | "model" | "voice";

export type TranscriberProvider = "deepgram" | "assembly-ai" | "whisper" | "gladia" | "speechmatics";

export type TranscriberConfig = {
  provider: TranscriberProvider;
  model: string;
  language: string;
};

export type ModelProvider = "openai" | "anthropic" | "groq" | "together" | "anyscale" | "custom-llm";

export type ModelConfig = {
  provider: ModelProvider;
  model: string;
  temperature: number;
  maxTokens?: number;
  systemPrompt: string;
  firstMessage: string;
  firstMessageMode: "assistant-speaks-first" | "user-speaks-first" | "assistant-speaks-first-with-model-generated-message";
};

export type VoiceProvider = "acalys" | "vapi" | "elevenlabs" | "playht" | "azure" | "cartesia" | "deepgram" | "openai" | "rime" | "lmnt";

export type VoiceReplacement =
  | { type: "exact"; key: string; value: string; replaceAllEnabled?: boolean }
  | { type: "regex"; regex: string; value: string; options?: { type: "ignore-case" | "whole-word" | "multi-line"; enabled: boolean }[] };

export type VoiceChunkPlan = {
  enabled?: boolean;
  minCharacters?: number;
  punctuationBoundaries?: string[];
  formatPlan?: {
    enabled?: boolean;
    numberToDigitsCutoff?: number;
    replacements?: VoiceReplacement[];
    formattersEnabled?: string[];
  };
};

export type VoiceConfig = {
  provider: VoiceProvider;
  voiceId: string;
  name: string;
  model?: string;
  speed?: number;
  stability?: number;
  similarityBoost?: number;
  /** Whether synthesized audio may be served from the TTS cache (server default: true). */
  cachingEnabled?: boolean;
  /**
   * How model output is chunked and formatted before this voice speaks it (server-owned, optional).
   * Typed so the fail-closed persistence allowlist keeps a configured plan rather than dropping it.
   */
  chunkPlan?: VoiceChunkPlan;
  /**
   * Voices to try, in order, when the primary one fails (server-owned, optional, at most four).
   *
   * Absent from this type before, so the fail-closed persistence allowlist dropped a configured
   * plan from the browser cache as an unknown field.
   */
  fallbackPlan?: { voices: Omit<VoiceConfig, "fallbackPlan" | "chunkPlan">[] };
};

export type ToolType = "endCall" | "transferCall" | "dtmf" | "function" | "ghl" | "make";

export type ToolConfig = {
  id: string;
  type: ToolType;
  name: string;
  description: string;
  enabled: boolean;
  functionName?: string;
  destNumber?: string;
  parameters?: Record<string, unknown>;
};

export type AnalysisConfig = {
  structuredDataSchema: string;
  summaryPrompt: string;
  successEvaluationPrompt: string;
  successEvaluationRubric: "NumericScore" | "Checklist" | "Descriptive";
};

/**
 * Per-Assistant transcript capture.
 *
 * `enabled: false` is a privacy control: nothing this Assistant says or hears reaches a
 * durable transcript for as long as it is the active member of a Squad. The conversation is
 * still fully available to the model, so disabling it changes what is retained, never what
 * the Assistant can do.
 */
export type TranscriptPlan = {
  enabled: boolean;
  assistantName: string;
  userName: string;
};

export type AdvancedConfig = {
  silenceTimeoutSeconds: number;
  maxDurationSeconds: number;
  backgroundSound: "off" | "office" | "cafe" | "rain";
  recordingEnabled: boolean;
  transcriptPlan: TranscriptPlan;
  /**
   * Detailed customer Call logging.
   *
   * Disabling it stops this Assistant's portion of the customer-visible Call timeline. It does
   * not reduce Acalys' own operational monitoring.
   */
  loggingEnabled: boolean;
  privacyMode: boolean;
  /**
   * Whether a Call records the full message history, owned and defaulted (false) by the server.
   *
   * It was missing here, so the fail-closed persistence allowlist treated the server's value as
   * an unknown field and dropped it from the browser cache on every load.
   */
  fullMessageHistoryEnabled: boolean;
  /**
   * What this Assistant leaves on a mailbox when a voicemail Tool runs in "assistant" mode.
   *
   * Empty means none authored, and such a Tool is refused when the Call is admitted rather
   * than left to reach a mailbox and record silence.
   */
  voicemailMessage: string;
  /** Automatic answering-machine detection on answered outbound phone Calls. */
  voicemailDetection?: VoicemailDetection;
  /** A prerecorded WAV or MP3 that detection plays instead of speaking `voicemailMessage`. */
  voicemailAudio?: VoicemailAudio | null;
  /** Spoken as the Assistant hangs up, when it ends the Call itself. */
  endCallMessage?: string;
  /** Phrases that end the Call once the Assistant has said one. */
  endCallPhrases?: string[];
  serverUrlSecret: string;
};

export type VoicemailBackoff = { startAtSeconds?: number; frequencySeconds?: number; maxRetries?: number };

/** Mirrors the server's `VoicemailDetectionSchema`: `"off"`, Acalys' runtime detector, or an imported carrier plan. */
export type VoicemailDetection =
  | "off"
  | { detector: "runtime"; type?: "audio" | "transcript"; beepMaxWaitSeconds?: number; backoff?: VoicemailBackoff }
  | {
    detector: "carrier";
    beepMaxWaitSeconds?: number;
    carrier: {
      detectionTypes?: string[];
      timeoutSeconds?: number;
      speechThresholdMs?: number;
      speechEndThresholdMs?: number;
      silenceTimeoutMs?: number;
    };
  };

export type VoicemailAudio = { url: string; sha256?: string };

export type AssistantCallLog = {
  id: string;
  assistantId: string;
  timestamp: string;
  duration: string;
  cost: string;
  status: "ended" | "in-progress" | "failed";
  endedReason: string;
  transcript: { role: "user" | "assistant" | "system"; content: string; time: string }[];
};

export type AcalysAssistant = {
  id: string;
  name: string;
  version: string;
  orgId: string;
  folderId?: string | null;
  createdAt: string;
  updatedAt: string;
  transcriber: TranscriberConfig;
  model: ModelConfig;
  voice: VoiceConfig;
  tools: ToolConfig[];
  analysis: AnalysisConfig;
  advanced: AdvancedConfig;
  /**
   * Assistant-level destination for Acalys PLATFORM webhook events; empty inherits the
   * organization default. Distinct from advanced.serverUrl, the Vapi runtime Server URL.
   */
  platformWebhookUrl: string;
  files: { id: string; name: string; size: string }[];
};
