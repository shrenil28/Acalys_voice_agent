import type { MergeSemantic } from "./override-contracts.js";

/**
 * The per-field merge policy registry.
 *
 * ONE table, named field by field. Nothing here is inferred from a value's runtime type, and
 * there is deliberately no fallback that deep-merges an unrecognised key: a field nobody has
 * classified is REJECTED and reported, never quietly applied with whichever semantic happened to
 * look reasonable.
 *
 * Classification of each entry against the reference:
 *
 *   VERIFIED  -- Vapi publishes the field on its override schemas (see docs/SQUAD_PARITY_LEDGER.md,
 *                retrieved 27-28 August 2026). Note this verifies the field EXISTS; Vapi does not
 *                publish per-field MERGE semantics for any of them.
 *   ACALYS    -- the merge semantic itself, which is ours in every case, because the reference
 *                does not state one. Chosen from Acalys' own configuration shape.
 *   DEFERRED  -- modelled, deliberately not owned by this phase, with the destination named.
 */

export type FieldPolicy = {
  readonly semantic: MergeSemantic;
  /** Where a deferred field is actually resolved, so the rejection can say so. */
  readonly deferredTo?: string;
};

/**
 * `tools:append` is the one ADDITIVE key, and it is additive across every layer rather than
 * most-specific-wins.
 *
 * That is not an exception to the precedence rule so much as a different question: appending is
 * not a conflict, so there is nothing for precedence to resolve. A squad-wide append and a
 * member append both apply, lowest precedence first, which is what makes "every member gets the
 * escalation tool, and billing also gets the refund tool" expressible at all.
 */
export const TOOLS_APPEND_KEY = "tools:append";

export const FIELD_POLICIES: Readonly<Record<string, FieldPolicy>> = {
  // --- scalars and whole-value replacements ------------------------------------------------
  /** VERIFIED field; ACALYS semantic. A display name has no parts to merge. */
  name: { semantic: "replace" },

  // --- configuration sections: stated keys win, unstated keys inherit ----------------------
  /**
   * VERIFIED fields; ACALYS semantic, and SHALLOW on purpose.
   *
   * One level, not recursive: these sections are flat records of scalars in Acalys, so a
   * recursive merge would only differ from a shallow one by reaching into values that are
   * supposed to be replaced wholesale. Overriding `voice.provider` without `voice.voiceId`
   * is a caller error the shape check catches, not something to half-apply.
   */
  transcriber: { semantic: "shallow-merge" },
  model: { semantic: "shallow-merge" },
  voice: { semantic: "shallow-merge" },
  analysis: { semantic: "shallow-merge" },
  /**
   * Acalys' `advanced` carries what Vapi splits across `artifactPlan` and several loose fields:
   * `recordingEnabled`, `transcriptPlan`, `loggingEnabled`, `fullMessageHistoryEnabled`,
   * `privacyMode`, the timeouts and `backgroundSound`. Shallow-merged so a layer can change
   * recording without restating the transcript plan.
   */
  advanced: { semantic: "shallow-merge" },

  // --- additive ----------------------------------------------------------------------------
  /** VERIFIED field, and the ONE Vapi override key whose additive semantic IS published. */
  [TOOLS_APPEND_KEY]: { semantic: "append" },

  // --- layered, never flattened -------------------------------------------------------------
  /**
   * VERIFIED field; ACALYS semantic. Kept as ordered layers so trust provenance survives --
   * see `EffectiveVariableLayer`. Flattening these would be the security defect, not a
   * simplification.
   */
  variableValues: { semantic: "layered" },

  // --- recognised, deliberately not owned here ----------------------------------------------
  /**
   * Replacing the whole tool set (as opposed to appending) is coherent but interacts with
   * reusable Tool bindings and the executable-tool-set guard, which live outside this resolver.
   */
  tools: { semantic: "deferred", deferredTo: "C.6 runtime tool consumers" },
  /**
   * Secret-bearing. `server`/`runtimeServer` carry a credential identity, and the credential's
   * secret is resolved live through the credential boundary precisely so rotation and
   * revocation stay enforceable. A pure resolver must never hold one.
   */
  server: { semantic: "deferred", deferredTo: "C.7 secret handling" },
  runtimeServer: { semantic: "deferred", deferredTo: "C.7 secret handling" },
  credentials: { semantic: "deferred", deferredTo: "C.7 secret handling" },
  credentialIds: { semantic: "deferred", deferredTo: "C.7 secret handling" },
  /**
   * VERIFIED Vapi fields with no Acalys representation yet. Recognised so an operator who sets
   * one is TOLD it is not applied, rather than discovering it silently did nothing -- which is
   * exactly the defect the parity ledger recorded against `assistantOverrides`.
   */
  firstMessage: { semantic: "deferred", deferredTo: "C.6; Acalys models this inside model" },
  firstMessageMode: { semantic: "deferred", deferredTo: "C.6; Acalys models this inside model" },
  hooks: { semantic: "deferred", deferredTo: "no Acalys representation yet" },
  metadata: { semantic: "deferred", deferredTo: "no Acalys representation yet" },
  clientMessages: { semantic: "deferred", deferredTo: "no Acalys representation yet" },
  serverMessages: { semantic: "deferred", deferredTo: "no Acalys representation yet" },
  compliancePlan: { semantic: "deferred", deferredTo: "no Acalys representation yet" },
  analysisPlan: { semantic: "deferred", deferredTo: "Acalys models this as analysis" },
  artifactPlan: { semantic: "deferred", deferredTo: "Acalys models this inside advanced" },
  monitorPlan: { semantic: "deferred", deferredTo: "no Acalys representation yet" },
  startSpeakingPlan: { semantic: "deferred", deferredTo: "no Acalys representation yet" },
  stopSpeakingPlan: { semantic: "deferred", deferredTo: "no Acalys representation yet" },
  keypadInputPlan: { semantic: "deferred", deferredTo: "no Acalys representation yet" },
  voicemailDetection: { semantic: "deferred", deferredTo: "no Acalys representation yet" },
  voicemailMessage: { semantic: "deferred", deferredTo: "no Acalys representation yet" },
  endCallMessage: { semantic: "deferred", deferredTo: "no Acalys representation yet" },
  endCallPhrases: { semantic: "deferred", deferredTo: "no Acalys representation yet" },
  observabilityPlan: { semantic: "deferred", deferredTo: "no Acalys representation yet" },
  transportConfigurations: { semantic: "deferred", deferredTo: "no Acalys representation yet" },
  backgroundSpeechDenoisingPlan: { semantic: "deferred", deferredTo: "no Acalys representation yet" },
  modelOutputInMessagesEnabled: { semantic: "deferred", deferredTo: "no Acalys representation yet" },
  firstMessageInterruptionsEnabled: { semantic: "deferred", deferredTo: "no Acalys representation yet" },
  maxDurationSeconds: { semantic: "deferred", deferredTo: "C.6; Acalys models this inside advanced" },
  backgroundSound: { semantic: "deferred", deferredTo: "C.6; Acalys models this inside advanced" },
} as const;

