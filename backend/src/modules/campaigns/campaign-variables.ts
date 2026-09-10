/**
 * How a Campaign's variables become a Call's variables.
 *
 * ## There is no Campaign templating engine
 *
 * That is the whole design. A campaign computes an ordinary `assistantOverrides` object and
 * hands it to ordinary Call admission, which stores it on the Call, which the runtime reads
 * through `readVariableValues` and merges into the `RuntimeVariableBag` as `CALL_INPUT` at
 * `operator` trust -- exactly as it does for a hand-made single Call.
 *
 * So everything the variable system already guarantees keeps holding, for free and without
 * being restated here:
 *
 *     protected SYSTEM namespaces   call, assistant, customer, phoneNumber, transport
 *     provenance                    every write records source, trust and sequence
 *     operation identity            a replayed merge is a no-op
 *     Liquid behaviour              unchanged, because the bag is unchanged
 *     ZDR behaviour                 unchanged, for the same reason
 *     Tool and handoff sharing      one bag per Call, shared as always
 *
 * A campaign-shaped variable path would have had to re-earn every one of those. This module
 * is deliberately small because the interesting work is happening somewhere that already
 * works.
 *
 * ## Precedence
 *
 *     campaign-level overrides   <   per-contact overrides
 *
 * Per-contact wins, deep-merged. That is the useful direction: campaign-level values are the
 * shared setup, and the CSV's columns are what makes each call about a particular person.
 */

import { readVariableValues } from "../runtime/runtime-variable-bag.js";

/** Keys that would reach `Object.prototype` if assigned. Never merged, from either side. */
const POLLUTING_KEYS = new Set(["__proto__", "prototype", "constructor"]);

const MAX_MERGE_DEPTH = 12;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Deep-merge `over` onto `base`.
 *
 * Objects merge key by key; every other type replaces wholesale. An array REPLACES rather
 * than concatenating or index-merging, because a per-contact list is a statement about that
 * contact, and index-wise merging with a campaign default produces a list that was never
 * written by anyone.
 *
 * `undefined` on the right does not erase: it means "not specified here", which is what an
 * absent CSV column means. An explicit `null` does replace, because that is a value the
 * operator wrote.
 *
 * Prototype-mutating keys are dropped rather than rejected. They cannot reach here through
 * the API -- `assertSafeJsonObject` refuses them at the edge -- so anything arriving with one
 * came from storage, where throwing would make an existing campaign undispatchable rather
 * than merely sanitized.
 */
export function deepMergeOverrides(
  base: Record<string, unknown>,
  over: Record<string, unknown>,
  depth = 0,
): Record<string, unknown> {
  if (depth > MAX_MERGE_DEPTH) return { ...base };
  const result: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(base)) {
    if (POLLUTING_KEYS.has(key)) continue;
    result[key] = value;
  }
  for (const [key, value] of Object.entries(over)) {
    if (POLLUTING_KEYS.has(key)) continue;
    if (value === undefined) continue;
    const existing = result[key];
    result[key] = isPlainObject(existing) && isPlainObject(value)
      ? deepMergeOverrides(existing, value, depth + 1)
      : value;
  }
  return result;
}

/**
 * The effective overrides one contact's Call is admitted with.
 *
 * Which side of the campaign is used follows the campaign's TARGET, not what happens to be
 * populated: an assistant campaign uses `assistantOverrides` on both levels, a squad campaign
 * uses `squadOverrides`. Choosing by "whichever is non-empty" would let a stray field on the
 * wrong side silently take effect.
 *
 * The return is always shaped as `assistantOverrides`, because that is the single field
 * ordinary Call admission accepts and stores. A squad campaign's merged `squadOverrides`
 * arrive there too -- the Squad runtime reads its own layers from the frozen Squad universe,
 * and this is the Call-input layer, which is target-agnostic by design.
 */
export function effectiveContactOverrides(input: {
  targetKind: "assistant" | "squad";
  campaignAssistantOverrides: Record<string, unknown>;
  campaignSquadOverrides: Record<string, unknown>;
  contactAssistantOverrides: Record<string, unknown>;
  contactSquadOverrides: Record<string, unknown>;
}): Record<string, unknown> {
  const base = input.targetKind === "squad" ? input.campaignSquadOverrides : input.campaignAssistantOverrides;
  const over = input.targetKind === "squad" ? input.contactSquadOverrides : input.contactAssistantOverrides;
  return deepMergeOverrides(base ?? {}, over ?? {});
}

/**
 * Personalization values derived from the contact record itself.
 *
 * `name` is the one the product actually promises: an operator writes `{{name}}` in a prompt
 * and expects the CSV's name column to fill it. Providing it here rather than making every
 * CSV carry a duplicate `name` variable column keeps that promise without a second source of
 * truth for the same fact.
 *
 * These sit UNDERNEATH explicit overrides, so a contact that really does define its own
 * `name` variable wins over the derived one.
 */
export function contactPersonalizationValues(contact: {
  name?: string | null;
}): Record<string, unknown> {
  return contact.name ? { name: contact.name } : {};
}

/**
 * The complete Call-input overrides for one contact, personalization included.
 *
 * The one function the dispatch path calls. It exists so the ordering -- personalization
 * first, then campaign, then contact -- is stated once and cannot be assembled differently by
 * a second call site.
 */
export function buildCallInputOverrides(input: {
  targetKind: "assistant" | "squad";
  campaignAssistantOverrides: Record<string, unknown>;
  campaignSquadOverrides: Record<string, unknown>;
  contactAssistantOverrides: Record<string, unknown>;
  contactSquadOverrides: Record<string, unknown>;
  contactName?: string | null;
}): Record<string, unknown> {
  const merged = effectiveContactOverrides(input);
  const personalization = contactPersonalizationValues({ name: input.contactName ?? null });
  if (Object.keys(personalization).length === 0) return merged;

  // Only `variableValues` is layered. The rest of an overrides document is configuration --
  // a voice, a first message -- and personalization has nothing to say about it.
  const mergedValues = readVariableValues(merged);
  return {
    ...merged,
    variableValues: deepMergeOverrides(personalization, mergedValues),
  };
}
