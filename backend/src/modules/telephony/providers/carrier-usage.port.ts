/** One usage category's total from the carrier's own usage records, for a period. */
export type CarrierUsageTotal = {
  readonly category: string;
  /** What the carrier billed, as a positive amount in millionths of `currency`; null if not stated. */
  readonly priceMicros: number | null;
  readonly currency: string | null;
  readonly count: number | null;
  readonly usageMinutes: number | null;
};

export type CarrierUsageLookup =
  | { readonly kind: "found"; readonly totals: readonly CarrierUsageTotal[] }
  | { readonly kind: "unavailable" };

/** Reads an account's usage totals from the carrier. Never throws, never returns provider text. */
export interface CarrierUsagePort {
  /** Inclusive UTC calendar days, `YYYY-MM-DD`. */
  totals(input: { firstDay: string; lastDay: string; categories: readonly string[] }): Promise<CarrierUsageLookup>;
}
