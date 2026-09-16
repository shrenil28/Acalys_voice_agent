/**
 * Production readiness R3, slice 1: the seam every transactional message leaves through.
 *
 * Owner decision (16 September 2026): generic SMTP, behind this interface, with a durable outbox in front of
 * it. The interface exists so the outbox never learns SMTP, and so development and tests can run the whole
 * path without a mail server.
 *
 * A failure says whether retrying could succeed. A refused recipient or a rejected message is permanent and
 * dead-letters immediately; a timeout, a closed connection or a 4xx greylisting answer is retryable. Guessing
 * that distinction inside the publisher would mean retrying a permanent rejection for hours.
 */
export type EmailSendResult =
  | { outcome: "sent"; messageId: string | null }
  | {
      outcome: "failed";
      retryable: boolean;
      reason: string;
      /** The SMTP reply code where the server gave one, absent when no reply was received. */
      statusCode?: number;
      reasonCode?: "recipient_refused" | "message_rejected" | "authentication_failed" | "timeout" | "transport_error";
    };

export type EmailMessage = {
  to: string;
  subject: string;
  text: string;
  html?: string;
  /** Threaded back to the outbox row, so a message in a mail server's log can be traced to its cause. */
  outboxId: string;
};

export interface EmailTransport {
  send(message: EmailMessage, timeoutMs: number): Promise<EmailSendResult>;
  /** Released on shutdown. A transport that holds no resources returns immediately. */
  close(): Promise<void>;
}

export const EMAIL_TRANSPORT = Symbol("EMAIL_TRANSPORT");
