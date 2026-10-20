export type AnswerSettlement =
  | { readonly kind: "answered" }
  | { readonly kind: "not_answered"; readonly code: string }
  | { readonly kind: "inconclusive" };

export type CarrierLifecycleObservation = {
  readonly settlement: AnswerSettlement;
  readonly terminal?: {
    readonly connected: boolean;
    readonly endedReason: string;
  };
};

export type CarrierWebhookEventKind = "inbound_call" | "voice_status" | "call_refer" | "call_cost";

/**
 * A carrier request as it arrived, in the one of two forms carriers use.
 *
 * - `form`: one URL per event kind, a form body the carrier signs together with the URL
 *   (Twilio). The route names the kind; the controller parses the body strictly first.
 * - `signed_body`: a JSON body authenticated byte for byte (Telnyx signs it; Vonage's JWT carries
 *   its hash). The body names the kind (or, for Vonage, the route does), and the adapter must see
 *   the exact bytes, so it parses them itself.
 * - `api_confirmed`: an unsigned request (Cloudonix), believed only once the carrier's own API,
 *   read with the account's credentials, confirms the call it names.
 *
 * Each adapter accepts the form its carrier uses and rejects the others.
 */
export type CarrierWebhookRequest =
  | {
      readonly form: "form";
      readonly eventKind: CarrierWebhookEventKind;
      readonly canonicalUrl: string;
      readonly signature: string;
      readonly params: Readonly<Record<string, string>>;
      /** Other signature headers (lower-cased), for carriers that sign with more than one (Plivo's nonce). */
      readonly headers?: Readonly<Record<string, string | undefined>>;
      /**
       * Which of a carrier's routes for this kind the request came to, when it has more than one
       * (Plivo reports call progress both to the hangup URL and to a `<Dial>` callback).
       */
      readonly variant?: string;
    }
  | {
      readonly form: "signed_body";
      readonly rawBody: Buffer;
      /** Header names lower-cased. */
      readonly headers: Readonly<Record<string, string | undefined>>;
      /** When Acalys received it: the replay window is measured from here. */
      readonly receivedAt: Date;
      /**
       * Which of a carrier's routes the request came to, for a carrier with a route per kind of
       * request (Vonage's answer, event and connect-leg URLs) whose body alone does not say.
       */
      readonly variant?: string;
    }
  | {
      /**
       * An unsigned request, authenticated only by confirming what it claims against the
       * carrier's own API with the account's credentials (Cloudonix): the session it names must
       * exist on this account and be executing `applicationUrl`, Acalys' own application.
       */
      readonly form: "api_confirmed";
      readonly eventKind: CarrierWebhookEventKind;
      readonly applicationUrl: string;
      readonly params: Readonly<Record<string, string>>;
      /** Header names lower-cased. */
      readonly headers: Readonly<Record<string, string | undefined>>;
      readonly variant?: string;
    };

/**
 * Provider-neutral, versioned facts emitted only after carrier authentication succeeds.
 * Raw provider bodies never cross this boundary.
 */
export type NormalizedCarrierWebhookEvent =
  | {
      readonly schemaVersion: 1;
      readonly kind: "inbound_call";
      readonly provider: string;
      readonly accountIdentifier: string;
      readonly providerCallId: string;
      readonly to: string;
      readonly from: string;
      /**
       * The carrier-side application the call arrived through, for carriers that route by one
       * (a Telnyx Call Control application). Compared against the application Acalys owns.
       */
      readonly carrierApplicationId?: string;
    }
  | {
      readonly schemaVersion: 1;
      readonly kind: "voice_status";
      readonly provider: string;
      readonly accountIdentifier: string;
      readonly providerCallId: string;
      readonly observation: CarrierLifecycleObservation;
      readonly carrierApplicationId?: string;
      /**
       * What the leg this event reports cost, for a carrier that prices a leg on the event that
       * ends it (Vonage's `completed`). Kept once per leg; the call's price is their sum.
       */
      readonly cost?: { readonly providerLegId: string; readonly micros: number; readonly currency: string; readonly billedSeconds: number | null };
    }
  | {
      readonly schemaVersion: 1;
      /** The carrier asking what to do with a SIP REFER sent on a call's media leg. */
      readonly kind: "call_refer";
      readonly provider: string;
      readonly accountIdentifier: string;
      readonly providerCallId: string;
      /** The call the referred leg belongs to, when the carrier names it separately. */
      readonly parentProviderCallId: string | null;
      /** The REFER's target, as the carrier reports it. Matched, never trusted. */
      readonly target: string;
    }
  | {
      readonly schemaVersion: 1;
      /** What one leg of a call cost, reported by the carrier after the leg ended (Telnyx). */
      readonly kind: "call_cost";
      readonly provider: string;
      readonly accountIdentifier: string;
      /** The CALLER's leg: the call this cost belongs to. */
      readonly providerCallId: string;
      /** The leg that cost it: the caller's own, or one Acalys placed for the call. */
      readonly providerLegId: string;
      readonly carrierApplicationId?: string;
      readonly cost: { readonly micros: number; readonly currency: string; readonly billedSeconds: number | null };
    };

