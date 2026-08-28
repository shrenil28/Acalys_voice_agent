/**
 * Which effective `fullMessageHistoryEnabled` governs a Squad Call's artifact.
 *
 * DELIBERATELY UNRESOLVED, and deliberately not callable.
 *
 * Current Vapi documentation establishes the two MODES -- false uses the final context, true
 * preserves history across handoffs -- and it establishes that a Squad carries member
 * `assistantOverrides` followed by a Squad-wide `membersOverrides`. What no currently available
 * material establishes is the question a runtime actually has to answer: when members of one
 * Call disagree, whose value decides the artifact?
 *
 * A stub returning the documented default would be the tempting shape, and it is the wrong one.
 * `false` is a real, plausible answer, so later code reading it would have no way to tell a
 * researched decision from a placeholder -- and a Call whose members each set the flag
 * deliberately would silently get none of them honoured. Round 4D.1 therefore ships the seam
 * unusable rather than usably wrong: the structural selectors are fully implemented and fully
 * tested, and the only thing still blocked is which of them a real Squad Call should choose.
 *
 * See docs/superpowers/specs/2026-08-29-round-4d-artifact-history-design.md, "Open decision".
 */

/**
 * The inputs the real precedence rule will need.
 *
 * Declared now so resolving the question later is a change to one function body rather than a
 * plumbing exercise across the runtime: entry member, final member, any member, or a Call-level
 * resolution are all expressible from these.
 */
export type FullMessageHistoryInputs = {
  /** The value on the ADMITTED entry member's frozen snapshot, if it carried one. */
  readonly entryMemberValue: boolean | undefined;
  /** Per-member values in the order the Call actually visited them, entry member first. */
  readonly visitedMemberValues: readonly (boolean | undefined)[];
  /** A Squad-wide override, if the admitted resolution carried one. */
  readonly squadOverrideValue: boolean | undefined;
};

/**
 * Thrown rather than returning a plausible answer.
 *
 * A distinct type so a caller that genuinely wants to handle "not yet decided" can, while a
 * caller that forgot fails loudly instead of shipping a guess as behaviour.
 */
export class FullMessageHistoryPolicyUnresolvedError extends Error {
  constructor() {
    super(
      "The effective fullMessageHistoryEnabled precedence across Squad members is not established; "
      + "round 4D.2 must resolve it against current Vapi before a Call can select a history mode.",
    );
    this.name = "FullMessageHistoryPolicyUnresolvedError";
  }
}

/**
 * The documented per-Assistant default, for a caller that legitimately needs only that.
 *
 * Exported separately from the resolver on purpose: reading a default is a different act from
 * resolving a precedence, and conflating them is how the unresolved question would leak into
 * production as an answer.
 */
export const FULL_MESSAGE_HISTORY_DEFAULT = false;

export function resolveFullMessageHistoryEffective(_inputs: FullMessageHistoryInputs): never {
  throw new FullMessageHistoryPolicyUnresolvedError();
}
