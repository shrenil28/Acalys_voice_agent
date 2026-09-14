import type { ReferenceField } from "./reference-fields.generated.js";

/**
 * Where every field of the reference inventory lives in Acalys -- configuration design rule 1.
 *
 * Each inventory field is classified exactly once:
 * - `implemented`: it has a home in the Acalys shape today, at `home` (resolved against the real
 *   schemas by the field-coverage test, so a home cannot be invented);
 * - `deferred`: it gets a home in a named round, with the reason it is not here yet;
 * - `excluded`: it deliberately has no Acalys home, with the reason.
 *
 * Deliberately NOT a catch-all. Schema rules name every schema they cover, so a schema added to the
 * reference spec later is unclassified and fails the test; and a schema with field-level mappings
 * has no schema rule behind it, so a new field on an implemented schema fails too. The only way to
 * make the test pass is to decide where the new field lives.
 */

export const COVERAGE_ROUNDS = ["M2-import", "M4", "M5", "M6", "M7a", "M7b", "M7c", "M7d", "M7e", "M7f", "M11"] as const;
export type CoverageRound = (typeof COVERAGE_ROUNDS)[number];

export type FieldCoverage =
  | { readonly status: "implemented"; readonly home: string; readonly note?: string }
  | { readonly status: "deferred"; readonly round: CoverageRound; readonly home: string; readonly reason: string }
  | { readonly status: "excluded"; readonly reason: string };

const implemented = (home: string, note?: string): FieldCoverage =>
  ({ status: "implemented", home, ...(note === undefined ? {} : { note }) });
const deferred = (round: CoverageRound, home: string, reason: string): FieldCoverage => ({ status: "deferred", round, home, reason });
const excluded = (reason: string): FieldCoverage => ({ status: "excluded", reason });

const LANDS_WITH_ADAPTER = "Model settings land with the adapter round that sends them (owner decision).";
const DEEPGRAM_OPTIONS = "Deepgram recognition options land with the per-provider transcriber schema and the adapter that sends them.";
const VOICE_SETTINGS = "Provider-specific voice settings land with the voice adapter round that sends them.";
const ONE_CHUNK_PLAN = "One chunk plan belongs to the voice as a whole; a fallback speaks exactly the primary's chunks.";

