import { createHash } from "node:crypto";

/**
 * A number routed to Acalys by naming the application Acalys owns in the carrier account (a
 * Telnyx `connection_id`, a Plivo `app_id`), reduced to what decides where its calls go.
 *
 * `diversions` are the carrier's own settings that would send a call elsewhere BEFORE the
 * application sees it (call forwarding, destination rewriting) -- each a stable code. A number
 * is ready only with none, the same way a Twilio number's fallback URL must be empty.
 */
export type ApplicationRoutedNumber = {
  readonly id: string;
  readonly phoneNumber: string;
  /** The application the number names now, or "" for none. */
  readonly connectionId: string;
  readonly diversions: readonly string[];
  /** Whether the number can take calls at all (Telnyx `active`, Plivo `voice_enabled`). */
  readonly active: boolean;
  /** The carrier's own status word, for operators. */
  readonly status: string;
};

/** `connectionId` is the owned application's carrier id, or "" to detach the number. */
export type ApplicationNumberDesired = { readonly connectionId: string };

export interface ApplicationRoutedNumberAdmin {
  observe(number: string): Promise<ApplicationRoutedNumber | null>;
  /** Converge onto `desired`. Diversions are cleared only when routing to Acalys. */
  apply(record: ApplicationRoutedNumber, desired: ApplicationNumberDesired): Promise<void>;
}

/** Tagged per carrier; Telnyx's tag is the one its numbers were first written under. */
export function applicationNumberRevision(provider: string, desired: ApplicationNumberDesired): string {
  return createHash("sha256").update(JSON.stringify([`${provider}-number.v1`, desired.connectionId]), "utf8").digest("hex");
}

/** Codes for each way the number differs from `desired`, most decisive first. */
export function applicationNumberMismatches(desired: ApplicationNumberDesired, record: ApplicationRoutedNumber): string[] {
  const mismatches: string[] = [];
  if (record.connectionId !== desired.connectionId) mismatches.push("connection_id");
  if (desired.connectionId !== "") {
    mismatches.push(...record.diversions);
    // Not something Acalys can change: a number mid-port or not voice-enabled rings nowhere yet.
    if (!record.active) mismatches.push("number_status");
  }
  return mismatches;
}
