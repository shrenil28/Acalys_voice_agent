import { z } from "zod";
import { RuntimeServerSnapshotSchema } from "./runtime-server.schemas.js";
import {
  AdvancedConfigSchema,
  TranscriptPlanSchema,
  AnalysisConfigSchema,
  FileBindingSchema,
  ModelConfigSchema,
  ToolConfigSchema,
  TranscriberConfigSchema,
  VoiceConfigSchema,
  EndCallPhrasesSchema,
  VoicemailAudioSchema,
  VoicemailDetectionSchema,
  type VoicemailAudio,
  type VoicemailDetection,
} from "./assistant.schemas.js";

export const AssistantReusableToolSnapshotSchema = z.object({
  toolId: z.string().trim().min(1).max(160),
  versionMode: z.enum(["latest", "pinned"]),
  toolVersionId: z.string().trim().min(1).max(160).nullable(),
}).strict().superRefine((value, ctx) => {
  if (value.versionMode === "latest" && value.toolVersionId !== null) {
    ctx.addIssue({ code: "custom", path: ["toolVersionId"], message: "Latest bindings cannot carry a pinned Tool version id." });
  }
  if (value.versionMode === "pinned" && value.toolVersionId === null) {
    ctx.addIssue({ code: "custom", path: ["toolVersionId"], message: "Pinned bindings require a Tool version id." });
  }
});

const AssistantVersionSnapshotBaseSchema = z.object({
  name: z.string().trim().min(1).max(120),
  transcriber: TranscriberConfigSchema,
  model: ModelConfigSchema,
  voice: VoiceConfigSchema,
  tools: z.array(ToolConfigSchema.omit({ id: true })).max(100),
  analysis: AnalysisConfigSchema,
  /**
   * Historical snapshots published before the Runtime Server model existed carry the
   * destination here as `advanced.serverUrl`. Immutable snapshots are never rewritten, so
   * the schema must keep accepting that key or every pre-migration version would become
   * unreadable, undiffable and unrestorable. It is accepted and ignored: the current
   * destination is read from `runtimeServer`, and the legacy value is upcast on read.
   */
  advanced: AdvancedConfigSchema.omit({
    serverUrlSecret: true, transcriptPlan: true, loggingEnabled: true, fullMessageHistoryEnabled: true,
    voicemailMessage: true, voicemailDetection: true, voicemailAudio: true, endCallMessage: true, endCallPhrases: true,
  })
    .extend({
      serverUrl: z.string().max(2_048).optional(),
      /**
       * OPTIONAL, and deliberately without a Zod default.
       *
       * A snapshot's content hash covers exactly the JSON that was published. A default here
       * would inject this key while parsing, change the canonical form, and fail the integrity
       * check on every version published before transcript plans existed. Absent is upcast on
       * read instead -- to enabled, because that is what those Calls actually ran under.
       */
      transcriptPlan: TranscriptPlanSchema.optional(),
      /** Optional and defaultless for the same integrity reason as `transcriptPlan`. */
      loggingEnabled: z.boolean().optional(),
      /**
       * Optional and defaultless for the same integrity reason as `transcriptPlan` and
       * `loggingEnabled` -- a version published before Round 4D.2 carries no opinion, and
       * upcasting it here would rewrite a historical hash. Absent is upcast to `false` on read
       * (`liveAdvancedFromSnapshot`), which is also the documented per-Assistant default: those
       * Calls could not have run any other way, since the field did not exist yet.
       */
      fullMessageHistoryEnabled: z.boolean().optional(),
      /**
       * Optional and defaultless for the same integrity reason as the three above: a version
       * published before Assistants could hold a voicemail message carries no key, and giving
       * it one while parsing would rewrite a historical content hash. Absent upcasts to "",
       * which is exactly what those Calls ran with -- the field did not exist.
       */
      voicemailMessage: z.string().max(1_000).optional(),
      /** Optional and defaultless for the same integrity reason; absent upcasts to "off". */
      voicemailDetection: VoicemailDetectionSchema.optional(),
      /** Optional and defaultless for the same integrity reason; absent upcasts to null. */
      voicemailAudio: VoicemailAudioSchema.nullable().optional(),
      /** Optional and defaultless for the same integrity reason; absent upcasts to "" and []. */
      endCallMessage: z.string().max(1_000).optional(),
      endCallPhrases: EndCallPhrasesSchema.optional(),
    }),
  /**
   * The Runtime Server configuration frozen at publish, plus the credential IDENTITY that
   * was attached. The credential's secret is never copied here: the runtime resolves it
   * live so rotation and revocation stay enforceable for a Call pinned to this version.
   *
   * Optional because snapshots published before this model existed do not carry it, and an
   * immutable snapshot is never rewritten. Absent means "upcast from advanced.serverUrl",
   * which is what keeps every historical version readable, diffable and restorable.
   */
  runtimeServer: RuntimeServerSnapshotSchema.optional(),
  files: z.array(FileBindingSchema).max(500),
});

