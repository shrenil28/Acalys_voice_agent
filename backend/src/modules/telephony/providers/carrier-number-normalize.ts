import { parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js/max";

/**
 * A number as a carrier's SIP signalling spelled it, in E.164 -- or null.
 *
 * Carriers do not agree on how to write a number in a SIP header: Exotel's own records show
 * `0XXXXXXXXXX` beside `+91…`, and a PBX may send the bare national number. `region` is the
 * country a number without its own country code is read in. Only a number the numbering plan
 * says is valid comes back. Without a region, a number must carry its country code; anything else (a short code, a SIP username, `anonymous`) is null,
 * so a caller can never be matched to a registration by a string that merely resembles one.
 */
export function normalizeCarrierNumber(raw: string | undefined, region?: CountryCode): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > 32 || !/^\+?[0-9]+$/.test(trimmed)) return null;
  // With no numbering region (a customer's PBX), only an international number is read: the
  // country code must be there, with or without its `+`.
  const parsed = region === undefined
    ? parsePhoneNumberFromString(trimmed.startsWith("+") ? trimmed : `+${trimmed}`)
    : parsePhoneNumberFromString(trimmed, region);
  return parsed?.isValid() ? parsed.number : null;
}
