import { z } from "zod";
import { isPublicHttpsUrl } from "../../common/security/outbound-http.js";
import { RuntimeServerConfigPatchSchema } from "./runtime-server.schemas.js";
import { patchPartial } from "../../common/validation/zod.js";
import { ArtifactPlanPatchSchema } from "../structured-outputs/structured-output.schemas.js";
import { PUNCTUATION_BOUNDARIES } from "../runtime/speech/chunker.js";
import {
  FORMATTER_NAMES, MAX_REPLACEMENT_PATTERN_LENGTH, MAX_REPLACEMENTS, REGEX_OPTION_TYPES, replacementRegexIssue,
} from "../runtime/speech/format-plan.js";

export const TranscriberConfigSchema = z.object({
  provider: z.enum(["deepgram", "assembly-ai", "whisper", "gladia", "speechmatics"]),
  model: z.string().trim().min(1).max(120),
  language: z.string().trim().min(2).max(35),
}).strict();

export const ModelConfigSchema = z.object({
  provider: z.enum(["openai", "anthropic", "groq", "together", "anyscale", "custom-llm"]),
  model: z.string().trim().min(1).max(160),
  temperature: z.number().finite().min(0).max(2),
  maxTokens: z.number().int().min(1).max(1_000_000).optional(),
  systemPrompt: z.string().max(250_000),
  firstMessage: z.string().max(20_000),
  firstMessageMode: z.enum([
    "assistant-speaks-first",
    "user-speaks-first",
    "assistant-speaks-first-with-model-generated-message",
  ]),
}).strict();

const VOICE_PROVIDERS = [
  "acalys", "vapi", "elevenlabs", "playht", "azure", "cartesia", "deepgram", "openai", "rime", "lmnt",
] as const;

/**
 * One voice, without a fallback plan of its own.
 *
 * A fallback cannot itself carry fallbacks: the plan is a flat ordered list, so nesting would
 * describe a tree with no defined traversal and no way for a customer to reason about what
 * speaks next.
 */
const VoiceChoiceSchema = z.object({
  provider: z.enum(VOICE_PROVIDERS),
  voiceId: z.string().trim().min(1).max(240),
  name: z.string().trim().min(1).max(160),
  model: z.string().trim().min(1).max(160).optional(),
  speed: z.number().finite().min(0.25).max(4).optional(),
  stability: z.number().finite().min(0).max(1).optional(),
  similarityBoost: z.number().finite().min(0).max(1).optional(),
  /**
   * Whether synthesized audio for this voice may be served from the TTS cache. Absent means on,
   * as in Vapi. The runtime also never caches under HIPAA compliance or a privacy-mode member,
   * whatever this says.
   */
  cachingEnabled: z.boolean().optional(),
}).strict();

const ReplacementSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("exact"),
    key: z.string().min(1).max(1_000),
    value: z.string().max(1_000),
    /** Vapi's default: only the first occurrence is replaced. */
    replaceAllEnabled: z.boolean().optional(),
  }).strict(),
  z.object({
    type: z.literal("regex"),
    regex: z.string().min(1).max(MAX_REPLACEMENT_PATTERN_LENGTH),
    value: z.string().max(1_000),
    options: z.array(z.object({ type: z.enum(REGEX_OPTION_TYPES), enabled: z.boolean() }).strict()).max(3).optional(),
  }).strict().superRefine((value, ctx) => {
    // Customer patterns run on a live call, so an unsafe one is never stored at all.
    const issue = replacementRegexIssue(value.regex);
    if (issue) ctx.addIssue({ code: z.ZodIssueCode.custom, message: issue, path: ["regex"] });
  }),
]);

/** How each chunk is rendered for the voice: Vapi's `FormatPlan`. Absent fields take Vapi's defaults. */
export const FormatPlanSchema = z.object({
  enabled: z.boolean().optional(),
  numberToDigitsCutoff: z.number().finite().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  replacements: z.array(ReplacementSchema).max(MAX_REPLACEMENTS).optional(),
  formattersEnabled: z.array(z.enum(FORMATTER_NAMES)).max(FORMATTER_NAMES.length).optional(),
}).strict();

