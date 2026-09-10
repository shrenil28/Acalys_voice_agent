export type WebhookDeliveryResult =
  | { outcome: "delivered"; statusCode: number }
  | {
      outcome: "failed";
      retryable: boolean;
      reason: string;
      /** Present for an HTTP response, absent when no trustworthy response was received. */
      statusCode?: number;
      reasonCode?: "unsafe_destination" | "redirect_refused" | "http_status" | "timeout" | "transport_error";
    };

/**
 * Sends one signed webhook POST. Implementations own destination safety (SSRF), timeouts, and
 * redirect handling -- a 3xx is always a failure, never auto-followed, because re-validating a
 * redirect target adds another window for DNS-rebinding-style bypass this module isn't built to
 * close yet.
 */
export interface WebhookSender {
  send(input: {
    url: string;
    body: string;
    headers: Record<string, string>;
    timeoutMs: number;
    networkRoute?: "default" | "static-egress";
  }): Promise<WebhookDeliveryResult>;
}

export const WEBHOOK_SENDER = Symbol("WEBHOOK_SENDER");
