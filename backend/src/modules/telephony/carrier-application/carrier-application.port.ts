import { createHash } from "node:crypto";

/**
 * A carrier call-control application Acalys owns in a tenant's carrier account: the object a
 * carrier delivers a number's calls through, which names the one URL its events go to.
 *
 * Only what Acalys decides per application is here -- its name (the ownership claim) and its
 * events URL. Everything else an adapter sets is a constant of that carrier's integration
 * (webhook format, first-command timeout, redaction), which the adapter enforces and reports as
 * drift, so the neutral contract never grows a carrier's settings vocabulary.
 */
export type CarrierApplicationDesiredSpec = {
  readonly name: string;
  readonly eventsUrl: string;
  /**
   * For carriers that deliver calls as SIP to a fixed destination (Exotel): where, as
   * `host:port;transport=…`. The organization's LiveKit SIP host, so a project move is drift.
   * Absent for carriers answered by webhook.
   */
  readonly sipDestination?: string;
};

export type CarrierApplicationObservation = {
  readonly id: string;
  /** Stable codes for each setting that differs from what Acalys requires, in a fixed order. */
  readonly drift: readonly string[];
};

export interface CarrierApplicationPort {
  /** The application with exactly this name; throws `OutboundTrunkAmbiguityError` for two. */
  find(spec: CarrierApplicationDesiredSpec): Promise<CarrierApplicationObservation | null>;
  /** The application with this carrier id, or null when it no longer exists. */
  get(id: string, spec: CarrierApplicationDesiredSpec): Promise<CarrierApplicationObservation | null>;
  create(spec: CarrierApplicationDesiredSpec): Promise<{ id: string }>;
  /** Bring every setting Acalys owns back to what it requires. */
  update(id: string, spec: CarrierApplicationDesiredSpec): Promise<void>;
  /** Absent already is success. */
  delete(id: string): Promise<void>;
}

/** The name the remote application carries: found again by it after a lost create response. */
export function carrierApplicationName(applicationId: string): string {
  return `acalys-${applicationId}`;
}

export function carrierApplicationSpec(input: {
  applicationId: string;
  provider: string;
  publicBaseUrl: string;
  sipDestination?: string;
}): CarrierApplicationDesiredSpec {
  const base = input.publicBaseUrl.replace(/\/+$/, "");
  return {
    name: carrierApplicationName(input.applicationId),
    eventsUrl: `${base}/carrier/${input.provider}/events/${input.applicationId}`,
    ...(input.sipDestination === undefined ? {} : { sipDestination: input.sipDestination }),
  };
}

/** Where a SIP-routed carrier's application sends calls: the LiveKit SIP host, over TCP. */
export function carrierSipDestination(sipEndpointHost: string): string {
  return `${sipEndpointHost}:5060;transport=tcp`;
}

/**
 * The revision of what Acalys asks for. The adapter's constant settings are versioned in the
 * tag, so changing one of them re-applies every application rather than leaving old ones as
 * they were.
 */
export function carrierApplicationRevision(provider: string, settingsVersion: string, spec: CarrierApplicationDesiredSpec): string {
  return createHash("sha256")
    .update(JSON.stringify([
      "carrier-application.v1", provider, settingsVersion, spec.name, spec.eventsUrl,
      // Appended only when present, so every webhook carrier's recorded revision is unchanged.
      ...(spec.sipDestination === undefined ? [] : [spec.sipDestination]),
    ]), "utf8")
    .digest("hex");
}
