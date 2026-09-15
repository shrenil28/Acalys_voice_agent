import type { AppEnv } from "../../../config/env.js";

/**
 * What this deployment can actually do, as opposed to what it has code for.
 *
 * The distinction is the whole point. Round 4A.1 implements the durable recording lifecycle in
 * full, but a physical output sink does not exist yet -- and a deployment configured with
 * `recordingEnabled = true` must not be allowed to look operational because the code is
 * present. `recordingRuntime: "implemented"` and `recordingOperational: false` are both true
 * at the same time, and saying so is more useful than picking one.
 */
export type RuntimeCapabilityReport = {
  readonly realtime: "available" | "unavailable";
  readonly recordingRuntime: "implemented";
  readonly recordingStorage: "available" | "unavailable";
  readonly recordingEgress: "available" | "unavailable";
  /** The only field an operator needs: can this deployment produce a recording, yes or no. */
  readonly recordingOperational: boolean;
  /** Whether this deployment can dial an outbound phone Call. */
  readonly outboundPhone: "available" | "unavailable";
  readonly blockers: readonly string[];
};

/**
 * There is no production `RecordingStorage` implementation in this build.
 *
 * When one lands (Round 4A.2) this becomes a real configuration check. Until then it is a
 * constant, deliberately: a value derived from configuration would imply that setting an
 * environment variable could make recording work, and it cannot.
 */
const PRODUCTION_RECORDING_STORAGE_IMPLEMENTED = false;

/**
 * There is no outbound phone transport in this build: the LiveKit transport provisions a runtime room and
 * never creates an outbound SIP participant. A constant for the same reason as storage above -- no
 * configuration can make dialing work (production readiness R4).
 */
const OUTBOUND_PHONE_TRANSPORT_IMPLEMENTED = false;

export function runtimeCapabilityReport(config: AppEnv): RuntimeCapabilityReport {
  const realtime = config.RUNTIME_REALTIME_PROVIDER === "livekit" ? "available" : "unavailable";
  const recordingStorage = PRODUCTION_RECORDING_STORAGE_IMPLEMENTED ? "available" : "unavailable";
  // Egress needs both a reachable LiveKit and somewhere to write. Without a sink there is no
  // such thing as a startable Egress, so this can never be "available" ahead of storage.
  const recordingEgress = realtime === "available" && recordingStorage === "available"
    ? "available"
    : "unavailable";

  const blockers: string[] = [];
  if (realtime !== "available") blockers.push("realtime_provider_not_configured");
  if (recordingStorage !== "available") blockers.push("recording_storage_not_implemented");
  if (recordingEgress !== "available") blockers.push("recording_egress_unavailable");
  const outboundPhone = OUTBOUND_PHONE_TRANSPORT_IMPLEMENTED ? "available" : "unavailable";
  if (outboundPhone !== "available") blockers.push("outbound_phone_transport_not_implemented");

  return {
    realtime,
    recordingRuntime: "implemented",
    recordingStorage,
    recordingEgress,
    recordingOperational: recordingEgress === "available" && recordingStorage === "available",
    outboundPhone,
    blockers,
  };
}
