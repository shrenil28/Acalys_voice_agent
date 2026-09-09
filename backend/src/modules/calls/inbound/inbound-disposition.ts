import type { InboundRefusalCode } from "../inbound-admission.service.js";

/**
 * What the CARRIER is told, as opposed to what Acalys records.
 *
 * Three dispositions, and the distinction between them is the point:
 *
 *   reject             this call was never going to work -- configuration or policy
 *   busy               it would have worked, but there is no capacity right now
 *   temporary_failure  Acalys could not determine the answer
 *
 * Collapsing the third into `busy` would tell a customer their line was at capacity when in
 * fact our database was unreachable, and collapsing it into `reject` would tell them their
 * configuration is wrong when it is not. Both send someone to fix something that is not broken,
 * and both hide an outage behind a customer-shaped explanation.
 *
 * The caller hears none of this detail. A carrier gets the coarse disposition and nothing else;
 * the normalized code and message stay on the admission row for operators, audit and the
 * dashboard. A caller must never be read Acalys' internal reasoning.
 */
export type CarrierDisposition = "reject" | "busy" | "temporary_failure";

/**
 * Which disposition a refusal earns.
 *
 * Exhaustive over `InboundRefusalCode` by construction: a new refusal code will not compile
 * until it is mapped here, so nobody can add one and have it silently answer as `reject` --
 * or worse, as `busy`, telling a customer they are at a capacity limit they never hit.
 */
const DISPOSITIONS: Record<InboundRefusalCode, CarrierDisposition> = {
  // Configuration. None of these become true by waiting, so a retry would only ring again.
  number_unknown: "reject",
  number_not_registered: "reject",
  number_not_routed: "reject",
  route_target_missing: "reject",
  route_target_unpublished: "reject",

  // The one genuinely temporary customer-facing condition: the organization is at its limit
  // and the next call may well succeed. `busy` is what a caller's carrier renders as a busy
  // signal, which is the honest thing for a line that is genuinely full.
  organization_concurrency_exhausted: "busy",

  // NOT `busy`. The organization has no concurrency allocation, which is an Acalys invariant
  // breach rather than a customer at capacity -- reporting it as busy would blame the customer
  // for our broken data and hide the breach from anyone reading carrier-side metrics.
  concurrency_invariant_missing: "temporary_failure",
};

export function dispositionForRefusal(code: InboundRefusalCode): CarrierDisposition {
  return DISPOSITIONS[code];
}
