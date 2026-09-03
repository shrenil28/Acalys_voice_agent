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
 * Two TIERS, and the tier is what decides a conflict.
 *
 * ```
 * base  <  member tier  <  squad-global tier          <-- global wins
 * ```
 *
 * This matches Vapi's published contract: `members[n].assistantOverrides` is applied first, and
 * `membersOverrides` is then applied globally on top, so the squad-wide layer wins on overlap.
 * It is also what Acalys already ships and tests for `variableValues`, so it is parity and
 * continuity at once rather than a trade between them.
 *
 * It is deliberately NOT "most specific wins". An earlier draft of this resolver used that rule
 * (`553e20d`) and it was wrong twice over: it broke the public contract, and the security
 * argument offered for it conflated PRECEDENCE with TRUST. Those are independent. Which of two
 * operator-authored layers wins a key says nothing about what either value is worth; provenance
 * and `RuntimeVariableBag` carry the security property, and they carry it identically whichever
 * layer wins. See `docs/SQUAD_PARITY_LEDGER.md`.
 */
export const OVERRIDE_TIERS = ["base", "member", "squadGlobal"] as const;
export type OverrideTier = (typeof OVERRIDE_TIERS)[number];

/**
 * The individual layers, in APPLICATION order, lowest first.
 *
 * Two of these are "more local" siblings within a tier rather than a tier of their own. A
 * destination override does not outrank the tier it belongs to -- it refines it:
 *
 * ```
 *   member tier        memberOverrides          members[n].assistantOverrides
 *                      destinationAssistant     a destination's assistantOverrides
 *
 *   squadGlobal tier   squadMembersOverrides    the Squad's saved membersOverrides
 *                      destinationSquad         a destination's squadOverrides
 * ```
 *
 * Vapi states that a Squad destination's `squadOverrides` maps onto the destination Squad's
 * squad-level `membersOverrides`, which is exactly why it belongs in the global tier and not
 * above it.
 */
export const OVERRIDE_LAYERS = [
  "base",
  "memberOverrides",
  "destinationAssistant",
  "squadMembersOverrides",
  "destinationSquad",
] as const;

export type OverrideLayer = (typeof OVERRIDE_LAYERS)[number];

/** The single home of the precedence rule. The resolver walks this array and nothing else. */
export const OVERRIDE_PRECEDENCE: readonly OverrideLayer[] = OVERRIDE_LAYERS;

export const LAYER_TIER: Readonly<Record<OverrideLayer, OverrideTier>> = {
  base: "base",
  memberOverrides: "member",
  destinationAssistant: "member",
  squadMembersOverrides: "squadGlobal",
  destinationSquad: "squadGlobal",
};

/** An override layer as it is stored: schemaless JSON, never trusted to have a shape. */
export type OverrideDocument = Record<string, unknown>;

/**
 * How this member was reached, because the destination SURFACE differs by destination kind.
 *
 * Modelled as a discriminated union rather than a bag of optional documents, so a caller cannot
 * express "an Assistant destination that also carries squadOverrides". Vapi treats these as
 * different surfaces: an Assistant destination carries `assistantOverrides`, a Squad destination
 * carries `squadOverrides`. A universal four-link chain would quietly invent a combination the
 * contract does not define.
 */
export type MemberArrival =
  /** An ordinary member of the Squad the Call is already in. No destination layer applies. */
  | { readonly kind: "squad-member" }
  /** Reached through a destination naming an Assistant. Refines the MEMBER tier. */
  | { readonly kind: "assistant-destination"; readonly assistantOverrides?: OverrideDocument | null }
  /** Reached by entering a Squad. Refines the SQUAD-GLOBAL tier. */
  | { readonly kind: "squad-destination"; readonly squadOverrides?: OverrideDocument | null };

export type ResolveEffectiveMemberInput = {
  /** The frozen admitted Assistant version for the member being resolved. */
  readonly base: AssistantVersionSnapshot;
  /** `members[n].assistantOverrides` for this member, within whichever Squad owns it. */
  readonly memberOverrides?: OverrideDocument | null;
  /** The owning Squad's saved `membersOverrides`. For an entered Squad, that Squad's own. */
  readonly squadMembersOverrides?: OverrideDocument | null;
  /** How the member was reached. Defaults to an ordinary squad member. */
  readonly arrival?: MemberArrival;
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
  /** Recognised, deliberately NOT applied by this resolver. Carried out as a rejection. */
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
  | "unknown_field"
  | "deferred_to_later_phase"
  | "invalid_shape"
  | "secret_bearing";

export type OverrideRejection = {
  readonly layer: OverrideLayer;
  readonly field: string;
  readonly reason: OverrideRejectionReason;
  /** Safe to log: names the field and the reason, never the value. */
  readonly detail: string;
};

/** Which layers contributed to a field, for observability that never carries the value itself. */
export type FieldProvenance = {
  readonly field: string;
  /** Lowest-to-highest. `base` alone means nothing overrode it. */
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
 * `trust` is a property of WHERE a value came from, never of which layer won. The squad-global
 * tier does not become more trustworthy by winning, and the member tier does not become less so
 * by losing; both are operator-authored configuration.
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
  /** Stated keys that were not applied, and why. */
  readonly rejected: readonly OverrideRejection[];
};
