import { ApiError } from "../../common/errors/api-error.js";
import type { VoicemailDetection } from "./assistant.schemas.js";

/**
 * A voicemail detection plan must name a detector this deployment can actually run.
 *
 * `runtime` works on every transport Acalys carries calls over. `carrier` needs a transport
 * whose carrier reports answering-machine outcomes; calls are placed through SIP trunks today,
 * which carry no such report, so a published Assistant with it would promise detection that
 * never happens. It stays in the contract for the transport adapter that adds it.
 */
export function assertVoicemailDetectionPublishable(snapshot: {
  readonly advanced: { readonly voicemailDetection?: VoicemailDetection };
}): void {
  const plan = snapshot.advanced.voicemailDetection ?? "off";
  if (plan === "off" || plan.detector === "runtime") return;
  throw new ApiError(
    422,
    "VOICEMAIL_DETECTOR_UNAVAILABLE",
    "Carrier answering-machine detection is not available for the transports this deployment uses. Use the runtime detector.",
    { detector: plan.detector },
  );
}
