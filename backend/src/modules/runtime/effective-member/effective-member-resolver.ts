import { AssistantVersionSnapshotSchema, type AssistantVersionSnapshot } from "../../assistants/assistant-version.schemas.js";
import { ToolConfigSchema } from "../../assistants/assistant.schemas.js";
import {
  FIELD_POLICIES,
  SECRET_BEARING_FIELDS,
  TOOLS_APPEND_KEY,
  containsPollutingKey,
  isPlainRecord,
  policyFor,
  shallowMergeSection,
} from "./merge-policies.js";
import {
  LAYER_TIER,
  OVERRIDE_PRECEDENCE,
  type EffectiveMemberConfig,
  type EffectiveVariableLayer,
  type FieldProvenance,
  type OverrideDocument,
  type OverrideLayer,
  type MemberArrival,
  type OverrideRejection,
  type ResolveEffectiveMemberInput,
} from "./override-contracts.js";

/**
 * THE canonical effective-member resolution. One precedence engine, many focused policies.
 *
 * Pure: no database, no clock, no I/O, no mutation of its inputs. Given the same admitted state
 * it returns the same answer, which is what lets every runtime consumer share one result instead
 * of each re-deriving configuration with its own quietly different rules.
 *
 * This function ORCHESTRATES. It does not know how a voice merges or what `tools:append` means;
 * those live in `merge-policies.ts`, one named decision per field. Keeping it that way is the
 * point -- the alternative is the 2,000-line resolver with a nested conditional per field, where
 * nobody can answer "what happens to `voice` when two layers set it" without reading all of it.
 */

const AppendedToolSchema = ToolConfigSchema.omit({ id: true });

/** The sections this resolver reconstructs the snapshot from, in a stable order. */
const SECTION_FIELDS = ["transcriber", "model", "voice", "analysis", "advanced"] as const;