export const AssistantVersionSnapshotV1Schema = AssistantVersionSnapshotBaseSchema.extend({
  schemaVersion: z.literal(1),
}).strict();

function assertToolsAttachedOnce(
  reusableTools: readonly { toolId: string }[],
  ctx: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  reusableTools.forEach((binding, index) => {
    if (seen.has(binding.toolId)) {
      ctx.addIssue({ code: "custom", path: ["reusableTools", index, "toolId"], message: "A Tool may be attached only once per Assistant version." });
    }
    seen.add(binding.toolId);
  });
}

export const AssistantVersionSnapshotV2Schema = AssistantVersionSnapshotBaseSchema.extend({
  schemaVersion: z.literal(2),
  reusableTools: z.array(AssistantReusableToolSnapshotSchema).max(100),
}).strict().superRefine((value, ctx) => assertToolsAttachedOnce(value.reusableTools, ctx));

/**
 * The Assistant's structured-output plan, frozen at publish.
 *
 * Saved outputs are frozen as IDENTITIES, not as copies: a saved definition is a shared
 * resource with its own revision history, and copying it here would mean an edit to it never
 * reached a published Assistant. Which REVISION of it a given Call runs is pinned at Call
 * admission instead, which is the same "Latest resolves at admission" rule reusable Tools use.
 *
 * Inline outputs are frozen as complete definitions, because there is nothing else to
 * reference: they belong to this Assistant version and to nothing else.
 */
export const AssistantArtifactPlanSnapshotSchema = z.object({
  structuredOutputIds: z.array(z.string().trim().min(1).max(100)).max(50),
  structuredOutputs: z.array(z.record(z.string(), z.unknown())).max(50),
}).strict();

export type AssistantArtifactPlanSnapshot = z.infer<typeof AssistantArtifactPlanSnapshotSchema>;

/**
 * V3 adds the artifact plan, and adds it as a REQUIRED field rather than an optional one.
 *
 * Optional would have been cheaper -- no new schema version, no hash change -- and wrong. An
 * absent optional plan is indistinguishable from an empty one, so publishing a draft that
 * detached every structured output would have been read as "this version says nothing about
 * structured outputs" and preserved the old attachment. Detaching would silently not work.
 *
 * The cost is that the first publish of an existing Assistant after this ships mints a version
 * whose only change is that it now records the plan. That is an honest record of a real change
 * in what the snapshot describes.
 */
export const AssistantVersionSnapshotV3Schema = AssistantVersionSnapshotBaseSchema.extend({
  schemaVersion: z.literal(3),
  reusableTools: z.array(AssistantReusableToolSnapshotSchema).max(100),
  artifactPlan: AssistantArtifactPlanSnapshotSchema,
}).strict().superRefine((value, ctx) => {
  assertToolsAttachedOnce(value.reusableTools, ctx);
  const seen = new Set<string>();
  value.artifactPlan.structuredOutputIds.forEach((id, index) => {
    if (seen.has(id)) {
      ctx.addIssue({
        code: "custom",
        path: ["artifactPlan", "structuredOutputIds", index],
        message: "A structured output may be attached only once per Assistant version.",
      });
    }
    seen.add(id);
  });
});

/**
 * V1 predates reusable first-class Tool bindings, and V2 predates artifact plans. Restoring
 * either therefore PRESERVES the dimension it does not own rather than reading absence as
 * "detach all" -- the same rule in both cases, for the same reason.
 */
