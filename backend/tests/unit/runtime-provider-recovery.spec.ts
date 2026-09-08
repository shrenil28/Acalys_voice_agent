import { describe, expect, it } from "vitest";
import {
  MAX_RETRIES_PER_PROVIDER,
  RECOVERY_BUDGET_MS,
  RETRY_DELAY_MS,
  decideProviderRecovery,
  isRetryable,
} from "../../src/modules/runtime/runtime-provider-recovery.js";
import { classifyProviderFailure } from "../../src/modules/runtime/runtime-provider-failures.js";

/**
 * What the runtime does when a provider fails mid-Call.
 *
 * A caller is on the line while this runs, so the whole matrix is decided by a pure function
 * and exercised here rather than in a voice session nobody can reproduce on demand.
 */

const failure = (status: number) =>
  classifyProviderFailure({ status }, { role: "voice", providerKey: "openai" });

const base = {
  attemptsAgainstProvider: 0,
  elapsedMs: 0,
  remainingAlternatives: 1,
  hasEmittedAudio: false,
};

describe("what may be retried against the same provider", () => {
  it("retries only what the PROVIDER owns", () => {
    // The reason Round 3B classified by owner. A moment later is a different moment for a rate
    // limit or an outage; it is the same revoked key for a credential failure.
    expect(isRetryable(failure(429))).toBe(true);
    expect(isRetryable(failure(503))).toBe(true);
    expect(isRetryable(failure(504))).toBe(true);
  });

  it("never retries what the customer or Acalys owns", () => {
    // Retrying a revoked key with the same revoked key cannot succeed, and spends a caller's
    // silence to learn nothing.
    for (const status of [401, 402, 403, 400, 404, 418]) {
      expect(isRetryable(failure(status)), String(status)).toBe(false);
    }
  });

  it("falls back rather than retrying for a credential failure", () => {
    // A different provider IS worth trying: a revoked ElevenLabs key says nothing about
    // whether the Cartesia account works.
    expect(decideProviderRecovery({ ...base, failure: failure(401) })).toEqual({ action: "fallback" });
  });

  it("retries once, then falls back", () => {
    expect(decideProviderRecovery({ ...base, failure: failure(503) }))
      .toEqual({ action: "retry", afterMs: RETRY_DELAY_MS });
    expect(decideProviderRecovery({
      ...base, failure: failure(503), attemptsAgainstProvider: MAX_RETRIES_PER_PROVIDER,
    })).toEqual({ action: "fallback" });
  });
});

describe("the caller's silence is the budget", () => {
  it("stops recovering once the budget is spent, even with an alternative left", () => {
    // A deadline, not an allowance: the person has been hearing nothing for over a second and
    // has probably started talking again.
    expect(decideProviderRecovery({
      ...base, failure: failure(503), elapsedMs: RECOVERY_BUDGET_MS, remainingAlternatives: 3,
    })).toEqual({ action: "fail", reason: "budget_exhausted" });
  });

  it("does not start a retry pause that would overshoot the deadline", () => {
    // Beginning a 150ms wait with 100ms of budget left would break the deadline the budget
    // exists to enforce.
    const decision = decideProviderRecovery({
      ...base, failure: failure(503), elapsedMs: RECOVERY_BUDGET_MS - 100,
    });
    expect(decision.action).not.toBe("retry");
    expect(decision).toEqual({ action: "fallback" });
  });

  it("still allows a fallback while budget remains", () => {
    expect(decideProviderRecovery({
      ...base, failure: failure(503), elapsedMs: RECOVERY_BUDGET_MS - 1, attemptsAgainstProvider: 1,
    })).toEqual({ action: "fallback" });
  });
});

describe("audio already playing ends recovery outright", () => {
  it("refuses to restart an utterance the caller has begun hearing", () => {
    // Both a retry and a fallback restart the utterance. Half a sentence then silence is bad;
    // half a sentence then the whole sentence again is worse, and unmistakably a bug.
    for (const status of [503, 429, 401]) {
      expect(decideProviderRecovery({
        ...base, failure: failure(status), hasEmittedAudio: true, remainingAlternatives: 4,
      }), String(status)).toEqual({ action: "fail", reason: "already_speaking" });
    }
  });

  it("outranks both the budget and a retryable failure", () => {
    // Checked first on purpose: a restart is audible regardless of how much budget is left.
    expect(decideProviderRecovery({
      ...base, failure: failure(503), hasEmittedAudio: true, elapsedMs: 0, attemptsAgainstProvider: 0,
    })).toEqual({ action: "fail", reason: "already_speaking" });
  });
});

describe("running out of alternatives", () => {
  it("fails with no_alternative when the plan is exhausted", () => {
    expect(decideProviderRecovery({
      ...base, failure: failure(401), remainingAlternatives: 0,
    })).toEqual({ action: "fail", reason: "no_alternative" });
  });

  it("keeps the default behaviour for an Assistant with no plan at all", () => {
    // No fallback plan means no alternatives, which means a voice failure ends the Call --
    // exactly what every Assistant does today. Substituting a voice the customer never chose
    // would change what their caller hears without being asked.
    expect(decideProviderRecovery({
      ...base, failure: failure(503), remainingAlternatives: 0, attemptsAgainstProvider: 1,
    })).toEqual({ action: "fail", reason: "no_alternative" });
  });

  it("still retries a transient failure before giving up, even with no alternatives", () => {
    // The one recovery available to an Assistant with no plan, and it costs 150ms.
    expect(decideProviderRecovery({
      ...base, failure: failure(503), remainingAlternatives: 0,
    })).toEqual({ action: "retry", afterMs: RETRY_DELAY_MS });
  });
});

describe("the bounds are the ones a live caller can tolerate", () => {
  it("keeps the whole recovery inside a bounded, audible-as-a-pause window", () => {
    // Pinned rather than left to drift. Every value here is heard by a person.
    expect(RETRY_DELAY_MS).toBeLessThanOrEqual(250);
    expect(MAX_RETRIES_PER_PROVIDER).toBe(1);
    expect(RECOVERY_BUDGET_MS).toBeLessThanOrEqual(2_000);
    // The worst case a plan can reach: every alternative tried with one retry each, still
    // inside the budget rather than bounded only by the list length.
    expect(RECOVERY_BUDGET_MS).toBeGreaterThan(RETRY_DELAY_MS * MAX_RETRIES_PER_PROVIDER);
  });

  it("terminates for any plan length, because the budget stops it", () => {
    let elapsed = 0;
    let attempts = 0;
    let alternatives = 50;
    let steps = 0;
    while (steps < 500) {
      const decision = decideProviderRecovery({
        failure: failure(503),
        attemptsAgainstProvider: attempts,
        elapsedMs: elapsed,
        remainingAlternatives: alternatives,
        hasEmittedAudio: false,
      });
      steps += 1;
      if (decision.action === "fail") break;
      if (decision.action === "retry") { attempts += 1; elapsed += decision.afterMs; continue; }
      attempts = 0;
      alternatives -= 1;
      // A fallback attempt is not free even when it fails instantly.
      elapsed += 1;
    }
    expect(steps).toBeLessThan(500);
    expect(elapsed).toBeLessThanOrEqual(RECOVERY_BUDGET_MS + RETRY_DELAY_MS);
  });
});
