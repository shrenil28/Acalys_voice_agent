/**
 * The six entries in the dialog's "Phone Number Options" rail.
 *
 * Order matters — it's the rail's order — and the labels do double duty: the
 * rail uses `navLabel`, the dialog's submit button uses `submitLabel`, and the
 * list rows use `shortLabel` as the row subtitle.
 */

import type { PhoneNumberProvider } from "@/types/acalys-phone-number";

export type PhoneProviderDef = {
  id: PhoneNumberProvider;
  navLabel: string;
  submitLabel: string;
  shortLabel: string;
  /** Border + fill for the badge on a list row. */
  badge: string;
};

export const PHONE_PROVIDERS: PhoneProviderDef[] = [
  {
    id: "acalys",
    navLabel: "Free Acalys Number",
    submitLabel: "Create",
    shortLabel: "Acalys",
    badge: "border-teal-500/30 bg-teal-500/10 text-teal-300",
  },
  {
    id: "acalys-sip",
    navLabel: "Free Acalys SIP",
    submitLabel: "Import SIP URI",
    shortLabel: "Acalys SIP",
    badge: "border-teal-500/30 bg-teal-500/10 text-teal-300",
  },
  {
    id: "twilio",
    navLabel: "Import Twilio",
    submitLabel: "Import from Twilio",
    shortLabel: "Twilio",
    badge: "border-rose-500/30 bg-rose-500/10 text-rose-300",
  },
  {
    id: "vonage",
    navLabel: "Import Vonage",
    submitLabel: "Import from Vonage",
    shortLabel: "Vonage",
    badge: "border-violet-500/30 bg-violet-500/10 text-violet-300",
  },
  {
    id: "telnyx",
    navLabel: "Import Telnyx",
    submitLabel: "Import from Telnyx",
    shortLabel: "Telnyx",
    badge: "border-sky-500/30 bg-sky-500/10 text-sky-300",
  },
  {
    id: "byo-sip",
    navLabel: "BYO SIP Trunk Number",
    submitLabel: "Import SIP Phone Number",
    shortLabel: "SIP Trunk",
    badge: "border-zinc-600/50 bg-zinc-700/20 text-zinc-300",
  },
];

export function phoneProviderDef(id: PhoneNumberProvider): PhoneProviderDef {
  return PHONE_PROVIDERS.find((p) => p.id === id) ?? PHONE_PROVIDERS[0];
}

/** Dial-code options behind the flag button on the carrier-import fields. */
export type Country = { code: string; name: string; dial: string; flag: string };

export const COUNTRIES: Country[] = [
  { code: "US", name: "United States", dial: "+1", flag: "🇺🇸" },
  { code: "CA", name: "Canada", dial: "+1", flag: "🇨🇦" },
  { code: "GB", name: "United Kingdom", dial: "+44", flag: "🇬🇧" },
  { code: "AU", name: "Australia", dial: "+61", flag: "🇦🇺" },
  { code: "DE", name: "Germany", dial: "+49", flag: "🇩🇪" },
  { code: "FR", name: "France", dial: "+33", flag: "🇫🇷" },
  { code: "ES", name: "Spain", dial: "+34", flag: "🇪🇸" },
  { code: "NL", name: "Netherlands", dial: "+31", flag: "🇳🇱" },
  { code: "IN", name: "India", dial: "+91", flag: "🇮🇳" },
  { code: "BR", name: "Brazil", dial: "+55", flag: "🇧🇷" },
];
