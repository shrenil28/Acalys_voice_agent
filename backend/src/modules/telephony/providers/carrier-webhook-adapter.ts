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

export type CarrierWebhookEventKind = "inbound_call" | "voice_status";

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
    }
  | {
      readonly schemaVersion: 1;
      readonly kind: "voice_status";
      readonly provider: string;
      readonly accountIdentifier: string;
      readonly providerCallId: string;
      readonly observation: CarrierLifecycleObservation;
    };

export type CarrierWebhookAuthenticationResult =
  | { readonly kind: "authenticated"; readonly event: NormalizedCarrierWebhookEvent }
  | { readonly kind: "rejected" };

export interface CarrierWebhookAdapter {
  readonly eventKinds: readonly CarrierWebhookEventKind[];
  authenticateAndNormalize(input: {
    eventKind: CarrierWebhookEventKind;
    canonicalUrl: string;
    signature: string;
    params: Readonly<Record<string, string>>;
  }): CarrierWebhookAuthenticationResult | Promise<CarrierWebhookAuthenticationResult>;
}
