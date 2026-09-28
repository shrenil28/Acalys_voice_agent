import type { OutboundTrunkDesiredSpec, OutboundTrunkObservation } from "./outbound-trunk-spec.js";

/**
 * The two provider surfaces an outbound trunk binding administers, each as narrow as it needs
 * to be. Neither offers an idempotency key, which is why every creation is preceded by an
 * observation and every remote object carries an ownership claim: a create whose response was
 * lost is found and adopted by the next pass rather than repeated.
 */

/** The carrier half: an Elastic SIP trunk and the credential list it authenticates against. */
export interface CarrierSipTerminationPort {
  observe(names: {
    trunkFriendlyName: string;
    credentialListFriendlyName: string;
  }): Promise<OutboundTrunkObservation["carrier"]>;
  createTrunk(input: { friendlyName: string; domainName: string; transferMode: string }): Promise<{ sid: string }>;
  setTrunkTransferMode(trunkSid: string, transferMode: string): Promise<void>;
  createCredentialList(friendlyName: string): Promise<{ sid: string }>;
  addCredential(credentialListSid: string, username: string, password: string): Promise<void>;
  removeCredential(credentialListSid: string, username: string): Promise<void>;
  attachCredentialList(trunkSid: string, credentialListSid: string): Promise<void>;
  deleteTrunk(trunkSid: string): Promise<void>;
  deleteCredentialList(credentialListSid: string): Promise<void>;
}

/**
 * The carrier half on Telnyx: one outbound voice profile (which destinations may be called, and
 * that calls are allowed at all) and one credential connection per credential generation (the
 * username and password LiveKit authenticates with), each attached to the profile.
 *
 * A generation per connection is what makes rotation gap-free on a carrier whose connection
 * holds exactly one credential: the next generation's connection is created beside the
 * current one, LiveKit moves onto it, and only then is the old one deleted.
 */
export type TelnyxProfileObservation = {
  readonly id: string;
  readonly name: string;
  readonly destinations: readonly string[];
  readonly enabled: boolean;
};

export type TelnyxCredentialObservation = {
  readonly id: string;
  readonly name: string;
  readonly userName: string;
  readonly profileId: string | null;
  readonly active: boolean;
  readonly sipUriCalling: string;
};

export interface TelnyxTerminationPort {
  /** The profile with exactly this name; throws `OutboundTrunkAmbiguityError` for two. */
  findProfile(name: string): Promise<TelnyxProfileObservation | null>;
  createProfile(input: { name: string; destinations: readonly string[] }): Promise<{ id: string }>;
  updateProfile(id: string, input: { destinations: readonly string[] }): Promise<void>;
  deleteProfile(id: string): Promise<void>;
  /** Credential connections whose name starts with `namePrefix` (exactly, case included). */
  listCredentials(namePrefix: string): Promise<TelnyxCredentialObservation[]>;
  createCredential(input: { name: string; userName: string; password: string; profileId: string }): Promise<{ id: string }>;
  /** Attach to the profile, activate, close inbound SIP-URI calling, and set the password. */
  repairCredential(id: string, input: { profileId: string; password: string }): Promise<void>;
  deleteCredential(id: string): Promise<void>;
}

/** The media half: one LiveKit outbound trunk, found by ownership metadata. */
export interface LiveKitOutboundTrunkPort {
  observe(bindingId: string): Promise<OutboundTrunkObservation["livekit"]["trunk"]>;
  create(spec: OutboundTrunkDesiredSpec, authPassword: string): Promise<{ id: string }>;
  /** Whole-object update: anything the spec does not mention is reset, not left in place. */
  update(trunkId: string, spec: OutboundTrunkDesiredSpec, authPassword: string): Promise<void>;
  delete(trunkId: string): Promise<void>;
}

/**
 * A provider could not be reached, timed out, throttled us, or failed on its side.
 *
 * Retryable -- and, for a WRITE, ambiguous: the request may have been applied. Callers never
 * repeat a create on this error; the next pass observes first and adopts what it finds.
 */
export class OutboundTrunkUnavailableError extends Error {
  constructor(public readonly side: "carrier" | "livekit") {
    super(`${side} was unavailable`);
    this.name = "OutboundTrunkUnavailableError";
  }
}

/** The provider refused the request; repeating it cannot help. A person has to act. */
export class OutboundTrunkRefusedError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = "OutboundTrunkRefusedError";
  }
}

/** The object named is already gone. For a delete, that is success. */
export class OutboundTrunkObjectGoneError extends Error {
  constructor() {
    super("remote object absent");
    this.name = "OutboundTrunkObjectGoneError";
  }
}

/** More than one remote object carries this binding's claim; guessing a winner is unsafe. */
export class OutboundTrunkAmbiguityError extends Error {
  constructor(public readonly reason: string) {
    super(`outbound trunk configuration is ambiguous: ${reason}`);
    this.name = "OutboundTrunkAmbiguityError";
  }
}

/**
 * One classification for both providers' HTTP-shaped failures. Messages and bodies are never
 * carried forward: a provider error can quote the authenticated request that produced it.
 */
export function classifyProviderFailure(
  side: "carrier" | "livekit",
  error: unknown,
  refusedCode: string,
): Error {
  if (error instanceof OutboundTrunkAmbiguityError
    || error instanceof OutboundTrunkRefusedError
    || error instanceof OutboundTrunkUnavailableError
    || error instanceof OutboundTrunkObjectGoneError) {
    return error;
  }
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status !== "number") return new OutboundTrunkUnavailableError(side);
  if (status === 404) return new OutboundTrunkObjectGoneError();
  if (status === 408 || status === 429 || status >= 500) return new OutboundTrunkUnavailableError(side);
  if (status === 401 || status === 403) return new OutboundTrunkRefusedError(`${side}_permission_denied`);
  if (status === 409) return new OutboundTrunkRefusedError(`${side}_conflict`);
  return new OutboundTrunkRefusedError(refusedCode);
}
