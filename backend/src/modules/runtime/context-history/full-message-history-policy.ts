/**
 * Which of the two 4D.1 selectors a Call's artifact/history read should use.
 *
 * Round 4D.2 closes the seam Round 4D.1 shipped deliberately unusable. The precedence question
 * that blocked it -- "when Squad members disagree, whose `fullMessageHistoryEnabled` wins" --
 * turned out not to be a cross-member precedence question at all: `docs/superpowers/specs/
 * 2026-08-29-round-4d-artifact-history-design.md` and the Round 4E ledger settle it as
 * member-scoped and structural. The ACTIVE member's own frozen value governs, the same shape
 * 4E already gave recording, transcript and logging. There is nothing left to compare across
 * members, so this file is now a one-line decision rather than a precedence table.
 *
 * `CallArtifactHistoryResolutionService` owns finding WHICH member is final and deriving ITS
 * value (`full-message-history-plan.ts`); this function only turns that single boolean into a
 * selector choice, kept as its own named, independently testable seam so the decision stays
 * pinned in one place rather than inlined at every call site.
 */

export type HistorySelectionMode = "full" | "final";

/**
 * `true` -> the complete cross-Assistant history. `false`, the documented default -> only the
 * final active member's actual context.
 *
 * Deliberately NOT: the entry member's value, a squad-wide override, the last member to have
 * produced a transcript/log/recording row, an executionAttempt, or any live-read value. Those
 * are excluded at the CALLER (`CallArtifactHistoryResolutionService`), which is the only place
 * that resolves a member identity at all -- this function has no way to reach any of them even
 * by mistake.
 */
export function resolveFullMessageHistoryEffective(finalActiveMemberValue: boolean): HistorySelectionMode {
  return finalActiveMemberValue ? "full" : "final";
}
