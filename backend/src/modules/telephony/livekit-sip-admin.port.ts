import type { LiveKitSipDesiredSpec, LiveKitSipObservation } from "./livekit-sip-spec.js";

/**
 * The SIP administration surface Acalys needs, and nothing else.
 *
 * A narrow port rather than the LiveKit client itself, for two reasons that both matter here.
 * Provisioning has crash windows that only a fake can reproduce -- "the trunk was created and
 * the process died before the local write" is not a scenario a real project can be asked to
 * produce on demand. And the port is the seam that keeps SIP administration out of the ringing
 * path by construction: nothing on that path is given one.
 *
 * Every method is expected to be idempotent from the CALLER's point of view only in the sense
 * that the caller re-reads before creating. The provider offers no idempotency key, which is
 * exactly why `list*` exists here and why remote objects carry Acalys ownership metadata.
 */
export interface LiveKitSipAdminPort {
  /** Everything Acalys can see in this project, as the shape the reconciler compares against. */
  observe(bindingId: string): Promise<LiveKitSipObservation>;

  createInboundTrunk(spec: LiveKitSipDesiredSpec, authPassword: string): Promise<{ trunkId: string }>;

  /** Repairs the fields that can drift without recreating the trunk. */
  updateInboundTrunk(
    trunkId: string,
    spec: LiveKitSipDesiredSpec,
    authPassword: string,
  ): Promise<void>;

  deleteInboundTrunk(trunkId: string): Promise<void>;

  createDispatchRule(spec: LiveKitSipDesiredSpec, trunkId: string): Promise<{ dispatchRuleId: string }>;

  deleteDispatchRule(dispatchRuleId: string): Promise<void>;
}

/** Raised when a project holds remote objects Acalys cannot safely act on. */
export class SipAdminAmbiguityError extends Error {
  constructor(public readonly reason: string) {
    super(`LiveKit SIP configuration is ambiguous: ${reason}`);
    this.name = "SipAdminAmbiguityError";
  }
}
