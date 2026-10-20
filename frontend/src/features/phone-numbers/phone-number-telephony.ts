import type { PhoneNumberTelephonyState } from "@/types/acalys-phone-number";

/**
 * What a customer is told about whether their number can actually take a call.
 *
 * This is the only place the failure is visible to them. A number whose carrier still points
 * at a previous vendor never reaches Acalys at all -- no request arrives, nothing logs, and the
 * symptom they experience is a phone that does not ring. So each state has to say what is
 * true AND what they would do about it; "something went wrong" would leave them with the same
 * silence they started with.
 *
 * The tone deliberately separates the two owners. `requires_setup` is something they can fix;
 * `failed` is something Acalys got wrong and should not be phrased as their mistake.
 */

export type TelephonyBanner = {
  readonly tone: "neutral" | "pending" | "ready" | "action" | "error";
  readonly headline: string;
  readonly detail: string;
};

/**
 * A closed vocabulary, mapped exhaustively.
 *
 * The codes come from Acalys, not from the carrier, so this map is complete by construction
 * and a code nobody wrote a sentence for falls through to a truthful generic rather than
 * rendering a raw identifier at somebody.
 */
const REASONS: Record<string, string> = {
  carrier_permission_denied:
    "The stored provider credentials are not allowed to change this number's call settings. "
    + "Replace them with credentials that can update phone numbers, or point the number at "
    + "Acalys from your provider's console.",
  carrier_credentials_absent:
    "This number has no stored provider credentials, so Acalys cannot configure it for you. "
    + "Point the number at Acalys from your provider's console instead.",
  carrier_credentials_undecryptable:
    "The stored provider credentials could not be read. Re-enter them to continue.",
  telephony_public_base_url_unset:
    "This Acalys deployment has no public address configured yet, so there is nothing to point "
    + "the number at. Contact Acalys.",
  carrier_number_absent:
    "This number is not on the connected provider account. Check that the credentials belong "
    + "to the account that owns it.",
  media_region_not_india:
    "Indian numbers must be carried by a LiveKit project hosted in India, and this organization's project "
    + "is not stated to be there. Use a project in India and set its media region to India "
    + "(Integrations → LiveKit), then re-save this number.",
  carrier_number_missing:
    "This registration has no phone number attached, so there is nothing to configure.",
};

function reasonFor(failureCode: string | null): string | null {
  if (!failureCode) return null;
  const known = REASONS[failureCode];
  if (known) return known;
  if (failureCode.startsWith("carrier_config_not_applied")) {
    // The provider accepted the change and did not keep it. Named for the consequence, because
    // a customer cannot act on a field name.
    return "Your provider accepted the change but did not keep it. This usually means the "
      + "number is attached to an application or trunk that overrides its call settings.";
  }
  return null;
}

export function telephonyBanner(state: PhoneNumberTelephonyState): TelephonyBanner {
  switch (state.status) {
    case "ready":
      return {
        tone: "ready",
        headline: "Connected",
        detail: "Your provider is delivering calls for this number to Acalys.",
      };
    case "pending":
      return {
        tone: "pending",
        headline: "Connecting",
        detail: "Acalys is configuring this number with your provider. This usually takes a "
          + "few moments.",
      };
    case "requires_setup":
      return {
        tone: "action",
        headline: "Action needed",
        detail: reasonFor(state.failureCode)
          ?? "Acalys could not finish configuring this number with your provider. Calls to it "
            + "will not reach Acalys until it is connected.",
      };
    case "failed":
      return {
        tone: "error",
        headline: "Setup failed",
        // Not phrased as the customer's mistake: `failed` is the branch where Acalys is wrong.
        detail: reasonFor(state.failureCode)
          ?? "Acalys could not configure this number and is retrying. If this persists, "
            + "contact support.",
      };
    case "not_provisioned":
    default:
      return {
        tone: "neutral",
        headline: "Not connected",
        detail: "Acalys has not configured this number with your provider yet, so calls to it "
          + "will not reach Acalys. What you set here takes effect once it is connected.",
      };
  }
}
