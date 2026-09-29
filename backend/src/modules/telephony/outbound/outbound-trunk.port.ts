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

/**
 * The carrier half on Plivo Zentrunk: per credential generation, one credential (username and
 * password) and one outbound trunk that authenticates with it. A Zentrunk trunk holds exactly one
 * credential and has its own domain, so a rotation is a new trunk-and-credential pair beside the
 * current one; LiveKit moves to the new domain and credential in one update, and only then is
 * the old pair deleted.
 */
export type PlivoTrunkObservation = {
  readonly id: string;
  readonly name: string;
  readonly domain: string;
  readonly enabled: boolean;
  readonly direction: string;
  readonly credentialId: string | null;
};

export type PlivoCredentialObservation = {
  readonly id: string;
  readonly name: string;
  readonly username: string;
};

export interface PlivoTerminationPort {
  /** Trunks whose name starts with `namePrefix` exactly. */
  listTrunks(namePrefix: string): Promise<PlivoTrunkObservation[]>;
  createTrunk(input: { name: string; credentialId: string }): Promise<{ id: string }>;
  /** Enable the trunk, keep it outbound, and point it at `credentialId`. */
  repairTrunk(id: string, input: { credentialId: string }): Promise<void>;
  deleteTrunk(id: string): Promise<void>;
  /** Credentials whose name starts with `namePrefix` exactly. */
  listCredentials(namePrefix: string): Promise<PlivoCredentialObservation[]>;
  createCredential(input: { name: string; username: string; password: string }): Promise<{ id: string }>;
  /** Plivo never returns a password, so a credential not yet credited is re-given it. */
  setCredentialPassword(id: string, password: string): Promise<void>;
  deleteCredential(id: string): Promise<void>;
}

export type VobizTrunkObservation = {
  readonly id: string;
  readonly name: string;
  readonly domain: string;
  readonly enabled: boolean;
  readonly direction: string;
};

export type VobizCredentialObservation = {
  readonly id: string;
  readonly username: string;
  readonly enabled: boolean;
};

/**
 * Vobiz termination: one trunk per binding, found by its exact name, and SIP credentials that
 * are account-scoped (any of the account's credentials authenticates on any of its trunks), so
 * each generation is only a credential, recognised by its owned username.
 */
export interface VobizTerminationPort {
  /** The trunk with exactly this name; throws `OutboundTrunkAmbiguityError` for two. */
  findTrunk(name: string): Promise<VobizTrunkObservation | null>;
  createTrunk(input: { name: string }): Promise<{ id: string }>;
  /** Enable the trunk under its owned name. */
  repairTrunk(id: string, input: { name: string }): Promise<void>;
  deleteTrunk(id: string): Promise<void>;
  /** Every credential whose username starts with `usernamePrefix`. */
  listCredentials(usernamePrefix: string): Promise<VobizCredentialObservation[]>;
  createCredential(input: { username: string; password: string }): Promise<{ id: string }>;
  /** Vobiz never returns a password, so a credential not yet credited is re-given it (and enabled). */
  setCredentialPassword(id: string, password: string): Promise<void>;
  deleteCredential(id: string): Promise<void>;
}

export type ExotelCredentialObservation = {
  readonly id: string;
  readonly username: string;
};

/**
 * Exotel termination: digest credentials on the SIP trunk Acalys owns in the account (its
 * carrier application), one per generation, recognised by the owned username. The trunk itself
 * belongs to the application and is never created or deleted here.
 */
export interface ExotelTerminationPort {
  /** Every credential on the trunk whose username starts with `usernamePrefix`. */
  listCredentials(trunkSid: string, usernamePrefix: string): Promise<ExotelCredentialObservation[]>;
  createCredential(trunkSid: string, input: { username: string; password: string; friendlyName: string }): Promise<{ id: string }>;
  /** Exotel never returns a password, so a credential not yet credited is re-given it. */
  setCredentialPassword(trunkSid: string, id: string, password: string): Promise<void>;
  deleteCredential(trunkSid: string, id: string): Promise<void>;
}

/**
 * Cloudonix termination: nothing is created at Cloudonix. LiveKit dials the domain's auto alias,
 * read from the domain on every pass (the alias is a bearer secret, never stored by Acalys).
 */
export interface CloudonixTerminationPort {
  /** The domain's `auto` alias (the label before `.sip.cloudonix.net`), or null when it has none. */
  inboundAlias(): Promise<string | null>;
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