export const AssistantVersionSnapshotSchema = z.discriminatedUnion("schemaVersion", [
  AssistantVersionSnapshotV1Schema,
  AssistantVersionSnapshotV2Schema,
  AssistantVersionSnapshotV3Schema,
]);

/** Reusable Tool selections a snapshot owns, or null when it predates them (V1). */
export function snapshotReusableTools(
  snapshot: AssistantVersionSnapshot,
): AssistantReusableToolSnapshot[] | null {
  return snapshot.schemaVersion === 1 ? null : snapshot.reusableTools.map((tool) => ({ ...tool }));
}

/** The artifact plan a snapshot owns, or null when it predates them (V1, V2). */
export function snapshotArtifactPlan(
  snapshot: AssistantVersionSnapshot,
): AssistantArtifactPlanSnapshot | null {
  return snapshot.schemaVersion === 3
    ? {
      structuredOutputIds: [...snapshot.artifactPlan.structuredOutputIds],
      structuredOutputs: snapshot.artifactPlan.structuredOutputs.map((definition) => ({ ...definition })),
    }
    : null;
}

export const CreateAssistantVersionSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(4_000).optional(),
}).strict();

export const PatchAssistantVersionSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(4_000).optional(),
}).strict().refine((value) => Object.keys(value).length > 0, {
  message: "At least one field must be provided.",
});

/**
 * Metadata collected by the normal Dashboard Publish flow. An empty object is intentionally
 * valid: it represents Vapi-style Quick Publish and lets the server apply its stable defaults.
 */
export const PublishAssistantDraftSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(4_000).optional(),
  reviewToken: z.string().min(1).max(1_024).optional(),
}).strict();

export type AssistantReusableToolSnapshot = z.infer<typeof AssistantReusableToolSnapshotSchema>;
export type AssistantVersionSnapshot = z.infer<typeof AssistantVersionSnapshotSchema>;
export type CreateAssistantVersionInput = z.infer<typeof CreateAssistantVersionSchema>;
export type PatchAssistantVersionInput = z.infer<typeof PatchAssistantVersionSchema>;
export type PublishAssistantDraftInput = z.infer<typeof PublishAssistantDraftSchema>;

/**
 * Upcast an immutable snapshot's advanced configuration into a LIVE one.
 *
 * A snapshot published before transcript plans existed carries no `transcriptPlan`, and it
 * never will: its content hash covers exactly the JSON that was published, so rewriting it
 * would break its integrity check. Live configuration, by contrast, must always carry a
 * concrete plan for the editor to render and for publishing to freeze.
 *
 * So the gap is closed HERE, at the one boundary where snapshot content becomes live
 * configuration -- restore, draft-from-version, and publish materialisation. It upcasts to
 * enabled because that is what those versions actually ran under: transcript capture could not
 * be disabled when they were published.
 */
export function liveAdvancedFromSnapshot(
  advanced: AssistantVersionSnapshot["advanced"],
): AssistantVersionSnapshot["advanced"] & {
  transcriptPlan: { enabled: boolean; assistantName: string; userName: string };
  loggingEnabled: boolean;
  fullMessageHistoryEnabled: boolean;
  voicemailMessage: string;
  voicemailDetection: VoicemailDetection;
  voicemailAudio: VoicemailAudio | null;
  endCallMessage: string;
  endCallPhrases: string[];
} {
  return {
    ...advanced,
    voicemailMessage: advanced.voicemailMessage ?? "",
    voicemailDetection: advanced.voicemailDetection ?? "off",
    voicemailAudio: advanced.voicemailAudio ?? null,
    endCallMessage: advanced.endCallMessage ?? "",
    endCallPhrases: advanced.endCallPhrases ?? [],
    transcriptPlan: advanced.transcriptPlan ?? { enabled: true, assistantName: "", userName: "" },
    loggingEnabled: advanced.loggingEnabled ?? true,
    // Upcast to the documented default, never to `true`: unlike transcript/logging, a Call run
    // before this field existed genuinely ran in final-context mode -- there was no other mode.
    fullMessageHistoryEnabled: advanced.fullMessageHistoryEnabled ?? false,
  };
}