/** Field-level classification for the schemas Acalys implements. Every field of these schemas is listed. */
const FIELD_COVERAGE: Readonly<Record<string, FieldCoverage>> = {
  // --- OpenAI model (the executable model provider) ---
  "OpenAIModel.provider": implemented("model.provider"),
  "OpenAIModel.model": implemented("model.model"),
  "OpenAIModel.temperature": implemented("model.temperature"),
  "OpenAIModel.maxTokens": implemented("model.maxTokens"),
  "OpenAIModel.messages": implemented("model.systemPrompt", "Renamed: the system message is `systemPrompt` and the opening line is `firstMessage` (rename table)."),
  "OpenAIModel.tools": implemented("snapshot.tools"),
  "OpenAIModel.toolIds": implemented("snapshot.reusableTools"),
  "OpenAIModel.knowledgeBase": implemented("snapshot.files", "Knowledge sources are the Assistant's Files, attached at the snapshot rather than inside the model section."),
  "OpenAIModel.toolRefs": deferred("M2-import", "snapshot.reusableTools", "Tool references by name are converted to reusable Tool selections by the import converter."),
  "OpenAIModel.speaker": deferred("M11", "model.speaker", "GPT-Live speaker configuration lands with realtime speech-to-speech."),
  "OpenAIModel.reasoner": deferred("M11", "model.reasoner", "GPT-Live reasoner configuration lands with realtime speech-to-speech."),
  "OpenAIModel.fallbackModels": deferred("M5", "model.fallbackModels", "Model fallback is the fallbacks round."),
  "OpenAIModel.toolStrictCompatibilityMode": deferred("M7a", "model.toolStrictCompatibilityMode", LANDS_WITH_ADAPTER),
  "OpenAIModel.promptCacheRetention": deferred("M7a", "model.promptCacheRetention", LANDS_WITH_ADAPTER),
  "OpenAIModel.promptCacheKey": deferred("M7a", "model.promptCacheKey", LANDS_WITH_ADAPTER),
  "OpenAIModel.reasoningEffort": deferred("M7a", "model.reasoningEffort", LANDS_WITH_ADAPTER),
  "OpenAIModel.emotionRecognitionEnabled": deferred("M4", "model.emotionRecognitionEnabled", "Needs emotion signals from the speech pipeline."),
  "OpenAIModel.numFastTurns": deferred("M4", "model.numFastTurns", "Fast-turn model selection belongs to the turn-taking pipeline."),

  // --- Deepgram transcriber (the executable transcriber provider) ---
  "DeepgramTranscriber.provider": implemented("transcriber.provider"),
  "DeepgramTranscriber.model": implemented("transcriber.model"),
  "DeepgramTranscriber.language": implemented("transcriber.language"),
  "DeepgramTranscriber.smartFormat": deferred("M7d", "transcriber.smartFormat", DEEPGRAM_OPTIONS),
  "DeepgramTranscriber.mipOptOut": deferred("M7d", "transcriber.mipOptOut", DEEPGRAM_OPTIONS),
  "DeepgramTranscriber.numerals": deferred("M7d", "transcriber.numerals", DEEPGRAM_OPTIONS),
  "DeepgramTranscriber.profanityFilter": deferred("M7d", "transcriber.profanityFilter", DEEPGRAM_OPTIONS),
  "DeepgramTranscriber.redaction": deferred("M7d", "transcriber.redaction", DEEPGRAM_OPTIONS),
  "DeepgramTranscriber.confidenceThreshold": deferred("M7d", "transcriber.confidenceThreshold", DEEPGRAM_OPTIONS),
  "DeepgramTranscriber.languages": deferred("M7d", "transcriber.languages", DEEPGRAM_OPTIONS),
  "DeepgramTranscriber.keywords": deferred("M7d", "transcriber.keywords", DEEPGRAM_OPTIONS),
  "DeepgramTranscriber.keyterm": deferred("M7d", "transcriber.keyterm", DEEPGRAM_OPTIONS),
  "DeepgramTranscriber.eotThreshold": deferred("M4", "transcriber.eotThreshold", "End-of-turn configuration belongs to the endpointing engine."),
  "DeepgramTranscriber.eotTimeoutMs": deferred("M4", "transcriber.eotTimeoutMs", "End-of-turn configuration belongs to the endpointing engine."),
  "DeepgramTranscriber.endpointing": deferred("M4", "transcriber.endpointing", "End-of-turn configuration belongs to the endpointing engine."),
  "DeepgramTranscriber.fallbackPlan": deferred("M5", "transcriber.fallbackPlan", "Transcriber fallback is the fallbacks round."),

  // --- Executable voices ---
  ...voiceFields("OpenAIVoice", "voice", ["cachingEnabled", "provider", "voiceId", "model", "speed", "chunkPlan", "fallbackPlan"], { instructions: "M7e" }),
  ...voiceFields("DeepgramVoice", "voice", ["cachingEnabled", "provider", "voiceId", "model", "chunkPlan", "fallbackPlan"], { mipOptOut: "M7e" }),
  ...voiceFields("ElevenLabsVoice", "voice", ["cachingEnabled", "provider", "voiceId", "stability", "similarityBoost", "speed", "model", "chunkPlan", "fallbackPlan"], {
    style: "M7e", useSpeakerBoost: "M7e", optimizeStreamingLatency: "M7e", enableSsmlParsing: "M7e", autoMode: "M7e", language: "M7e", pronunciationDictionaryLocators: "M7e",
  }),
  ...voiceFields("FallbackOpenAIVoice", "voice.fallbackPlan.voices[]", ["cachingEnabled", "provider", "voiceId", "model", "speed"], { instructions: "M7e" }),
  ...voiceFields("FallbackDeepgramVoice", "voice.fallbackPlan.voices[]", ["cachingEnabled", "provider", "voiceId", "model"], { mipOptOut: "M7e" }),
  ...voiceFields("FallbackElevenLabsVoice", "voice.fallbackPlan.voices[]", ["cachingEnabled", "provider", "voiceId", "stability", "similarityBoost", "speed", "model"], {
    style: "M7e", useSpeakerBoost: "M7e", optimizeStreamingLatency: "M7e", enableSsmlParsing: "M7e", autoMode: "M7e", language: "M7e", pronunciationDictionaryLocators: "M7e",
  }),
  "FallbackOpenAIVoice.chunkPlan": implemented("voice.chunkPlan", ONE_CHUNK_PLAN),
  "FallbackDeepgramVoice.chunkPlan": implemented("voice.chunkPlan", ONE_CHUNK_PLAN),
  "FallbackElevenLabsVoice.chunkPlan": implemented("voice.chunkPlan", ONE_CHUNK_PLAN),

  // --- Pre-speech layer (M3C) ---
  "FallbackPlan.voices": implemented("voice.fallbackPlan.voices"),
  "ChunkPlan.enabled": implemented("voice.chunkPlan.enabled"),
  "ChunkPlan.minCharacters": implemented("voice.chunkPlan.minCharacters"),
  "ChunkPlan.punctuationBoundaries": implemented("voice.chunkPlan.punctuationBoundaries"),
  "ChunkPlan.formatPlan": implemented("voice.chunkPlan.formatPlan"),
  "FormatPlan.enabled": implemented("voice.chunkPlan.formatPlan.enabled"),
  "FormatPlan.numberToDigitsCutoff": implemented("voice.chunkPlan.formatPlan.numberToDigitsCutoff"),
  "FormatPlan.replacements": implemented("voice.chunkPlan.formatPlan.replacements"),
  "FormatPlan.formattersEnabled": implemented("voice.chunkPlan.formatPlan.formattersEnabled"),
  "ExactReplacement.type": implemented("voice.chunkPlan.formatPlan.replacements[].type"),
  "ExactReplacement.replaceAllEnabled": implemented("voice.chunkPlan.formatPlan.replacements[].replaceAllEnabled"),
  "ExactReplacement.key": implemented("voice.chunkPlan.formatPlan.replacements[].key"),
  "ExactReplacement.value": implemented("voice.chunkPlan.formatPlan.replacements[].value"),
  "RegexReplacement.type": implemented("voice.chunkPlan.formatPlan.replacements[].type"),
  "RegexReplacement.regex": implemented("voice.chunkPlan.formatPlan.replacements[].regex"),
  "RegexReplacement.options": implemented("voice.chunkPlan.formatPlan.replacements[].options"),
  "RegexReplacement.value": implemented("voice.chunkPlan.formatPlan.replacements[].value"),
};

