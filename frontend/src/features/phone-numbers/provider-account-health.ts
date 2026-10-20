import type {
  AccountHealthPiece,
  TelephonyProviderAccount,
  TelephonyProviderAccountHealth,
} from "@/types/telephony-provider-account";

/**
 * What a customer is told about one carrier account, and what they would do about it.
 *
 * Every input is Acalys' own closed vocabulary (statuses and failure codes it wrote), never
 * carrier text, so each code can be given a sentence and a code nobody wrote a sentence for
 * falls through to a truthful generic one rather than a raw identifier. `attention` is
 * something the customer can fix; `error` is an Acalys-side fault, phrased so it is not theirs.
 */
export type HealthTone = "ok" | "pending" | "attention" | "error";

export type HealthItem = { readonly area: string; readonly tone: HealthTone; readonly text: string };

export type AccountSummary = {
  readonly tone: HealthTone;
  readonly headline: string;
  readonly items: readonly HealthItem[];
};

const ORDER: Record<HealthTone, number> = { ok: 0, pending: 1, attention: 2, error: 3 };
const worst = (tones: readonly HealthTone[]): HealthTone => tones.reduce<HealthTone>((a, b) => (ORDER[b] > ORDER[a] ? b : a), "ok");

const CODE_TEXT: Record<string, { tone: HealthTone; text: string }> = {
  carrier_credentials_undecryptable: { tone: "attention", text: "The stored credentials could not be read. Replace them to continue." },
  carrier_account_unavailable: { tone: "attention", text: "This account's credentials are unavailable. Replace them to continue." },
  carrier_permission_denied: { tone: "attention", text: "The credentials are not allowed to change this setting. Replace them with ones that can." },
  carrier_application_duplicated: { tone: "attention", text: "Two applications in your carrier account carry Acalys' name. Remove one in the carrier's console." },
  media_region_not_india: { tone: "attention", text: "Indian numbers need a LiveKit project hosted in India, with its media region set to India." },
  carrier_request_refused: { tone: "error", text: "The carrier refused a request Acalys made. Acalys will retry; contact support if this persists." },
  telephony_public_base_url_unset: { tone: "error", text: "This Acalys deployment has no public address configured yet. Contact Acalys." },
  sip_binding_not_ready: { tone: "pending", text: "Waiting for the SIP connection to your LiveKit project to be ready." },
  vonage_sip_trunk_required: { tone: "attention", text: "Outbound calling needs your Vonage SIP trunk. Create one in Vonage, then replace these credentials with the trunk added." },
  pbx_host_not_public: { tone: "attention", text: "Your PBX's host now resolves to a private address, so Acalys will not dial it. Fix its DNS or replace the host." },
  pbx_host_unresolvable: { tone: "pending", text: "Your PBX's host cannot be resolved right now. Acalys will keep trying." },
};

function codeText(code: string | null): { tone: HealthTone; text: string } | null {
  if (!code) return null;
  const known = CODE_TEXT[code];
  if (known) return known;
  if (code.startsWith("drift:")) {
    return { tone: "pending", text: "A setting in your carrier account differs from what Acalys needs. Acalys is restoring it." };
  }
  return { tone: "attention", text: "Something needs attention. Contact support with this code if it persists." };
}

function piece(area: string, value: AccountHealthPiece, readyText: string, pendingText: string): HealthItem {
  if (value.status === "ready") return { area, tone: "ok", text: readyText };
  const coded = codeText(value.failureCode);
  if (coded) return { area, tone: coded.tone, text: coded.text };
  if (value.status === "failed") return { area, tone: "error", text: "Acalys could not set this up. It will retry; contact support if this persists." };
  return { area, tone: "pending", text: pendingText };
}

const VERIFICATION_TEXT: Record<string, string> = {
  provider_rejected_credentials: "The carrier rejected these credentials. Replace them.",
  provider_account_mismatch: "These credentials do not match the account they were entered for. Replace them.",
  provider_account_disabled: "The carrier reports this account as disabled.",
  provider_permission_denied: "The carrier accepted the credentials but they lack permission for the check. Some features may not work.",
  provider_rate_limited: "The carrier was rate limiting when this was last checked.",
  provider_unavailable: "The carrier was unavailable when this was last checked.",
  provider_unreachable: "The carrier could not be reached when this was last checked.",
  provider_unexpected_response: "The carrier answered in a way Acalys did not expect when this was last checked.",
};

export function summarizeAccount(
  account: TelephonyProviderAccount,
  health: TelephonyProviderAccountHealth | null,
): AccountSummary {
  const items: HealthItem[] = [];

  if (account.verificationStatus === "verified") {
    items.push({ area: "Credentials", tone: "ok", text: "The carrier accepts these credentials." });
  } else if (account.verificationStatus === "failed") {
    items.push({ area: "Credentials", tone: "attention", text: VERIFICATION_TEXT[account.verificationFailureCode ?? ""] ?? "The carrier did not accept these credentials. Replace them." });
  } else {
    items.push({
      area: "Credentials", tone: "pending",
      text: account.verificationFailureCode
        ? VERIFICATION_TEXT[account.verificationFailureCode] ?? "Not confirmed by the carrier yet."
        : "Not checked with the carrier yet. Use “Check credentials”.",
    });
  }

  if (health) {
    const n = health.numbers;
    if (n.total === 0) items.push({ area: "Numbers", tone: "pending", text: "No phone numbers use this account yet." });
    else if (n.ready === n.total) items.push({ area: "Numbers", tone: "ok", text: `${n.ready} of ${n.total} ${n.total === 1 ? "number is" : "numbers are"} connected.` });
    else {
      const parts = [
        n.requiresSetup > 0 ? `${n.requiresSetup} need setup` : null,
        n.failed > 0 ? `${n.failed} failed` : null,
        n.pending + n.notProvisioned > 0 ? `${n.pending + n.notProvisioned} connecting` : null,
      ].filter((part): part is string => part !== null);
      items.push({
        area: "Numbers",
        tone: n.failed > 0 ? "error" : n.requiresSetup > 0 ? "attention" : "pending",
        text: `${n.ready} of ${n.total} connected; ${parts.join(", ")}. Open a number for what to do.`,
      });
    }
    if (health.application) items.push(piece("Carrier setup", health.application, "Acalys' application in your carrier account is in place.", "Setting up in your carrier account."));
    if (health.inboundTrunk) {
      const status = health.inboundTrunk.status;
      items.push(status === "ready"
        ? { area: "Inbound media", tone: "ok", text: "Calls from the carrier can reach Acalys." }
        : status === "failed"
          ? { area: "Inbound media", tone: "error", text: "Inbound media is not working. Acalys will retry; contact support if this persists." }
          : { area: "Inbound media", tone: "pending", text: "Setting up the connection for inbound calls." });
    }
    if (health.outbound) items.push(piece("Outbound calling", health.outbound, "Outbound calling is set up.", "Setting up outbound calling."));
    else if (health.outboundTrunkDeclared === false) {
      // Optional, so not a warning: an inbound-only account is a valid account.
      items.push({
        area: "Outbound calling", tone: "ok",
        text: "Inbound only. To place outbound calls, create a SIP trunk in Vonage and add it with “Replace credentials”.",
      });
    }
  }

  const tone = worst(items.map((item) => item.tone));
  const headline = tone === "ok" ? "Healthy" : tone === "pending" ? "Setting up" : tone === "attention" ? "Action needed" : "Problem on our side";
  return { tone, headline, items };
}
