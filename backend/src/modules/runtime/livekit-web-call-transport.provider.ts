import { ApiError } from "../../common/errors/api-error.js";
import { env } from "../../config/env.js";
import type {
  CallTransportProvider, TransportCancelResult, TransportDispatchInput, TransportDispatchResult, TransportStatusResult,
} from "../calls/call-transport-provider.js";
import { telephonySupports } from "../telephony/providers/telephony-provider-specs.js";
import type { OutboundDialService } from "../telephony/outbound/outbound-dial.service.js";
import { RuntimeProvisioningService } from "./runtime-provisioning.service.js";
import type { RuntimeMediaReleaseService } from "./runtime-media-release.service.js";

/**
 * The LiveKit transport: a runtime room for every Call, plus -- for outbound phone Calls, when
 * this deployment has outbound calling switched on -- one PSTN dial placed into that room by the
 * media worker once its agent is there.
 */
export class LiveKitWebCallTransportProvider implements CallTransportProvider {
  constructor(
    private readonly runtime: RuntimeProvisioningService,
    private readonly dials?: OutboundDialService,
    private readonly media?: RuntimeMediaReleaseService,
  ) {}

  /** Hangs up what ended without its worker hanging it up. */
  async maintain(): Promise<void> {
    await this.media?.sweep(50);
  }

  get capabilities() {
    return {
      idempotentDispatch: "guaranteed" as const,
      // Read per decision rather than fixed at construction, so the deployment flag is the one
      // switch. Without a dial service this transport provisions rooms only and cannot dial.
      outboundPhone: this.dials && env().TELEPHONY_OUTBOUND_ENABLED ? "supported" as const : "unsupported" as const,
      outboundPhoneCallerSource: "carrier_account" as const,
    };
  }

  async dispatch(input: TransportDispatchInput): Promise<TransportDispatchResult> {
    try {
      const session = await this.runtime.provision(input);
      return { outcome: "dispatched", providerDispatchId: session.id };
    } catch (error) {
      if (error instanceof ApiError) {
        return { outcome: "failed", retryable: error.retryable, code: error.code, message: error.message };
      }
      return { outcome: "failed", retryable: true, code: "runtime_provision_failed", message: "Runtime provisioning failed." };
    }
  }

  /**
   * A runtime that is running is not yet a Call in progress when it is still dialing: the Call
   * is `ringing` until the callee answers. A dial that settled without an answer reports nothing
   * new here -- the worker ends the runtime with that outcome, and completion carries it.
   */
  async getStatus(input: { providerIdempotencyKey: string; providerDispatchId: string | null }): Promise<TransportStatusResult> {
    const status = await this.runtime.status(input.providerIdempotencyKey, input.providerDispatchId);
    if (status.status !== "in_progress" || !this.dials) return status;
    const dial = await this.dials.attemptStateForDispatch(input.providerIdempotencyKey);
    if (dial === null || dial === "answered") return status;
    if (dial === "dialing") return { status: "ringing" };
    return { status: "unknown" };
  }

  async cancel(input: { providerIdempotencyKey: string; providerDispatchId: string | null }): Promise<TransportCancelResult> {
    const outcome = await this.runtime.cleanup(input.providerIdempotencyKey, input.providerDispatchId);
    return { outcome };
  }
}

/** Whether a provider may carry outbound phone Calls on this deployment at all. */
export function outboundCallingAvailableFor(providerKey: string): boolean {
  return env().TELEPHONY_OUTBOUND_ENABLED && telephonySupports(providerKey, "outboundVoice");
}