function voiceFields(
  schema: string,
  prefix: string,
  implementedFields: readonly string[],
  deferredFields: Readonly<Record<string, CoverageRound>>,
): Record<string, FieldCoverage> {
  const out: Record<string, FieldCoverage> = {};
  for (const field of implementedFields) out[`${schema}.${field}`] = implemented(`${prefix}.${field}`);
  for (const [field, round] of Object.entries(deferredFields)) out[`${schema}.${field}`] = deferred(round, `${prefix}.${field}`, VOICE_SETTINGS);
  return out;
}

/** The schemas whose fields are classified one by one above. No schema rule applies to them. */
export const FIELD_LEVEL_SCHEMAS: ReadonlySet<string> = new Set(Object.keys(FIELD_COVERAGE).map((key) => key.split(".")[0]!));

/**
 * Provider credential DTOs for providers that accept an organization key today. Their identity
 * fields are implemented; any provider-specific setting is non-secret provider configuration,
 * which the registry declares per provider (none are declared yet).
 */
export const CREDENTIAL_SCHEMAS_IMPLEMENTED: readonly string[] = [
  "CreateOpenAICredentialDTO", "CreateDeepgramCredentialDTO", "CreateElevenLabsCredentialDTO", "CreateCartesiaCredentialDTO",
  "CreateAssemblyAICredentialDTO", "CreateGoogleCredentialDTO", "CreateAnthropicCredentialDTO", "CreateGroqCredentialDTO",
  "CreateMistralCredentialDTO", "CreateOpenRouterCredentialDTO",
];

