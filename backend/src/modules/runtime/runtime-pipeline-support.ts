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
 * Tools are part of that matrix. Inline Tool types are judged here; reusable Tool versions
 * are resolved at provisioning because this snapshot contains only their frozen identities,
 * not the immutable HTTP contract needed to decide whether this deployment can execute them.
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
  // Reusable Tool bindings are deliberately NOT judged here. This function only sees ids and
  // version modes; whether a binding is an executable HTTP Tool or something with no runtime
  // path depends on the published Tool version behind it. Provisioning resolves them and
  // refuses there, where the api type is actually known.
  if (inlineUnsupported > 0) unsupported.tools = String(inlineUnsupported);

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