export function resolveEffectiveSquadMember(input: ResolveEffectiveMemberInput): EffectiveMemberConfig {
  const arrival: MemberArrival = input.arrival ?? { kind: "squad-member" };
  /**
   * Built by LAYER, then walked in `OVERRIDE_PRECEDENCE` order below. A destination contributes
   * to the tier it refines -- an Assistant destination to the member tier, a Squad destination to
   * the squad-global tier -- so the global tier still wins whichever way the member was reached.
   */
  const layers: ReadonlyArray<{ layer: OverrideLayer; document: OverrideDocument }> = [
    { layer: "memberOverrides" as const, document: asDocument(input.memberOverrides) },
    {
      layer: "destinationAssistant" as const,
      document: arrival.kind === "assistant-destination" ? asDocument(arrival.assistantOverrides) : {},
    },
    { layer: "squadMembersOverrides" as const, document: asDocument(input.squadMembersOverrides) },
    {
      layer: "destinationSquad" as const,
      document: arrival.kind === "squad-destination" ? asDocument(arrival.squadOverrides) : {},
    },
  ];

  const rejected: OverrideRejection[] = [];
  const contributors = new Map<string, OverrideLayer[]>();
  const noteContributor = (field: string, layer: OverrideLayer) => {
    const existing = contributors.get(field);
    if (existing) existing.push(layer);
    else contributors.set(field, ["base", layer]);
  };

  // Every section starts as the admitted base. Nothing is lost when no layer states anything.
  const sections: Record<string, Record<string, unknown>> = {};
  for (const field of SECTION_FIELDS) {
    sections[field] = { ...(input.base[field] as Record<string, unknown>) };
  }
  let name = input.base.name;
  const appendedTools: Array<Record<string, unknown>> = [];
  const variableLayers: EffectiveVariableLayer[] = [];

  /**
   * Layers are walked in PRECEDENCE order, lowest first, so the last writer of a field wins.
   * The order comes from `OVERRIDE_PRECEDENCE` rather than from the order of this array, so the
   * precedence rule has exactly one home.
   */
  const ordered = [...layers].sort(
    (left, right) => OVERRIDE_PRECEDENCE.indexOf(left.layer) - OVERRIDE_PRECEDENCE.indexOf(right.layer),
  );

  for (const { layer, document } of ordered) {
    for (const [field, value] of Object.entries(document)) {
      /**
       * Refused whole, before any policy runs.
       *
       * A polluting key anywhere beneath a stated value disqualifies the entire value, the same
       * way `RuntimeSquadResolutionService` refuses a whole transient Assistant. Sanitising and
       * applying the remainder would mean deciding, per field, which half of a hostile document
       * to trust.
       */
      if (containsPollutingKey(value)) {
        rejected.push({
          layer,
          field,
          reason: "invalid_shape",
          detail: `"${field}" contains a prototype-polluting key and was refused in full.`,
        });
        continue;
      }

      const policy = policyFor(field);
      if (!policy) {
        rejected.push({
          layer,
          field,
          reason: "unknown_field",
          detail: `"${field}" is not a field Acalys resolves; it was stored but not applied.`,
        });
        continue;
      }

      if (policy.semantic === "deferred") {
        rejected.push({
          layer,
          field,
          reason: SECRET_BEARING_FIELDS.has(field) ? "secret_bearing" : "deferred_to_later_phase",
          detail: `"${field}" is recognised but not applied here: ${policy.deferredTo ?? "deferred"}.`,
        });
        continue;
      }

      if (policy.semantic === "replace") {
        if (field !== "name") continue;
        if (typeof value !== "string" || value.trim().length === 0) {
          rejected.push({ layer, field, reason: "invalid_shape", detail: `"${field}" must be a non-empty string.` });
          continue;
        }
        name = value;
        noteContributor(field, layer);
        continue;
      }

      if (policy.semantic === "shallow-merge") {
        if (!isPlainRecord(value)) {
          rejected.push({ layer, field, reason: "invalid_shape", detail: `"${field}" must be an object.` });
          continue;
        }
        sections[field] = shallowMergeSection(sections[field]!, value);
        noteContributor(field, layer);
        continue;
      }

      if (policy.semantic === "append") {
        if (!Array.isArray(value)) {
          rejected.push({ layer, field, reason: "invalid_shape", detail: `"${field}" must be an array.` });
          continue;
        }
        /**
         * Each entry is validated INDIVIDUALLY, and an invalid one is dropped rather than
         * discarding the whole layer: a single malformed tool must not silently remove the
         * valid tools stated beside it, and it must not pass unchecked into a model request.
         */
        let accepted = 0;
        for (const candidate of value) {
          const parsed = AppendedToolSchema.safeParse(candidate);
          if (!parsed.success) continue;
          appendedTools.push(parsed.data as unknown as Record<string, unknown>);
          accepted += 1;
        }
        if (accepted < value.length) {
          rejected.push({
            layer,
            field,
            reason: "invalid_shape",
            detail: `${value.length - accepted} of ${value.length} appended tool(s) did not match the Tool shape.`,
          });
        }
        if (accepted > 0) noteContributor(field, layer);
        continue;
      }

      if (policy.semantic === "layered") {
        if (!isPlainRecord(value)) {
          rejected.push({ layer, field, reason: "invalid_shape", detail: `"${field}" must be an object.` });
          continue;
        }
        /**
         * Trust comes from the KIND of source, never from precedence position.
         *
         * All three layers are operator-authored configuration, so all three carry `operator`.
         * A destination override does not become more trustworthy by sitting highest, and a
         * squad-wide default does not become less so by sitting lowest. Precedence is expressed
         * by ORDER in this list, which `RuntimeVariableBag` applies at equal trust; the bag
         * remains the only place trust is enforced.
         */
        variableLayers.push({
          layer,
          source: LAYER_TIER[layer] === "member" ? "MEMBER_OVERRIDE" : "SQUAD_OVERRIDE",
          trust: "operator",
          values: { ...value },
        });
        noteContributor(field, layer);
        continue;
      }
    }
  }

  const tools = [...input.base.tools, ...appendedTools] as AssistantVersionSnapshot["tools"];
  if (appendedTools.length > 0) {
    const existing = contributors.get(TOOLS_APPEND_KEY);
    if (existing) contributors.set("tools", existing);
  }

  /**
   * Re-parsed through the SAME schema a published version must satisfy.
   *
   * An override that produced a configuration the Assistant schema would have rejected must not
   * become runnable merely because it arrived through a different door. If this throws, the
   * merged result was not a valid Assistant, and running it would mean executing something
   * nothing ever validated.
   */
  const snapshot = AssistantVersionSnapshotSchema.parse({
    ...input.base,
    name,
    ...Object.fromEntries(SECTION_FIELDS.map((field) => [field, sections[field]])),
    tools,
  });

  const provenance: FieldProvenance[] = [...contributors.entries()]
    .map(([field, chain]) => ({ field, contributors: chain as readonly OverrideLayer[] }))
    .sort((left, right) => left.field.localeCompare(right.field));

  return { snapshot, variableLayers, provenance, rejected };
}

function asDocument(value: OverrideDocument | null | undefined): OverrideDocument {
  return isPlainRecord(value) ? value : {};
}

/** Re-exported so a consumer can check a field's policy without importing the registry. */
export { FIELD_POLICIES, policyFor };
