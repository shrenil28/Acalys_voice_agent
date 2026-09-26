import type { CarrierAnsweredBy, CarrierCallStatus } from "./carrier-webhook-adapter.js";

/** The carrier's own record of one call, reduced to provider-neutral facts. */
export type CarrierCallRecord = {
  readonly status: CarrierCallStatus;
  readonly durationSeconds: number | null;
  readonly answeredBy: CarrierAnsweredBy | null;
  /**
   * What the carrier charged, when it has published it: a positive amount in millionths of
   * `currency`. Null while the carrier has not priced the call yet.
   */
  readonly price: { readonly micros: number; readonly currency: string } | null;
};

export type CarrierCallLookup =
  | { readonly kind: "found"; readonly record: CarrierCallRecord }
  | { readonly kind: "not_found" }
  /** Try again later: the carrier or the network failed, or the credential was refused. */
  | { readonly kind: "unavailable"; readonly permanent: boolean };

/** Reads one call from the carrier. Never throws, and never returns provider text. */
export interface CarrierCallFactsPort {
  lookup(providerCallId: string): Promise<CarrierCallLookup>;
}