/** Where model output is cut into speakable chunks: Vapi's `ChunkPlan`. Absent fields take Vapi's defaults. */
export const ChunkPlanSchema = z.object({
  enabled: z.boolean().optional(),
  minCharacters: z.number().int().min(1).max(80).optional(),
  punctuationBoundaries: z.array(z.enum(PUNCTUATION_BOUNDARIES)).min(1).max(PUNCTUATION_BOUNDARIES.length).optional(),
  formatPlan: FormatPlanSchema.optional(),
}).strict();

export const VoiceConfigSchema = VoiceChoiceSchema.extend({
  /**
   * How the reply is chunked and formatted before it reaches this voice or any fallback. It belongs
   * to the voice as a whole: a fallback speaks exactly the chunks the primary would have.
   */
  chunkPlan: ChunkPlanSchema.optional(),
  /**
   * Voices to try, in order, when the primary one fails.
   *
   * Without a plan a voice failure ends the Call, which is the behaviour every Assistant has
   * today and stays the default -- silently substituting a voice the customer did not choose
   * would change what their caller hears without being asked.
   *
   * Bounded at four. Each entry costs a caller a further gap of silence while it is tried, and
   * the recovery budget stops the list long before a long one could be exhausted; accepting
   * fifty would let a customer configure something the runtime can never honour.
   */
  fallbackPlan: z.object({
    voices: z.array(VoiceChoiceSchema).min(1).max(4),
  }).strict().optional(),
}).strict();

export const ToolConfigSchema = z.object({
  id: z.string().trim().min(1).max(100).optional(),
  type: z.enum(["endCall", "transferCall", "dtmf", "function", "ghl", "make"]),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(4_000),
  enabled: z.boolean(),
  functionName: z.string().trim().min(1).max(160).optional(),
  destNumber: z.string().trim().min(1).max(80).optional(),
  parameters: z.record(z.string(), z.unknown()).optional(),
}).strict();

export const AnalysisConfigSchema = z.object({
  structuredDataSchema: z.string().max(250_000),
  summaryPrompt: z.string().max(100_000),
  successEvaluationPrompt: z.string().max(100_000),
  successEvaluationRubric: z.enum(["NumericScore", "Checklist", "Descriptive"]),
}).strict();

/**
 * Per-Assistant transcript capture.
 *
 * `enabled: false` is a privacy control, not a formatting one: it stops committed conversation
 * content reaching any durable artifact for as long as this Assistant is the active member.
 * The runtime still reasons over the full conversation -- model execution, handoff logic and
 * variable extraction are unaffected -- which is what makes a Squad able to take a payment
 * through one member without that member's turns being retained.
 *
 * The speaker names are display labels captured at the moment a message is stored, so renaming
 * an Assistant later cannot relabel history.
 */
export const TranscriptPlanSchema = z.object({
  enabled: z.boolean(),
  assistantName: z.string().trim().max(256),
  userName: z.string().trim().max(256),
}).strict();

/** Twilio's answering-machine outcomes, for a carrier detector that reports them. */
export const CARRIER_VOICEMAIL_DETECTION_TYPES = [
  "machine_start", "human", "fax", "unknown", "machine_end_beep", "machine_end_silence", "machine_end_other",
] as const;

const VoicemailDetectionBackoffSchema = z.object({
  /** Seconds after answer before the first classification. */
  startAtSeconds: z.number().min(0).max(60).default(5),
  /** Seconds between classifications. */
  frequencySeconds: z.number().min(2.5).max(60).default(5),
  /** Classifications in all; after the last, an undecided call continues as a conversation. */
  maxRetries: z.number().int().min(1).max(20).default(6),
}).strict();

/**
 * Automatic answering-machine detection.
 *
 * `"off"` (the default) or a plan. `runtime` is Acalys' own detector, which works on any
 * transport: `audio` fuses what the callee says with the audio itself (beeps, greeting length,
 * end-of-greeting silence); `transcript` uses what they say alone. `carrier` asks the carrier to
 * detect, where a transport offers that; none does today, so it is refused at publish.
 *
 * Mutually exclusive with a Voicemail Tool on the same Assistant: two detectors acting on one
 * call compound each other's false positives.
 */