/**
 * What the carrier event ledger records about an authenticated event: never the raw body.
 *
 * `identity` is how a redelivery is recognised as the same event. It is a provider event id
 * ONLY when the provider SIGNS one; otherwise a digest of the signed content, because an
 * unsigned id (a header) can be chosen by anyone replaying a signed body.
 */
export type CarrierEventEvidence = {
  readonly identity: {
    readonly source: "provider_event_id" | "canonical_digest";
    readonly key: string;
  };
  /** The provider's own per-call ordering, when it sends one. */
  readonly sequence: number | null;
  /** When the provider says the event happened, when it says so. */
  readonly occurredAt: Date | null;
  /**
   * Provider-neutral, redacted facts: closed vocabularies, counts and codes. No phone number,
   * name, address, credential or free provider text ever appears here.
   */
  readonly facts: CarrierEventFacts;
};

export type CarrierEventFacts =
  | { readonly schemaVersion: 1; readonly kind: "inbound_call" }
  | { readonly schemaVersion: 1; readonly kind: "call_refer" }
  | {
      readonly schemaVersion: 1;
      readonly kind: "call_cost";
      readonly micros: number;
      readonly currency: string;
      readonly billedSeconds: number | null;
    }
  | {
      readonly schemaVersion: 1;
      readonly kind: "voice_status";
      readonly status: CarrierCallStatus;
      readonly durationSeconds: number | null;
      readonly sipResponseCode: number | null;
      readonly answeredBy: CarrierAnsweredBy | null;
    };

export type CarrierCallStatus =
  | "queued" | "initiated" | "ringing" | "in-progress" | "completed" | "busy" | "no-answer"
  | "canceled" | "failed" | "other";

export type CarrierAnsweredBy =
  | "human" | "machine_start" | "machine_end_beep" | "machine_end_silence" | "machine_end_other"
  | "fax" | "unknown";

/**
 * For a carrier whose signature covers the URL and a nonce but not the body (Vobiz): the nonce,
 * and a digest of the whole request it must stay bound to. The authentication path claims it
 * before anything else happens, and refuses the request if the nonce was first seen with a
 * different request. Absent for carriers that sign what they send.
 */
export type CarrierReplayGuard = {
  readonly nonce: string;
  /** SHA-256 hex of everything the carrier sent: route, form and signature. */
  readonly requestDigest: string;
};

export type CarrierWebhookAuthenticationResult =
  | {
      readonly kind: "authenticated";
      readonly event: NormalizedCarrierWebhookEvent;
      readonly evidence: CarrierEventEvidence;
      readonly replayGuard?: CarrierReplayGuard;
    }
  /**
   * Genuine, and about nothing Acalys acts on (a leg Acalys placed, a progress event it does not
   * use). Acknowledged, never recorded as a call fact.
   */
  | {
      readonly kind: "authenticated_ignored";
      readonly identity: CarrierEventEvidence["identity"];
      readonly replayGuard?: CarrierReplayGuard;
    }
  | { readonly kind: "rejected" };

export interface CarrierWebhookAdapter {
  readonly eventKinds: readonly CarrierWebhookEventKind[];
  authenticateAndNormalize(
    input: CarrierWebhookRequest,
  ): CarrierWebhookAuthenticationResult | Promise<CarrierWebhookAuthenticationResult>;
}
