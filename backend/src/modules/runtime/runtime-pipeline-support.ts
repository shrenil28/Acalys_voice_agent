import { ApiError } from "../../common/errors/api-error.js";
import { providerIsExecutable, type ProviderKind } from "../provider-catalog/provider-registry.js";
import type { AssistantVersionSnapshot } from "../assistants/assistant-version.schemas.js";
import { EXECUTABLE_TOOL_TYPES } from "./runtime-tools.js";

/**
 * Providers this deployment's adapters can actually drive.
 *
 * Read from `provider-registry.ts` rather than restated here. This file used to hold its own
 * three private sets, which made the deployment's real capability invisible to the catalogue
 * API -- a customer could configure any of 27 advertised providers and first discover at
 * admission that only three could run. Both facts now come from one declaration, so the
 * catalogue cannot advertise what admission will refuse.
 *
 * Still a pure function of the snapshot, so admission remains testable without a database.
 */
function isExecutable(providerKey: string, kind: ProviderKind): boolean {
  return providerIsExecutable(providerKey, kind);
}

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
export function executablePipelineIssues(snapshot: AssistantVersionSnapshot): Record<string, string> {
  const unsupported: Record<string, string> = {};

  if (!isExecutable(snapshot.transcriber.provider, "transcriber")) {
    unsupported.transcriber = snapshot.transcriber.provider;
  }
  if (!isExecutable(snapshot.model.provider, "model")) {
    unsupported.model = snapshot.model.provider;
  }
  if (!isExecutable(snapshot.voice.provider, "voice")) {
    unsupported.voice = snapshot.voice.provider;
  }

  /**
   * Fallback voices are judged here too, not only the primary.
   *
   * A fallback is reached exactly when the primary has already failed -- the worst possible
   * moment to discover this deployment has no adapter for it. Refusing at admission turns that
   * into a Call that never starts, with a reason naming the provider, which is the same trade
   * the primary check makes.
   */
  const unsupportedFallbacks = (snapshot.voice.fallbackPlan?.voices ?? [])
    .map((fallback) => fallback.provider)
    .filter((provider) => !isExecutable(provider, "voice"));
  if (unsupportedFallbacks.length > 0) {
    unsupported.voiceFallback = [...new Set(unsupportedFallbacks)].sort().join(",");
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
  return unsupported;
}

/** The single-version contract admission and provisioning rely on, on top of the issue list above. */
export function assertExecutablePipeline(snapshot: AssistantVersionSnapshot): void {
  const unsupported = executablePipelineIssues(snapshot);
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

/**
 * Refuses, at admission, a Squad whose reachable members this runtime cannot execute.
 *
 * The entry version is not enough. A handoff can reach any member -- saved, inline, or in an inline
 * Squad -- and a member on a provider this deployment has no adapter for fails at the worst moment:
 * mid-call, right after the caller was told they are being connected. Judged together so one
 * refusal names every offending member, not the first found.
 */
export function assertExecutableMembers(
  members: ReadonlyArray<{ readonly memberName: string; readonly snapshot: AssistantVersionSnapshot }>,
): void {
  const offending: Record<string, Record<string, string>> = {};
  for (const member of members) {
    const unsupported = executablePipelineIssues(member.snapshot);
    if (Object.keys(unsupported).length > 0) offending[member.memberName] = unsupported;
  }
  if (Object.keys(offending).length === 0) return;
  throw new ApiError(
    409,
    "RUNTIME_PIPELINE_UNSUPPORTED",
    "A Squad member this Call can reach uses capabilities that this runtime deployment cannot execute.",
    // Member names and provider names only, exactly like the single-version refusal.
    { members: offending },
  );
}
