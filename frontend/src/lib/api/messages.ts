import { api } from "./client";

/** One SMS sent or received on an organization number (T7 4a). `body` is null once cleared. */
export type SmsMessage = {
  id: string;
  /** Null only for a sender that is not one of the organization's numbers. */
  phoneNumberId: string | null;
  /** The sending identity (messaging endpoint) of the text. */
  endpointId: string | null;
  direction: "outbound" | "inbound";
  from: string;
  to: string;
  body: string | null;
  bodyPurged: boolean;
  state: "requested" | "outcome_unknown" | "queued" | "sent" | "delivered" | "undelivered" | "failed" | "received";
  failureCode: string | null;
  carrierErrorCode: number | null;
  /** The provider's own error code as opaque text; `failureCode` carries the meaning. */
  providerErrorCode: string | null;
  source: "api" | "tool" | "inbound";
  callId: string | null;
  createdAt: string;
  sentAt: string | null;
  deliveredAt: string | null;
  /** What the carrier charged, once it said. `unavailable` is never a guessed or zero price. */
  price: { state: "pending" | "priced" | "unavailable"; micros: number | null; currency: string | null };
};

export const messagesApi = {
  /** The newest texts on one number. */
  listForNumber: (phoneNumberId: string, signal?: AbortSignal, limit = 20) =>
    api.get<{ items: SmsMessage[]; nextCursor: string | null }>(
      `/messages?limit=${limit}&phoneNumberId=${encodeURIComponent(phoneNumberId)}`, { signal },
    ),
};
