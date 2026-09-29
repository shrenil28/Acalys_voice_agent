/**
 * The entries in the dialog's "Phone Number Options" rail.
 *
 * Order matters — it's the rail's order — and the labels do double duty: the
 * rail uses `navLabel`, the dialog's submit button uses `submitLabel`, and the
 * list rows use `shortLabel` as the row subtitle.
 */

import type { CredentialFieldCarrier, PhoneNumberProvider } from "@/types/acalys-phone-number";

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
    id: "exotel",
    navLabel: "Import Exotel",
    submitLabel: "Import from Exotel",
    shortLabel: "Exotel",
    badge: "border-orange-500/30 bg-orange-500/10 text-orange-300",
  },
  {
    id: "vobiz",
    navLabel: "Import Vobiz",
    submitLabel: "Import from Vobiz",
    shortLabel: "Vobiz",
    badge: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
  },
  {
    id: "plivo",
    navLabel: "Import Plivo",
    submitLabel: "Import from Plivo",
    shortLabel: "Plivo",
    badge: "border-lime-500/30 bg-lime-500/10 text-lime-300",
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
    id: "cloudonix",
    navLabel: "Import Cloudonix",
    submitLabel: "Import from Cloudonix",
    shortLabel: "Cloudonix",
    badge: "border-indigo-500/30 bg-indigo-500/10 text-indigo-300",
  },
  {
    id: "asterisk",
    navLabel: "Connect Asterisk",
    submitLabel: "Connect Asterisk Number",
    shortLabel: "Asterisk",
    badge: "border-amber-500/30 bg-amber-500/10 text-amber-300",
  },
  {
    id: "byo-sip",
    navLabel: "BYO SIP Trunk Number",
    submitLabel: "Import SIP Phone Number",
    shortLabel: "SIP Trunk",
    badge: "border-zinc-600/50 bg-zinc-700/20 text-zinc-300",
  },
];

/** One credential a carrier's import asks for. Secret fields are password inputs, never echoed. */
export type CarrierCredentialField = {
  key: string;
  label: string;
  placeholder: string;
  hint?: string;
  secret?: boolean;
  /** A closed choice, rendered as a dropdown; the value sent is the option's `value`. */
  options?: { value: string; label: string }[];
  /**
   * How the typed text is sent: as text (the default), as a port number, or as a list of
   * addresses separated by commas or spaces.
   */
  kind?: "text" | "port" | "addressList";
};

/** The value a declared field sends, from what was typed. */
export function credentialFieldValue(field: CarrierCredentialField, typed: string): string | number | string[] {
  const value = typed.trim();
  if (field.kind === "port") return Number(value);
  if (field.kind === "addressList") return value.split(/[\s,]+/).filter((entry) => entry !== "");
  return value;
}

/**
 * The credential fields of carriers imported through the generic form, in the carrier's own
 * words. Each is sent once, with the import request, and never stored in the browser.
 */
export const CARRIER_CREDENTIAL_FIELDS: Record<CredentialFieldCarrier, CarrierCredentialField[]> = {
  plivo: [
    { key: "authId", label: "Auth ID", placeholder: "MA…", hint: "From the Plivo console overview." },
    {
      key: "authToken", label: "Auth Token", placeholder: "Enter Auth Token", secret: true,
      hint: "Acalys uses it to route this number to an application it creates in your account, and to verify Plivo's callbacks.",
    },
  ],
  vobiz: [
    { key: "authId", label: "Auth ID", placeholder: "MA_…", hint: "From the Vobiz console. A subaccount's Auth ID starts with SA_." },
    {
      key: "authToken", label: "Auth Token", placeholder: "Enter Auth Token", secret: true,
      hint: "Acalys uses it to route this number to an application it creates in your account, and to verify Vobiz's callbacks. "
        + "Vobiz signs callbacks only once callback credentials are set in its console; until then, calls are refused.",
    },
  ],
  asterisk: [
    { key: "host", label: "PBX Host", placeholder: "pbx.example.com", hint: "Where Acalys sends outbound calls: a public DNS name or IPv4 address." },
    { key: "port", label: "SIP Port", placeholder: "5060", kind: "port" },
    {
      key: "transport", label: "SIP Transport", placeholder: "Select transport",
      options: [{ value: "tcp", label: "TCP" }, { value: "tls", label: "TLS" }, { value: "udp", label: "UDP" }],
    },
    {
      key: "signallingAddresses", label: "PBX Signalling Addresses", placeholder: "203.0.113.10, 198.51.100.0/24", kind: "addressList",
      hint: "The public IPv4 addresses your PBX sends SIP from (ranges up to /24). Acalys accepts its calls only from these.",
    },
    { key: "inboundUsername", label: "Inbound Username", placeholder: "acalys-in", hint: "The digest your PBX presents to Acalys (its PJSIP outbound_auth)." },
    { key: "inboundPassword", label: "Inbound Password", placeholder: "At least 16 characters", secret: true },
    { key: "outboundUsername", label: "Outbound Username", placeholder: "acalys-out", hint: "The digest Acalys presents to your PBX (its PJSIP auth for Acalys)." },
    {
      key: "outboundPassword", label: "Outbound Password", placeholder: "At least 16 characters, different from inbound", secret: true,
      hint: "Your dialplan sends each number to Acalys' SIP host as sip:+<number>@<host>, with its country code.",
    },
  ],
  cloudonix: [
    { key: "domain", label: "Domain", placeholder: "acme.cloudonix.net", hint: "Your Cloudonix domain name, from the Cloudonix cockpit." },
    {
      key: "apiKey", label: "Domain API Key", placeholder: "Enter API Key", secret: true,
      hint: "Acalys uses it to create a voice application on your domain, route this number (DNID) to it, "
        + "and confirm each call with Cloudonix before answering it. For outbound calls, enable "
        + "\"Allow border-to-border calls\" and \"Redirect unknown destination to border\" in your domain settings.",
    },
  ],
  vonage: [
    { key: "apiKey", label: "API Key", placeholder: "Enter API Key", hint: "From the Vonage API dashboard." },
    {
      key: "apiSecret", label: "API Secret", placeholder: "Enter API Secret", secret: true,
      hint: "Acalys creates a voice application in your account, links this number to it, and connects each call to your agent.",
    },
    {
      key: "signatureSecret", label: "Signature Secret", placeholder: "Enter Signature Secret", secret: true,
      hint: "From Settings in the Vonage API dashboard. Acalys uses it to verify that every callback really came from Vonage; without it, calls are refused.",
    },
  ],
  exotel: [
    { key: "accountSid", label: "Account SID", placeholder: "your_account_sid", hint: "From API Settings in the Exotel dashboard." },
    { key: "apiKey", label: "API Key", placeholder: "Enter API Key", hint: "From API Settings in the Exotel dashboard." },
    {
      key: "apiToken", label: "API Token", placeholder: "Enter API Token", secret: true,
      hint: "Acalys uses it to create a SIP trunk in your account (named acalys_…) and map this number to it. "
        + "Then, in App Bazaar, give this number a flow whose Connect applet dials sip:<that trunk's SID>.",
    },
    {
      key: "region", label: "Exotel Region", placeholder: "Select your account's region",
      hint: "The cluster your Exotel account lives in. Indian numbers need Mumbai.",
      options: [
        { value: "mumbai", label: "Mumbai (India)" },
        { value: "singapore", label: "Singapore" },
      ],
    },
  ],
};

export function isCredentialFieldCarrier(provider: PhoneNumberProvider): provider is CredentialFieldCarrier {
  return Object.hasOwn(CARRIER_CREDENTIAL_FIELDS, provider);
}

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