export const VoicemailDetectionSchema = z.union([
  z.literal("off"),
  z.discriminatedUnion("detector", [
    z.object({
      detector: z.literal("runtime"),
      type: z.enum(["audio", "transcript"]).default("audio"),
      /** Longest wait from answer for the recording cue before the message is left anyway. */
      beepMaxWaitSeconds: z.number().min(0).max(60).default(30),
      backoff: VoicemailDetectionBackoffSchema.default({ startAtSeconds: 5, frequencySeconds: 5, maxRetries: 6 }),
    }).strict(),
    z.object({
      detector: z.literal("carrier"),
      beepMaxWaitSeconds: z.number().min(0).max(60).default(30),
      carrier: z.object({
        detectionTypes: z.array(z.enum(CARRIER_VOICEMAIL_DETECTION_TYPES)).min(1).max(7)
          .default(["machine_end_beep", "machine_end_silence"]),
        timeoutSeconds: z.number().min(3).max(59).default(30),
        speechThresholdMs: z.number().int().min(1_000).max(6_000).default(2_400),
        speechEndThresholdMs: z.number().int().min(500).max(5_000).default(1_200),
        silenceTimeoutMs: z.number().int().min(2_000).max(10_000).default(5_000),
      }).strict().default({
        detectionTypes: ["machine_end_beep", "machine_end_silence"],
        timeoutSeconds: 30, speechThresholdMs: 2_400, speechEndThresholdMs: 1_200, silenceTimeoutMs: 5_000,
      }),
    }).strict(),
  ]),
]);

export type VoicemailDetection = z.infer<typeof VoicemailDetectionSchema>;

/**
 * A prerecorded message automatic voicemail detection plays instead of speaking
 * `voicemailMessage`: a WAV or MP3 file at a public HTTPS URL.
 *
 * The runtime worker fetches it when detection starts -- never the API -- and plays it only
 * once it has been fetched safely and decoded. When it cannot be, a non-empty
 * `voicemailMessage` is spoken instead. `sha256` pins the exact recording: a file that changed
 * at the URL is refused rather than left on somebody's voicemail.
 */
export const EndCallPhrasesSchema = z.array(z.string().trim().min(2).max(140)).max(50);

export const VoicemailAudioSchema = z.object({
  url: z.string().trim().min(1).max(2_048)
    .refine(isPublicHttpsUrl, "Provide a public https:// URL without credentials or a fragment."),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, "Provide a lowercase hex SHA-256 digest.").optional(),
}).strict();
export type VoicemailAudio = z.infer<typeof VoicemailAudioSchema>;

export const AdvancedConfigSchema = z.object({
  silenceTimeoutSeconds: z.number().int().min(1).max(3_600),
  maxDurationSeconds: z.number().int().min(1).max(86_400),
  backgroundSound: z.enum(["off", "office", "cafe", "rain"]),
  recordingEnabled: z.boolean(),
  transcriptPlan: TranscriptPlanSchema,
  /**
   * Detailed CUSTOMER Call logging.
   *
   * `false` stops the customer-visible artifact timeline for as long as this Assistant is the
   * active member. It does NOT reduce Acalys' own operational telemetry: a crash, a lost lease
   * or a security violation is recorded regardless, through channels this flag does not reach.
   */
  loggingEnabled: z.boolean(),
  privacyMode: z.boolean(),
  /**
   * Whether a Squad Call's artifact/history read carries the complete cross-Assistant
   * conversation (`true`) or only the final active member's actual context (`false`, the
   * documented default). Round 4D.2: the resolver reads this off the FINAL active member's
   * frozen admitted value, never any other member's, never live storage.
   *
   * Defaulted here rather than on the immutable version-snapshot schema: a live row missing
   * the key (created before this field existed) is legitimately unset, and the documented
   * default is what it must upcast to. A version snapshot's absence is upcast on read instead
   * (`liveAdvancedFromSnapshot`), so its content hash never changes retroactively.
   */
  fullMessageHistoryEnabled: z.boolean().default(false),
  /**
   * What the Assistant leaves on a mailbox when its voicemail Tool runs in `assistant` mode.
   *
   * Empty means "no message authored", which is why that Tool mode is refused at admission
   * until one exists: a Tool that speaks nothing is worse than one that says it cannot run.
   * Rendered strictly at speaking time, so a campaign contact's variables reach it -- and so a
   * hole in it is reported rather than recited onto a recording.
   *
   * Defaulted here, on the LIVE schema only, for the same reason `fullMessageHistoryEnabled`
   * is: a stored draft written before this field existed is legitimately unset.
   */
  voicemailMessage: z.string().max(1_000).default(""),
  /** Defaulted on the LIVE schema only, like `voicemailMessage`. */
  voicemailDetection: VoicemailDetectionSchema.default("off"),
  /** Defaulted on the LIVE schema only, like `voicemailMessage`. */
  voicemailAudio: VoicemailAudioSchema.nullable().default(null),
  /**
   * What the Assistant says as it hangs up, when it ends the Call itself (an End Call Tool).
   * Rendered with the Call's variables. Empty: it hangs up after whatever it last said.
   */
  endCallMessage: z.string().max(1_000).default(""),
  /**
   * Phrases that end the Call once the Assistant has SAID one: matched case-insensitively as a
   * substring of what the caller actually heard, never of text that was generated and cut off.
   */
  endCallPhrases: EndCallPhrasesSchema.default([]),
  serverUrlSecret: z.string().max(8_192),
}).strict();