function credentialField(field: string): FieldCoverage {
  if (field === "provider") return implemented("credential.providerKey", "Renamed: `provider` is `providerKey` (rename table).");
  if (field === "apiKey") return implemented("credential.apiKey");
  if (field === "name") return implemented("credential.name");
  return deferred("M6", "credential.providerConfig", "Provider-specific non-secret credential settings are declared per provider in the BYOK round.");
}

type SchemaRule = { readonly schemas: readonly string[]; readonly classify: (field: string) => FieldCoverage };

const MANAGED_REFERENCE = "The reference platform's own managed offering is not a provider in Acalys: managed Acalys variants are catalogue entries of existing providers, and the dashboard offers only real provider voices (owner decision).";

/** Every schema not classified field by field, named explicitly. */
export const SCHEMA_RULES: readonly SchemaRule[] = [
  { schemas: ["VapiModel", "VapiTranscriber", "VapiVoice", "FallbackVapiVoice", "VapiPronunciationDictionaryLocator"], classify: () => excluded(MANAGED_REFERENCE) },
  {
    schemas: ["AnyscaleModel", "CerebrasModel", "DeepInfraModel", "DeepSeekModel", "GroqModel", "InflectionAIModel", "MinimaxLLMModel", "OpenRouterModel", "PerplexityAIModel", "TogetherAIModel", "XaiModel"],
    classify: (field) => deferred("M7a", `model.${field}`, "OpenAI-compatible model provider breadth."),
  },
  {
    schemas: ["AnthropicModel", "AnthropicThinkingConfig", "AnthropicBedrockModel", "GoogleModel"],
    classify: (field) => deferred("M7b", `model.${field}`, "First-party SDK model providers (Anthropic, Bedrock, Gemini)."),
  },
  { schemas: ["CustomLLMModel"], classify: (field) => deferred("M7c", `model.${field}`, "The custom-LLM server contract.") },
  {
    schemas: ["GoogleRealtimeConfig", "GeminiMultimodalLiveSpeechConfig", "GeminiMultimodalLiveVoiceConfig", "GeminiMultimodalLivePrebuiltVoiceConfig", "OpenAISpeaker", "OpenAIReasoner"],
    classify: (field) => deferred("M11", `model.${field}`, "Realtime speech-to-speech configuration."),
  },
  {
    schemas: [
      "FallbackTranscriberPlan", "FallbackAssemblyAITranscriber", "FallbackAzureSpeechTranscriber", "FallbackCustomTranscriber",
      "FallbackDeepgramTranscriber", "FallbackElevenLabsTranscriber", "FallbackGladiaTranscriber", "FallbackGoogleTranscriber",
      "FallbackTalkscriberTranscriber", "FallbackSpeechmaticsTranscriber", "FallbackOpenAITranscriber", "FallbackCartesiaTranscriber",
      "FallbackSonioxTranscriber", "FallbackXaiTranscriber",
    ],
    classify: (field) => deferred("M5", `transcriber.fallbackPlan.${field}`, "Transcriber fallback is the fallbacks round."),
  },
  {
    schemas: [
      "AssemblyAITranscriber", "GladiaCustomVocabularyConfigDTO", "AzureSpeechTranscriber", "ElevenLabsTranscriber", "GladiaTranscriber",
      "GoogleTranscriber", "SpeechmaticsTranscriber", "TalkscriberTranscriber", "OpenAITranscriber", "CartesiaTranscriber",
      "SonioxTranscriber", "XaiTranscriber",
    ],
    classify: (field) => deferred("M7d", `transcriber.${field}`, "Transcriber provider breadth."),
  },
  {
    schemas: ["CustomTranscriber", "Server", "BackoffPlan", "CustomVoice", "FallbackCustomVoice"],
    classify: (field) => deferred("M7f", `server.${field}`, "Custom transcriber and custom voice contracts, and the server shape they share."),
  },
  {
    schemas: [
      "AzureVoice", "FallbackAzureVoice", "FallbackCartesiaVoice", "CartesiaExperimentalControls", "CartesiaGenerationConfig",
      "CartesiaGenerationConfigExperimental", "FallbackHumeVoice", "ElevenLabsPronunciationDictionaryLocator", "FallbackLMNTVoice",
      "FallbackPlayHTVoice", "FallbackWellSaidVoice", "FallbackRimeAIVoice", "FallbackSmallestAIVoice", "FallbackTavusVoice",
      "FallbackNeuphonicVoice", "FallbackSesameVoice", "FallbackInworldVoice", "FallbackXaiVoice", "FallbackMicrosoftVoice",
      "CartesiaVoice", "HumeVoice", "LMNTVoice", "NeuphonicVoice", "PlayHTVoice", "WellSaidVoice", "RimeAIVoice", "SmallestAIVoice",
      "TavusVoice", "SesameVoice", "InworldVoice", "MinimaxVoice", "XaiVoice", "MicrosoftVoice",
    ],
    classify: (field) => deferred("M7e", `voice.${field}`, "Voice provider breadth and provider-specific voice settings."),
  },
  {
    schemas: [
      "StartSpeakingPlan", "VapiSmartEndpointingPlan", "LivekitSmartEndpointingPlan", "CustomEndpointingModelSmartEndpointingPlan",
      "AssistantCustomEndpointingRule", "CustomerCustomEndpointingRule", "BothCustomEndpointingRule", "TranscriptionEndpointingPlan",
      "StopSpeakingPlan", "BackgroundSpeechDenoisingPlan", "SmartDenoisingPlan", "FourierDenoisingPlan",
    ],
    classify: (field) => deferred("M4", `speechPipeline.${field}`, "The endpointing, interruption and denoising engine."),
  },
  { schemas: CREDENTIAL_SCHEMAS_IMPLEMENTED, classify: credentialField },
  {
    schemas: [
      "CreateAnthropicBedrockCredentialDTO", "CreateAnyscaleCredentialDTO", "CreateAzureCredentialDTO", "CreateAzureOpenAICredentialDTO",
      "CreateCustomLLMCredentialDTO", "CreateDeepInfraCredentialDTO", "CreateDeepSeekCredentialDTO", "CreateGladiaCredentialDTO",
      "CreateLmntCredentialDTO", "CreatePerplexityAICredentialDTO", "CreatePlayHTCredentialDTO", "CreateRimeAICredentialDTO",
      "CreateRunpodCredentialDTO", "CreateSmallestAICredentialDTO", "CreateTavusCredentialDTO", "CreateTogetherAICredentialDTO",
      "CreateXAiCredentialDTO", "CreateMinimaxCredentialDTO", "CreateCerebrasCredentialDTO", "CreateHumeCredentialDTO",
      "CreateInflectionAICredentialDTO", "CreateMicrosoftCredentialDTO", "CreateNeuphonicCredentialDTO", "CreateWellSaidCredentialDTO",
      "CreateSonioxCredentialDTO", "CreateSpeechmaticsCredentialDTO", "CreateCustomCredentialDTO", "CreateInworldCredentialDTO",
      "AWSIAMCredentialsAuthenticationPlan", "AWSStsAuthenticationPlan", "OAuth2AuthenticationPlan", "HMACAuthenticationPlan",
      "BearerAuthenticationPlan", "PublicKeyEncryptionPlan", "SpkiPemPublicKeyConfig",
    ],
    classify: (field) => deferred("M6", `credential.${field}`, "Credentials for providers without an organization key yet, and custom authentication and encryption plans."),
  },
  {
    schemas: ["AzureBlobStorageBucketPlan"],
    classify: () => excluded("Storage bucket configuration belongs to the storage domain, not the model layer."),
  },
];

const RULE_BY_SCHEMA = new Map<string, SchemaRule>();
for (const rule of SCHEMA_RULES) for (const schema of rule.schemas) RULE_BY_SCHEMA.set(schema, rule);

/** The classification of one inventory field, or null when nobody has decided where it lives. */
export function coverageFor(entry: Pick<ReferenceField, "schema" | "field">): FieldCoverage | null {
  const explicit = FIELD_COVERAGE[`${entry.schema}.${entry.field}`];
  if (explicit) return explicit;
  if (FIELD_LEVEL_SCHEMAS.has(entry.schema)) return null;
  return RULE_BY_SCHEMA.get(entry.schema)?.classify(entry.field) ?? null;
}

/** Exposed for the staleness checks: every explicit key must still name an inventory field. */
export const EXPLICIT_COVERAGE_KEYS: readonly string[] = Object.keys(FIELD_COVERAGE);
