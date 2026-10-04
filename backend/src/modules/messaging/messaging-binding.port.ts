/**
 * A container a provider routes a sender's inbound texts through (SMS phase 3B), and the
 * operations Acalys needs on it -- the provider-neutral half of a provider's messaging profile.
 *
 * Like a carrier application: Acalys owns one per provider account, under a name that is its
 * ownership claim, so a create whose answer was lost is found again by name and adopted, never
 * duplicated. What a binding must be is the adapter's to check and report as drift; the neutral
 * spec carries only what Acalys decides per binding.
 */

export type MessagingBindingSpec = {
  /** The owned name: `acalys-<binding id>`. */
  readonly name: string;
  /** Where the provider delivers the senders' inbound texts. */
  readonly webhookUrl: string;
  /** ISO countries the provider may deliver outbound texts to (a provider-side guard, not policy). */
  readonly allowedDestinations: readonly string[];
};

export type MessagingBindingObservation = {
  readonly remoteId: string;
  /** Stable codes for each setting that differs from what Acalys requires, in a fixed order. */
  readonly drift: readonly string[];
};

/** A sender as the provider routes it: where its inbound texts go, and whether it can text at all. */
export type ProviderSenderRoute = {
  readonly resourceId: string;
  readonly address: string;
  /** The binding the sender is assigned to, or null when none. */
  readonly bindingRemoteId: string | null;
};

export interface MessagingBindingPort {
  /** The binding with exactly this name; throws `MessagingBindingAmbiguousError` for two. */
  find(spec: MessagingBindingSpec): Promise<MessagingBindingObservation | null>;
  /** The binding with this id, or null when it no longer exists. */
  get(remoteId: string, spec: MessagingBindingSpec): Promise<MessagingBindingObservation | null>;
  create(spec: MessagingBindingSpec): Promise<{ remoteId: string }>;
  /** Bring every setting Acalys owns back to what it requires. */
  update(remoteId: string, spec: MessagingBindingSpec): Promise<void>;
  /** Absent already is success. */
  delete(remoteId: string): Promise<void>;
  /** The sender at this E.164 address on the account, or null when the account does not hold it. */
  observeSender(address: string): Promise<ProviderSenderRoute | null>;
  /** Assign the sender to a binding, or (null) take it off whatever binding it is on. */
  assignSender(resourceId: string, bindingRemoteId: string | null): Promise<void>;
}

/** The provider could not be asked (network, timeout, 5xx, 429): says nothing about the binding. */
export class MessagingBindingUnavailableError extends Error {
  constructor() {
    super("The messaging provider could not be reached.");
    this.name = "MessagingBindingUnavailableError";
  }
}

/** The provider refused (credentials, permissions, validation): a person must act. */
export class MessagingBindingRefusedError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = "MessagingBindingRefusedError";
  }
}

/** Two bindings carry Acalys' owned name: stop and wait for a person, never pick one. */
export class MessagingBindingAmbiguousError extends Error {
  constructor() {
    super("messaging_binding_duplicated");
    this.name = "MessagingBindingAmbiguousError";
  }
}

export function messagingBindingName(bindingId: string): string {
  return `acalys-${bindingId}`;
}
