import type { AssistantVersionSnapshot } from "../../assistants/assistant-version.schemas.js";
import type { RuntimeVariableSource, RuntimeVariableTrust } from "../runtime-variable-bag.js";

/**
 * The contracts for ONE canonical effective-member resolution.
 *
 * Deliberately pure and database-free. Every input is already-frozen admitted state by the time
 * it reaches here, so this file has no way to reach live configuration even by mistake -- which
 * is the property that makes "a Call runs the configuration it was admitted with" checkable
 * rather than aspirational.
 */

/**
 * Which layer a value came from.
 *
 * Ordered by Acalys precedence, LOWEST first. The order is the precedence -- there is no second
 * place where it is written down, and no rank number to drift out of sync with it.
 */
export const OVERRIDE_LAYERS = [
  /** The admitted Assistant version snapshot. Always present. */
  "base",
  /** `Squad.membersOverrides` -- squad-wide DEFAULTS in Acalys, applied beneath member overrides. */
  "squadDefaults",
  /** `members[n].assistantOverrides` -- this member's own customisation. */
  "member",
  /** A handoff destination's `squadOverrides`, where one applied to this visit. */
  "destination",
] as const;

export type OverrideLayer = (typeof OVERRIDE_LAYERS)[number];

/**
 * ACALYS PRECEDENCE: most specific wins.
 *
 * ```
 * base  <  squadDefaults  <  member  <  destination
 * ```
 *
 * This is a deliberate DIVERGENCE from Vapi, recorded rather than accidental. Vapi's published
 * prose describes `membersOverrides` as a global override applied AFTER member overrides, i.e.
 * global-wins. Acalys does not adopt that: "global beats specific" inverts the precedence every
 * operator already reasons with (CSS, environment, Kubernetes, Terraform), and Vapi's own pages
 * disagree even on the field's name (`memberOverrides` on /squads, `membersOverrides` on
 * /squads/handoff). The CAPABILITY is matched; the conflict rule is ours.
 *
 * | Aspect                              | Classification |
 * |-------------------------------------|----------------|
 * | Squad-wide / per-member / per-destination overrides exist | Vapi-compatible concept |
 * | Most-specific-wins conflict precedence | **ACALYS_POLICY** |
 */
export const OVERRIDE_PRECEDENCE: readonly OverrideLayer[] = OVERRIDE_LAYERS;

/** An override layer as it is stored: schemaless JSON, never trusted to have a shape. */
export type OverrideDocument = Record<string, unknown>;

export type ResolveEffectiveMemberInput = {
  /** The frozen admitted Assistant version. */
  readonly base: AssistantVersionSnapshot;
  /** `Squad.membersOverrides`. */
  readonly squadDefaults?: OverrideDocument | null;
  /** `members[n].assistantOverrides`. */
  readonly memberOverrides?: OverrideDocument | null;
  /** The destination's `squadOverrides` for the visit that reached this member, if any. */
  readonly destinationOverrides?: OverrideDocument | null;
};

/**
 * How one field combines across layers. Named per field, never inferred from its runtime type.
 *
 * A single generic deep merge is exactly what this exists to prevent: `tools:append` must
 * accumulate, `voice` must merge key-by-key, `name` must replace wholesale, and `variableValues`
 * must not be merged at all. A generic merge gets three of those four wrong while looking
 * perfectly reasonable.
 */
export type MergeSemantic =
  /** The whole value is replaced by the highest layer that stated one. */
  | "replace"
  /** Stated keys replace; unstated keys inherit. One level, not recursive. */
  | "shallow-merge"
  /** Every layer's entries accumulate, lowest precedence first. Nothing is overridden. */
  | "append"
  /** Kept as ordered layers with provenance, never flattened. See `variableValues`. */
  | "layered"
  /** Recognised, deliberately NOT applied by this resolver. Carried out as `deferred`. */
  | "deferred";

/**
 * Why a stated override key was not applied.
 *
 * Every one of these is REPORTED rather than silently dropped. A field an operator set and the
 * runtime ignored is the single most misleading outcome an override system can produce -- it is
 * the defect the Squad parity ledger recorded against `assistantOverrides` in the first place,
 * where values were stored, carried through frozen resolution, and read by nothing.
 */
export type OverrideRejectionReason =
  /** Not a field Acalys models. Unknown to the schema, so applying it would invent behaviour. */
  | "unknown_field"
  /** Modelled, but this resolver does not own it yet. The reason names where it lands. */
  | "deferred_to_later_phase"
  /** The stated value does not match the field's shape, so applying it would corrupt the config. */
  | "invalid_shape"
  /** A secret-bearing field. Never resolved in a pure, loggable value. See `secrets` below. */
  | "secret_bearing";

export type OverrideRejection = {
  readonly layer: OverrideLayer;
  readonly field: string;
  readonly reason: OverrideRejectionReason;
  /** Safe to log: names the field and the reason, never the value. */
  readonly detail: string;
};

/** Which layer won a field, for observability that never carries the value itself. */
export type FieldProvenance = {
  readonly field: string;
  /** Lowest-to-highest layers that contributed. `base` alone means nothing overrode it. */
  readonly contributors: readonly OverrideLayer[];
};

/**
 * One variable layer, kept SEPARATE rather than merged.
 *
 * Precedence and trust are independent, and flattening these into one object would destroy the
 * distinction. `RuntimeVariableBag` enforces trust at write time and applies equal-trust layers
 * in order, so the resolver's job is to preserve the ORDER and the PROVENANCE and to leave the
 * enforcement where it already lives.
 *
 * `trust` here is a property of WHERE the value came from, never of which layer won. A
 * destination override does not become more trustworthy by sitting at the top of the precedence
 * list; it is operator-authored configuration exactly as the squad-wide layer is.
 */
export type EffectiveVariableLayer = {
  readonly layer: OverrideLayer;
  readonly source: RuntimeVariableSource;
  readonly trust: RuntimeVariableTrust;
  readonly values: Record<string, unknown>;
};

export type EffectiveMemberConfig = {
  /** The resolved configuration, in the shape the runtime already consumes. */
  readonly snapshot: AssistantVersionSnapshot;
  /** Ordered, lowest precedence first. NOT merged -- see `EffectiveVariableLayer`. */
  readonly variableLayers: readonly EffectiveVariableLayer[];
  /** Which layers contributed to which fields. Field names only; never values. */
  readonly provenance: readonly FieldProvenance[];
  /** Stated keys that were not applied, and why. Never silently empty. */
  readonly rejected: readonly OverrideRejection[];
};
