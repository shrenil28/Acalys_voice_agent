/**
 * A carrier's decimal money string ("0.0106") as millionths, by string arithmetic so no binary
 * float touches an amount. More than six decimals rounds half up; anything that is not a plain
 * non-negative decimal is refused.
 */
export function decimalMicros(value: unknown): number | null {
  if (typeof value !== "string" || !/^[0-9]{1,12}(\.[0-9]{1,12})?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  const padded = `${fraction}0000000`;
  let micros = Number(whole) * 1_000_000 + Number(padded.slice(0, 6));
  if (Number(padded[6]) >= 5) micros += 1;
  return Number.isSafeInteger(micros) ? micros : null;
}
