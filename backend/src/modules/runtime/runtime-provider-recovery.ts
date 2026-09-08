import type { ClassifiedProviderFailure } from "./runtime-provider-failures.js";

/**
 * What to do when a provider fails mid-Call.
 *
 * Round 3B named the failure and stopped there, deliberately: classification was the
 * prerequisite, because before it there was no way even to express "retry a rate limit but not
 * a revoked key". This is the reaction.
 *
 * ## Why this is a pure function
 *
 * A caller is on the line while it runs. Keeping the decision separate from the runtime that
 * applies it means the whole matrix -- every failure class against every attempt count and
 * every point in the budget -- is testable without a voice session, which is the only way to
 * be confident about behaviour nobody can reproduce on demand.
 */

/**
 * At most one retry against the same provider.
 *
 * A caller hears the delay. A second retry buys a marginal chance of success at the cost of
 * another silent gap, and a provider that failed twice inside 300ms is not about to recover on
 * the third attempt -- falling back to a different provider is a far better use of the budget.
 */
export const MAX_RETRIES_PER_PROVIDER = 1;

/** Short enough to be inaudible as anything but a natural pause. */
export const RETRY_DELAY_MS = 150;

/**
 * The total wall-clock budget for recovering one utterance.
 *
 * Measured in time rather than attempts because time is what the caller experiences. Past this
 * point the silence has already been long enough that continuing to try is worse than ending
 * the Call with an honest reason -- the person has been listening to nothing for over a second
 * and has probably started talking again.
 */
export const RECOVERY_BUDGET_MS = 1_200;

export type ProviderRecovery =
  /** Try the same provider again after a short pause. */
  | { readonly action: "retry"; readonly afterMs: number }
  /** Move to the next provider in the configured plan. */
  | { readonly action: "fallback" }
  /** Stop. The Call fails with the classified reason. */
  | { readonly action: "fail"; readonly reason: RecoveryRefusal };

export type RecoveryRefusal =
  /** The provider's answer will not change on a retry, and no alternative is configured. */
  | "no_alternative"
  /** Recovery has already cost the caller more silence than it is worth. */
  | "budget_exhausted"
  /** Audio was already playing. Restarting would repeat words the caller has heard. */
  | "already_speaking";

export type RecoveryContext = {
  readonly failure: ClassifiedProviderFailure;
  /** Retries already spent against the CURRENT provider, not across the whole utterance. */
  readonly attemptsAgainstProvider: number;
  /** Wall clock spent recovering this utterance so far. */
  readonly elapsedMs: number;
  /** How many alternatives the configured plan still has after the current one. */
  readonly remainingAlternatives: number;
  /**
   * Whether any audio for this utterance has already reached the caller.
   *
   * The constraint no provider's own documentation mentions, and the one that decides whether
   * recovery is possible at all. Once frames are playing, neither a retry nor a fallback can
   * resume mid-word: both restart the utterance, and the caller hears the first half twice.
   * Half a sentence followed by silence is bad; half a sentence followed by the whole sentence
   * again is worse, and unmistakably a bug.
   */
  readonly hasEmittedAudio: boolean;
};

/**
 * Whether trying the SAME provider again could plausibly work.
 *
 * Ownership is the whole answer, which is why Round 3B classified by owner. A `provider`-owned
 * failure -- a rate limit, an outage, a timeout -- is about the moment, and a moment later is a
 * different moment. A `customer`-owned failure is about the account: retrying a revoked key
 * with the same revoked key cannot succeed, and spending a caller's silence on it is pure loss.
 * An `acalys`-owned failure means this build sent something wrong, or met something it did not
 * recognize; repeating it changes nothing either.
 */
export function isRetryable(failure: ClassifiedProviderFailure): boolean {
  return failure.owner === "provider";
}

export function decideProviderRecovery(context: RecoveryContext): ProviderRecovery {
  // Checked before anything else. A restart is audible regardless of how much budget is left or
  // how retryable the failure was.
  if (context.hasEmittedAudio) return { action: "fail", reason: "already_speaking" };

  // The budget is a deadline, not an allowance to spend down: exceeding it stops recovery even
  // when an untried alternative exists.
  if (context.elapsedMs >= RECOVERY_BUDGET_MS) return { action: "fail", reason: "budget_exhausted" };

  if (isRetryable(context.failure) && context.attemptsAgainstProvider < MAX_RETRIES_PER_PROVIDER) {
    // Only if the pause itself fits. Starting a 150ms wait with 100ms left would overshoot the
    // deadline the budget exists to enforce.
    if (context.elapsedMs + RETRY_DELAY_MS < RECOVERY_BUDGET_MS) {
      return { action: "retry", afterMs: RETRY_DELAY_MS };
    }
  }

  // A different provider is worth trying even for a customer-owned failure: a revoked
  // ElevenLabs key says nothing about whether the Cartesia account works.
  if (context.remainingAlternatives > 0) return { action: "fallback" };

  return { action: "fail", reason: "no_alternative" };
}