/** The fields whose rejection is specifically a SECRET concern, for a precise reason code. */
export const SECRET_BEARING_FIELDS: ReadonlySet<string> = new Set([
  "server", "runtimeServer", "credentials", "credentialIds",
]);

export function policyFor(field: string): FieldPolicy | undefined {
  return Object.prototype.hasOwnProperty.call(FIELD_POLICIES, field)
    ? FIELD_POLICIES[field]
    : undefined;
}

const POLLUTING_KEYS: ReadonlySet<string> = new Set(["__proto__", "prototype", "constructor"]);

/** A plain object: not null, not an array. Says nothing about its contents. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Whether a prototype-pollution key appears ANYWHERE beneath this value.
 *
 * Recursive, and the whole value is refused when one is found -- matching
 * `RuntimeSquadResolutionService`, which rejects an entire transient Assistant on the same
 * grounds rather than sanitising it. Consistency matters more than convenience here: two
 * different answers to "what does the runtime do with a polluting key" is how one of them ends
 * up being the wrong one.
 *
 * A shallow check would not do. `{ voice: { voiceId: { __proto__: ... } } }` passes a top-level
 * scan and is exactly the shape that reaches an assignment.
 */
export function containsPollutingKey(value: unknown, depth = 0): boolean {
  if (depth > 20) return true;
  if (Array.isArray(value)) return value.some((entry) => containsPollutingKey(entry, depth + 1));
  if (value === null || typeof value !== "object") return false;
  return Object.keys(value).some(
    (key) => POLLUTING_KEYS.has(key) || containsPollutingKey((value as Record<string, unknown>)[key], depth + 1),
  );
}

/**
 * Apply one layer's stated keys over an accumulated section.
 *
 * `undefined` and an absent key both mean INHERIT. `null` means CLEAR, and is the only way a
 * higher layer can remove a value a lower one set.
 *
 * **ACALYS_POLICY.** Vapi publishes no null/reset semantic for override fields, so this is our
 * decision rather than matched behaviour. It is recorded here because the alternative --
 * treating `null` as "unset, therefore inherit" -- makes clearing a value impossible to express,
 * and an operator who writes `null` expecting a reset would silently keep the old value.
 */
export function shallowMergeSection(
  accumulated: Record<string, unknown>,
  stated: Record<string, unknown>,
): Record<string, unknown> {
  const output: Record<string, unknown> = { ...accumulated };
  for (const [key, value] of Object.entries(stated)) {
    if (POLLUTING_KEYS.has(key)) continue;
    if (value === undefined) continue;
    if (value === null) {
      delete output[key];
      continue;
    }
    output[key] = value;
  }
  return output;
}
