import { TelnyxApi, TelnyxApiError, type TelnyxApiOptions } from "./telnyx-api.js";

/**
 * The two instructions Acalys gives a ringing Telnyx call: connect it to the media plane, or
 * refuse it. Both are idempotent by `command_id` -- Telnyx ignores a repeated command id on the
 * same call -- which is what lets the inline attempt and the recovery sweep both send them.
 */

/** Where to connect a call: the carrier-neutral answer plan's shape, restated to keep imports one-way. */
export type TelnyxTransferTarget = {
  readonly uri: string;
  readonly username: string;
  readonly password: string;
  readonly headers: Readonly<Record<string, string>>;
};

export type TelnyxCommandOutcome =
  | { readonly kind: "sent" }
  /** The call is gone (hung up, timed out) or no longer takes this command. Nothing to retry. */
  | { readonly kind: "call_gone" }
  /** Try again: Telnyx could not be reached, throttled, or failed on its side. */
  | { readonly kind: "unavailable" }
  /** Telnyx refused the credential or the request; retrying sends the same refusal. */
  | { readonly kind: "refused" };

/** How each refusal is rendered to the caller's network. */
export const TELNYX_REJECT_CAUSES = {
  reject: "CALL_REJECTED",
  busy: "USER_BUSY",
  temporary_failure: "TEMPORARILY_UNAVAILABLE",
  not_found: "NOT_FOUND",
} as const;

export type TelnyxRejectReason = keyof typeof TELNYX_REJECT_CAUSES;

/**
 * The state Acalys tags a connected call's legs with: the caller's leg id. Telnyx echoes it
 * (inside the signed event) on every later event of both legs, so evidence reported on the leg
 * Acalys placed into LiveKit can be attributed to the caller's leg, which the admission is
 * keyed by.
 */
export function telnyxLegState(callerCallControlId: string): string {
  return Buffer.from(`acalys-a:${callerCallControlId}`, "utf8").toString("base64");
}

/** The caller's leg a signed event's `client_state` names, when Acalys set it; else null. */
export function telnyxCallerLegFromState(clientState: unknown): string | null {
  if (typeof clientState !== "string" || clientState.length > 512) return null;
  const decoded = Buffer.from(clientState, "base64").toString("utf8");
  const match = /^acalys-a:([\x21-\x7e]{1,128})$/.exec(decoded);
  return match ? match[1]! : null;
}

/** Telnyx transfers default to UDP; the plan names its transport in the URI and it must agree. */
function transportOf(uri: string): "UDP" | "TCP" | "TLS" {
  const transport = /;transport=([a-z]+)/i.exec(uri)?.[1]?.toLowerCase();
  return transport === "tcp" ? "TCP" : transport === "tls" ? "TLS" : "UDP";
}

export class TelnyxCallCommandsAdapter {
  private readonly api: TelnyxApi;

  constructor(apiKey: string, options: TelnyxApiOptions = {}) {
    this.api = new TelnyxApi(apiKey, options);
  }

  /**
   * Connect the caller to the frozen room. The SIP credential travels in this request and
   * nowhere else: never logged, never echoed into an error.
   */
  transfer(callControlId: string, plan: TelnyxTransferTarget, commandId: string): Promise<TelnyxCommandOutcome> {
    return this.command(callControlId, "transfer", {
      to: plan.uri,
      sip_transport_protocol: transportOf(plan.uri),
      ...(plan.username === "" ? {} : { sip_auth_username: plan.username, sip_auth_password: plan.password }),
      ...(Object.keys(plan.headers).length === 0
        ? {}
        : { custom_headers: Object.entries(plan.headers).map(([name, value]) => ({ name, value })) }),
      client_state: telnyxLegState(callControlId),
      target_leg_client_state: telnyxLegState(callControlId),
      command_id: commandId,
    });
  }

  /** End a call Acalys connected (or tried to): the caller's leg after its transfer failed. */
  hangup(callControlId: string, commandId: string): Promise<TelnyxCommandOutcome> {
    return this.command(callControlId, "hangup", { command_id: commandId });
  }

  /**
   * Forward a refused caller to the number's fallback: a transfer to a phone number, ringing for
   * `timeout_secs` and ended after `time_limit_secs`. Caller ID is Telnyx's default for a transfer,
   * the number that was dialled.
   */
  forward(
    callControlId: string,
    target: { to: string; timeout_secs: number; time_limit_secs: number },
    commandId: string,
  ): Promise<TelnyxCommandOutcome> {
    return this.command(callControlId, "transfer", { ...target, command_id: commandId });
  }

  reject(callControlId: string, reason: TelnyxRejectReason, commandId: string): Promise<TelnyxCommandOutcome> {
    return this.command(callControlId, "reject", { cause: TELNYX_REJECT_CAUSES[reason], command_id: commandId });
  }

  private async command(callControlId: string, action: string, body: Record<string, unknown>): Promise<TelnyxCommandOutcome> {
    try {
      await this.api.request("POST", `/calls/${encodeURIComponent(callControlId)}/actions/${action}`, { body });
      return { kind: "sent" };
    } catch (error) {
      const status = error instanceof TelnyxApiError ? error.status : null;
      // 404: no such call. 422: the call exists but is past taking this command (ended, or
      // already answered). Either way it is not ringing any more.
      if (status === 404 || status === 422) return { kind: "call_gone" };
      if (status === 401 || status === 403) return { kind: "refused" };
      if (status === null || status === 408 || status === 429 || status >= 500) return { kind: "unavailable" };
      return { kind: "refused" };
    }
  }
}
