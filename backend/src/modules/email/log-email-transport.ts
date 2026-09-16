import { Injectable, Logger } from "@nestjs/common";
import type { EmailMessage, EmailSendResult, EmailTransport } from "./email-transport.js";

/**
 * The development and test transport: it opens no socket and reaches nobody.
 *
 * It records that a message would have been sent, WITHOUT its body. Verification and reset bodies carry live
 * links, and a developer's terminal and log files are not where those belong. The recipient is kept, because
 * a developer needs to see which address a flow chose; `sentMessages` lets a test assert on what was handed
 * over without reading any log.
 *
 * Production refuses to boot with this transport (see the environment configuration).
 */
@Injectable()
export class LogEmailTransport implements EmailTransport {
  private readonly logger = new Logger(LogEmailTransport.name);
  readonly sentMessages: EmailMessage[] = [];

  async send(message: EmailMessage): Promise<EmailSendResult> {
    this.sentMessages.push(message);
    this.logger.log({
      event: "transactional_email_logged",
      component: "email_transport",
      transport: "log",
      outboxId: message.outboxId,
      recipient: message.to,
      subject: message.subject,
    });
    return { outcome: "sent", messageId: null };
  }

  async close(): Promise<void> {
    // Nothing is held open.
  }
}
