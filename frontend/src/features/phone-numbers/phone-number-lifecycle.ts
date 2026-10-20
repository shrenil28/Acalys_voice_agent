import type { PhoneNumberLifecycle, PhoneNumberRelease } from "@/types/acalys-phone-number";

/**
 * What a customer is told about where a number is in its life.
 *
 * The lifecycle comes from the server as a closed list, so the map below is exhaustive by type:
 * a new state will not compile until somebody writes its words. Release failure codes are
 * Acalys' own as well; a code nobody wrote a sentence for falls back to a truthful generic and is
 * never shown raw.
 */

export type LifecycleTone = "neutral" | "pending" | "ready" | "action" | "error";

export const LIFECYCLE_LABELS: Record<PhoneNumberLifecycle, { label: string; tone: LifecycleTone }> = {
  connecting: { label: "Connecting", tone: "pending" },
  active: { label: "Active", tone: "ready" },
  action_required: { label: "Action needed", tone: "action" },
  failing: { label: "Setup failed", tone: "error" },
  releasing: { label: "Releasing", tone: "pending" },
  release_blocked: { label: "Release stuck", tone: "action" },
  released: { label: "Released", tone: "neutral" },
  unmanaged: { label: "Not managed", tone: "neutral" },
};

export const LIFECYCLE_DOT: Record<LifecycleTone, string> = {
  neutral: "bg-zinc-500",
  pending: "bg-amber-400",
  ready: "bg-teal-400",
  action: "bg-orange-400",
  error: "bg-rose-400",
};

const RELEASE_REASONS: Record<string, string> = {
  carrier_release_permission_denied:
    "The provider credentials are not allowed to change this number's call settings, so Acalys "
    + "cannot remove its configuration. Replace the account's credentials with ones that can "
    + "update phone numbers (that retries by itself), or point the number elsewhere in your "
    + "provider's console and retry.",
  carrier_credentials_undecryptable:
    "The stored provider credentials could not be read. Replace the account's credentials to retry.",
  carrier_adapter_unavailable:
    "This deployment can no longer manage numbers from this provider. Point the number elsewhere "
    + "in your provider's console, then retry.",
  carrier_release_not_applied_connection_id:
    "Your provider accepted the change but kept the number attached to Acalys' application. "
    + "Detach it in your provider's console, then retry.",
};

/** What callers hear, and what to do, while a removed number is still being detached. */
export function releaseSentence(lifecycle: PhoneNumberLifecycle, release: PhoneNumberRelease | null): string {
  const callers = "Calls to this number are rejected until your provider stops sending them to Acalys.";
  if (lifecycle === "release_blocked") {
    const reason = release ? RELEASE_REASONS[release.failureCode] : undefined;
    return `${callers} ${reason ?? "Acalys could not remove its configuration from your provider and has stopped trying. Fix the provider setup, then retry."}`;
  }
  return `${callers} Acalys is removing its configuration from your provider${release ? " and is retrying" : ""}.`;
}
