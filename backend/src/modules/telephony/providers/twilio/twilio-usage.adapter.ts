import twilioSdk from "twilio";
import type { CarrierUsagePort, CarrierUsageLookup, CarrierUsageTotal } from "../carrier-usage.port.js";
import type { TwilioCredentials } from "./twilio-credentials.js";

const { Twilio } = twilioSdk;

/** Voice categories reported side by side; which of them a deployment's calls land in is certified, not assumed. */
export const TWILIO_VOICE_USAGE_CATEGORIES = ["calls", "trunking-origination", "trunking-termination"] as const;

export type TwilioUsageRecord = {
  category?: string | null;
  price?: string | number | null;
  priceUnit?: string | null;
  count?: string | null;
  usage?: string | null;
  usageUnit?: string | null;
};

export type TwilioUsageFetcher = (input: { category: string; startDate: Date; endDate: Date }) => Promise<TwilioUsageRecord[]>;

/** A non-negative decimal amount in exact millionths, or null. Usage records state cost as positive. */
export function decimalMicros(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const text = (typeof value === "number" ? String(value) : value).trim().replace(/^-/, "");
  const match = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(text);
  if (!match) return null;
  return Number(match[1]) * 1_000_000 + Number((match[2] ?? "").padEnd(6, "0"));
}

function wholeNumber(value: string | null | undefined): number | null {
  return value && /^\d{1,12}$/.test(value) ? Number(value) : null;
}

export function normalizeTwilioUsage(category: string, records: readonly TwilioUsageRecord[]): CarrierUsageTotal {
  let priceMicros: number | null = null;
  let currency: string | null = null;
  let count: number | null = null;
  let usageMinutes: number | null = null;
  for (const record of records) {
    const micros = decimalMicros(record.price);
    const unit = (record.priceUnit ?? "").toUpperCase();
    if (micros !== null && /^[A-Z]{3}$/.test(unit) && (currency === null || currency === unit)) {
      priceMicros = (priceMicros ?? 0) + micros;
      currency = unit;
    }
    const recordCount = wholeNumber(record.count);
    if (recordCount !== null) count = (count ?? 0) + recordCount;
    const usage = wholeNumber(record.usage);
    if (usage !== null && record.usageUnit === "minutes") usageMinutes = (usageMinutes ?? 0) + usage;
  }
  return { category, priceMicros, currency, count, usageMinutes };
}

/** Twilio's Usage Records API, for one account. */
export class TwilioUsageAdapter implements CarrierUsagePort {
  constructor(private readonly fetchRecords: TwilioUsageFetcher) {}

  static forCredentials(credentials: TwilioCredentials): TwilioUsageAdapter {
    const client = new Twilio(credentials.accountSid, credentials.authToken);
    return new TwilioUsageAdapter(async ({ category, startDate, endDate }) =>
      await client.usage.records.list({ category: category as never, startDate, endDate }) as TwilioUsageRecord[]);
  }

  async totals(input: { firstDay: string; lastDay: string; categories: readonly string[] }): Promise<CarrierUsageLookup> {
    const day = /^\d{4}-\d{2}-\d{2}$/;
    if (!day.test(input.firstDay) || !day.test(input.lastDay)) return { kind: "unavailable" };
    try {
      const totals: CarrierUsageTotal[] = [];
      for (const category of input.categories) {
        if (!/^[a-z][a-z0-9-]{0,63}$/.test(category)) continue;
        const records = await this.fetchRecords({
          category,
          startDate: new Date(`${input.firstDay}T00:00:00Z`),
          endDate: new Date(`${input.lastDay}T00:00:00Z`),
        });
        totals.push(normalizeTwilioUsage(category, records));
      }
      return { kind: "found", totals };
    } catch {
      return { kind: "unavailable" };
    }
  }
}