export const FileBindingSchema = z.object({
  id: z.string().trim().min(1).max(100),
  name: z.string().trim().min(1).max(512),
  size: z.string().trim().min(1).max(80),
}).strict();

/** Settings that mean something only to the provider they were chosen for. */
const PROVIDER_SPECIFIC_VOICE_KEYS = ["model", "stability", "similarityBoost"] as const;

/**
 * Applies a voice patch to a stored voice.
 *
 * Shallow, like every section, with one rule: a patch that switches `provider` drops the previous
 * provider's own settings unless it restates them. A merge alone would carry an OpenAI `model:
 * "tts-1"` onto a Deepgram voice -- a patch body cannot remove a key -- and publishing would then
 * refuse a model the customer never chose for that provider. `speed` and `fallbackPlan` apply to
 * any provider and are kept.
 */
export function mergeVoicePatch<T extends { provider?: string }>(current: T, patch: Partial<T> | undefined): T {
  if (!patch) return current;
  const switching = patch.provider !== undefined && patch.provider !== current.provider;
  const base: Record<string, unknown> = { ...current };
  if (switching) for (const key of PROVIDER_SPECIFIC_VOICE_KEYS) delete base[key];
  return { ...base, ...patch } as T;
}

export const CreateAssistantSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  version: z.string().trim().min(1).max(32).optional(),
  folderId: z.string().trim().min(1).max(100).nullable().optional(),
  transcriber: TranscriberConfigSchema.partial().optional(),
  model: ModelConfigSchema.partial().optional(),
  voice: VoiceConfigSchema.partial().optional(),
  tools: z.array(ToolConfigSchema).max(100).optional(),
  analysis: AnalysisConfigSchema.partial().optional(),
  advanced: patchPartial(AdvancedConfigSchema).optional(),
  /**
   * Optional Assistant-level destination for Acalys PLATFORM webhook events. Empty string
   * clears the override and inherits the organization default.
   *
   * Deliberately NOT `advanced.serverUrl`, which is the reserved Vapi runtime Server URL.
   * Validated with the same public-HTTPS guard the organization destination uses, so an
   * authenticated admin cannot store a loopback/private/credential-bearing destination.
   */
  platformWebhookUrl: z.union([
    z.literal(""),
    z.string().trim().min(1).max(2_048).refine(isPublicHttpsUrl, {
      message: "platformWebhookUrl must be a public HTTPS URL without embedded credentials or a fragment.",
    }),
  ]).optional(),
  /**
   * Runtime Server configuration accepted at creation as well, so the API never advertises
   * a section the create path would silently drop. Any omitted piece takes its default.
   */
  runtimeServer: RuntimeServerConfigPatchSchema.optional(),
  files: z.array(FileBindingSchema).max(500).optional(),
  /**
   * Which structured outputs this Assistant extracts after each of its calls.
   *
   * Versioned Assistant behaviour: a dashboard edit lands in the caller's draft and takes
   * effect on publish, while an API-key edit lands on shared live state like every other API
   * write. `structuredOutputIds` references saved definitions; `structuredOutputs` carries
   * inline ones belonging to this Assistant alone.
   */
  artifactPlan: ArtifactPlanPatchSchema.optional(),
}).strict();

