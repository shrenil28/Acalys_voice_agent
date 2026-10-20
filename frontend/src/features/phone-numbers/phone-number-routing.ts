import type { PhoneNumberProvider, PhoneNumberTelephonyState } from "@/types/acalys-phone-number";

/**
 * The values a customer copies into their own system so calls reach Acalys, for the carriers whose
 * calls arrive as SIP: a PBX dialplan needs the Acalys SIP host, and Exotel's App Bazaar flow
 * needs the trunk SID Acalys created in the account. Nothing is shown for a carrier Acalys
 * routes by itself, and nothing until the server knows the value.
 */
export type RoutingDetail = { readonly label: string; readonly value: string };
export type RoutingDetails = {
  readonly title: string;
  readonly description: string;
  readonly rows: readonly RoutingDetail[];
};

export function routingDetails(provider: PhoneNumberProvider, telephony: PhoneNumberTelephonyState): RoutingDetails | null {
  const routing = telephony.routing;
  if (!routing) return null;
  if (provider === "exotel" && routing.trunkSid) {
    return {
      title: "Connect Exotel to Acalys",
      description:
        "In your Exotel App Bazaar flow, add a Connect applet that dials this SIP address, and point your ExoPhone at that flow. "
        + "Acalys already created the trunk and pointed it at its SIP host.",
      rows: [
        { label: "Trunk SID", value: routing.trunkSid },
        { label: "SIP address to dial", value: `sip:${routing.trunkSid}` },
        ...(routing.sipHost ? [{ label: "Acalys SIP host", value: routing.sipHost }] : []),
      ],
    };
  }
  if (provider === "asterisk" && routing.sipHost) {
    return {
      title: "Send calls from your PBX to Acalys",
      description:
        "Send this number's inbound calls to this host from a PBX address you declared, authenticating with the inbound "
        + "credential on your connection (TCP, port 5060).",
      rows: [{ label: "Acalys SIP host", value: routing.sipHost }],
    };
  }
  return null;
}
