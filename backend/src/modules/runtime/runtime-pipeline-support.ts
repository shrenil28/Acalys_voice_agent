import { ApiError } from "../../common/errors/api-error.js";
import type { AssistantVersionSnapshot } from "../assistants/assistant-version.schemas.js";
import { EXECUTABLE_TOOL_TYPES } from "./runtime-tools.js";

/**
 * Providers this deployment's adapters can actually drive.
 *
 * Kept beside the check rather than inline in the service so the supported matrix is one
 * readable list, and so admission can be tested without a database.
 */
const EXECUTABLE_TRANSCRIBER_PROVIDERS = new Set(["deepgram"]);
const EXECUTABLE_MODEL_PROVIDERS = new Set(["openai"]);
const EXECUTABLE_VOICE_PROVIDERS = new Set(["acalys", "deepgram", "openai"]);

/**
 * Refuses, at admission, any published version this runtime cannot execute.
 *
 * Admission is the only honest place for this. Every rejection here is a Call that never
 * starts; the same rejection discovered later is a Call that already has a person on it,
 * failing part-way through a sentence.
 *
 * Tools are part of that matrix. This runtime has no tool-execution path yet -- the model
 * adapter refuses a tool call outright -- so an Assistant carrying tools is a version this
 * deployment cannot run. Letting it provision anyway would defer a certain failure to the
 * worst possible moment rather than prevent it.
 */
export function assertExecutablePipeline(snapshot: AssistantVersionSnapshot): void {
  const unsupported: Record<string, string> = {};

  if (!EXECUTABLE_TRANSCRIBER_PROVIDERS.has(snapshot.transcriber.provider)) {
    unsupported.transcriber = snapshot.transcriber.provider;
  }
  if (!EXECUTABLE_MODEL_PROVIDERS.has(snapshot.model.provider)) {
    unsupported.model = snapshot.model.provider;
  }
  if (!EXECUTABLE_VOICE_PROVIDERS.has(snapshot.voice.provider)) {
    unsupported.voice = snapshot.voice.provider;
  }

  // A DISABLED tool is never advertised to the model, so it cannot be called and cannot fail
  // a call. Blocking admission for one would refuse work the runtime can genuinely do.
  const inlineUnsupported = snapshot.tools.filter(
    (tool) => tool.enabled && !EXECUTABLE_TOOL_TYPES.has(tool.type),
  ).length;
  // Only v2 snapshots carry reusable Tool bindings; v1 predates them. Narrowed on the
  // discriminant rather than an optional read, so a future schema version has to state its
  // own answer here instead of silently counting zero. Every reusable Tool is an HTTP
  // function, which this runtime has no execution path for yet.
  const reusableTools = snapshot.schemaVersion === 2 ? snapshot.reusableTools.length : 0;
  const toolCount = inlineUnsupported + reusableTools;
  if (toolCount > 0) unsupported.tools = String(toolCount);

  if (Object.keys(unsupported).length === 0) return;

  throw new ApiError(
    409,
    "RUNTIME_PIPELINE_UNSUPPORTED",
    "The published Assistant version uses capabilities that this runtime deployment cannot execute.",
    // Provider names and a count only. This reaches a Call failure reason, so it carries no
    // prompt text, no tool definitions and nothing else drawn from customer configuration.
    { unsupported },
  );
}