/**
 * Reorder Assistants within one folder.
 *
 * Scoped to a folder because `position` is only meaningful within one -- the index and the
 * advisory lock are both keyed on (organization, folder). `null` is the root listing.
 *
 * The full ordering is sent rather than a move-one-at-a-time sequence, so the new order lands
 * in a single transaction: a partial application would leave the list in an order the user
 * never asked for.
 */
export const ReorderAssistantsSchema = z.object({
  folderId: z.string().trim().min(1).max(100).nullable().default(null),
  // Generous rather than tight: the request must carry EVERY active Assistant in the folder,
  // and nothing caps how many a folder may hold, so a low limit would make a large folder
  // impossible to reorder at all rather than merely slow. Still bounded, because an unbounded
  // array is a request-size and memory concern, and the update itself is one set-based
  // statement rather than one per row.
  assistantIds: z.array(z.string().trim().min(1).max(100)).max(2_000),
}).strict();

export type ReorderAssistantsInput = z.infer<typeof ReorderAssistantsSchema>;

export const PatchAssistantSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  version: z.string().trim().min(1).max(32).optional(),
  folderId: z.string().trim().min(1).max(100).nullable().optional(),
  transcriber: TranscriberConfigSchema.partial().optional(),
  model: ModelConfigSchema.partial().optional(),
  voice: VoiceConfigSchema.partial().optional(),
  tools: z.array(ToolConfigSchema).max(100).optional(),
  analysis: AnalysisConfigSchema.partial().optional(),
  advanced: patchPartial(AdvancedConfigSchema).optional(),
  /**
   * Optional Assistant-level destination for Acalys PLATFORM webhook events. Empty string
   * clears the override and inherits the organization default.
   *
   * Deliberately NOT `advanced.serverUrl`, which is the reserved Vapi runtime Server URL.
   * Validated with the same public-HTTPS guard the organization destination uses, so an
   * authenticated admin cannot store a loopback/private/credential-bearing destination.
   */
  platformWebhookUrl: z.union([
    z.literal(""),
    z.string().trim().min(1).max(2_048).refine(isPublicHttpsUrl, {
      message: "platformWebhookUrl must be a public HTTPS URL without embedded credentials or a fragment.",
    }),
  ]).optional(),
  /**
   * Acalys Runtime Server configuration -- where the FUTURE voice runtime posts live-call
   * runtime messages for this Assistant. Versioned Assistant behaviour, so a PATCH lands in
   * the caller's draft and only takes effect on publish. Deliberately separate from
   * `platformWebhookUrl` above, which routes control-plane events using CURRENT config.
   *
   * Partial: any omitted section keeps its stored value. Header values are write-only and
   * are never echoed back, so omitting a header's value means "keep the stored value".
   */
  runtimeServer: RuntimeServerConfigPatchSchema.optional(),
  files: z.array(FileBindingSchema).max(500).optional(),
  /**
   * Which structured outputs this Assistant extracts after each of its calls.
   *
   * Versioned Assistant behaviour: a dashboard edit lands in the caller's draft and takes
   * effect on publish, while an API-key edit lands on shared live state like every other API
   * write. `structuredOutputIds` references saved definitions; `structuredOutputs` carries
   * inline ones belonging to this Assistant alone.
   */
  artifactPlan: ArtifactPlanPatchSchema.optional(),
}).strict().refine((value) => Object.keys(value).length > 0, { message: "At least one field must be provided." });

export const AssistantListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(2_048).optional(),
  search: z.string().trim().max(200).optional(),
  folderId: z.string().trim().max(100).optional(),
}).strict();

export type CreateAssistantInput = z.infer<typeof CreateAssistantSchema>;
export type PatchAssistantInput = z.infer<typeof PatchAssistantSchema>;
export type AssistantListQuery = z.infer<typeof AssistantListQuerySchema>;
