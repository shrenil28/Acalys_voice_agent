import type { CarrierNumberDesiredState, CarrierNumberObservation } from "./carrier-number-spec.js";

/**
 * The carrier administration surface, narrow enough to fake.
 *
 * The interesting cases here are refusals, not successes: a credential without the permission
 * to reconfigure a number, a number that is not on the account at all, a carrier that is down.
 * Each has a different correct answer -- `requires_setup` asks a human to act, `failed` says
 * Acalys is wrong, a transient error says try again -- and none of them can be produced on
 * demand against a real account.
 */
export interface CarrierNumberAdminPort {
  /** The carrier's current record for one E.164 number, or null when it is not on the account. */
  observe(number: string): Promise<CarrierNumberObservation | null>;

  /** Converge the carrier's record onto the desired state. */
  apply(sid: string, desired: CarrierNumberDesiredState): Promise<void>;
}

/**
 * The credential cannot reconfigure this number.
 *
 * Distinct from a failure on purpose. A restricted API key, or a number owned by a subaccount
 * this credential cannot write to, is not something a retry fixes and not something Acalys can
 * repair -- it needs a person. Answering it as `failed` would bury it in a retry queue.
 */
export class CarrierPermissionError extends Error {
  constructor(public readonly reason: string) {
    super(`The carrier credential cannot configure this number: ${reason}`);
    this.name = "CarrierPermissionError";
  }
}

/** The carrier could not be reached or answered with a server error. Retryable. */
export class CarrierUnavailableError extends Error {
  constructor() {
    super("The carrier could not be reached.");
    this.name = "CarrierUnavailableError";
  }
}

/**
 * The number is no longer on the account this credential authenticates.
 *
 * Not a permission problem and not transient: the record Acalys was configuring is gone, so
 * there is nothing to converge and a retry would find the same absence.
 */
export class CarrierNumberGoneError extends Error {
  constructor() {
    super("The number is not present on this carrier account.");
    this.name = "CarrierNumberGoneError";
  }
}
