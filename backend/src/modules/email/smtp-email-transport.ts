import { Injectable, Logger } from "@nestjs/common";
import nodemailer, { type Transporter } from "nodemailer";
import { sanitizeDiagnosticMessage } from "../../common/security/diagnostics.js";
import type { EmailMessage, EmailSendResult, EmailTransport } from "./email-transport.js";

export type SmtpTransportConfig = {
  host: string;
  port: number;
  secure: boolean;
  username: string;
  password: string;
  fromAddress: string;
  fromName: string;
  timeoutMs: number;
};

const REASON_LIMIT = 300;

/**
 * Which SMTP failures are worth another attempt.
 *
 * A 4xx reply is the server saying "not now": greylisting, a full mailbox, a rate limit. A 5xx reply is the
 * server saying "not ever" for this message, and retrying it for hours only delays the dead letter and looks
 * like abuse to the receiving side. Authentication failures are configuration, not weather, so they stop
 * immediately and stay visible.
 */
export function classifySmtpFailure(error: unknown): {
  retryable: boolean;
  statusCode?: number;
  reasonCode: NonNullable<Extract<EmailSendResult, { outcome: "failed" }>["reasonCode"]>;
} {
  const candidate = error as { code?: unknown; responseCode?: unknown } | null;
  const code = typeof candidate?.code === "string" ? candidate.code : undefined;
  const statusCode = typeof candidate?.responseCode === "number" ? candidate.responseCode : undefined;

  if (code === "EAUTH") return { retryable: false, statusCode, reasonCode: "authentication_failed" };
  if (code === "EENVELOPE") return { retryable: false, statusCode, reasonCode: "recipient_refused" };
  if (code === "ETIMEDOUT" || code === "ETIME") return { retryable: true, statusCode, reasonCode: "timeout" };

  if (statusCode !== undefined) {
    if (statusCode >= 500) return { retryable: false, statusCode, reasonCode: "message_rejected" };
    if (statusCode >= 400) return { retryable: true, statusCode, reasonCode: "transport_error" };
  }
  // A connection that never produced a reply: the message may not have been seen at all.
  return { retryable: true, statusCode, reasonCode: "transport_error" };
}

@Injectable()
export class SmtpEmailTransport implements EmailTransport {
  private readonly logger = new Logger(SmtpEmailTransport.name);
  private transporter: Transporter | null = null;

  constructor(private readonly config: SmtpTransportConfig) {
    if (!config.host) throw new Error("SMTP_HOST is required for the smtp email transport");
    if (!config.fromAddress) throw new Error("EMAIL_FROM_ADDRESS is required for the smtp email transport");
  }

  private client(): Transporter {
    if (this.transporter) return this.transporter;
    this.transporter = nodemailer.createTransport({
      host: this.config.host,
      port: this.config.port,
      secure: this.config.secure,
      // Plain credentials would be sent to any server that answers, so an unencrypted hop is refused
      // rather than downgraded. A server without STARTTLS fails loudly instead of leaking the password.
      requireTLS: !this.config.secure,
      auth: this.config.username ? { user: this.config.username, pass: this.config.password } : undefined,
      connectionTimeout: this.config.timeoutMs,
      greetingTimeout: this.config.timeoutMs,
      socketTimeout: this.config.timeoutMs,
    });
    return this.transporter;
  }

  async send(message: EmailMessage, timeoutMs: number): Promise<EmailSendResult> {
    try {
      const info = await this.client().sendMail({
        from: { address: this.config.fromAddress, name: this.config.fromName },
        to: message.to,
        subject: message.subject,
        text: message.text,
        html: message.html,
        // Lets a message in the server's log be traced back to its outbox row without exposing anything else.
        headers: { "X-Acalys-Outbox-Id": message.outboxId },
      });

      const rejected = Array.isArray(info.rejected) ? info.rejected : [];
      if (rejected.length > 0) {
        return {
          outcome: "failed",
          retryable: false,
          reason: "the server refused the recipient",
          reasonCode: "recipient_refused",
        };
      }
      return { outcome: "sent", messageId: typeof info.messageId === "string" ? info.messageId : null };
    } catch (error) {
      const classified = classifySmtpFailure(error);
      // The SMTP error text can echo the envelope and the server's banner; it is redacted like every other
      // third-party diagnostic before it reaches a log or the outbox row.
      const reason = sanitizeDiagnosticMessage(error, { fallback: "smtp delivery failed", limit: REASON_LIMIT });
      this.logger.warn({
        event: "transactional_email_send_failed",
        component: "email_transport",
        transport: "smtp",
        outboxId: message.outboxId,
        retryable: classified.retryable,
        reasonCode: classified.reasonCode,
        statusCode: classified.statusCode,
      });
      void timeoutMs;
      return { outcome: "failed", retryable: classified.retryable, reason, statusCode: classified.statusCode, reasonCode: classified.reasonCode };
    }
  }

  async close(): Promise<void> {
    this.transporter?.close();
    this.transporter = null;
  }
}
