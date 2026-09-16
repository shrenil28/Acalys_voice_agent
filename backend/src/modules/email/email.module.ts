import { Module } from "@nestjs/common";
import { Database } from "../../common/db/database.js";
import { env } from "../../config/env.js";
import { EMAIL_TRANSPORT, type EmailTransport } from "./email-transport.js";
import { EmailOutboxPublisherService, defaultEmailPublisherConfig } from "./email-outbox-publisher.service.js";
import { LogEmailTransport } from "./log-email-transport.js";
import { SmtpEmailTransport } from "./smtp-email-transport.js";
import { TransactionalEmailService } from "./transactional-email.service.js";

/**
 * Production readiness R3, slice 1.
 *
 * The transport is chosen once, from configuration: `smtp` in a deployment, `log` in development and test,
 * where it reaches nobody. Production refuses to boot with `log` (see the environment configuration), so the
 * choice cannot silently swallow a verification message.
 *
 * Enqueueing is available anywhere this module is imported; publishing only runs where a deployment turns it
 * on, which keeps every API replica from sending the same queue.
 */
@Module({
  providers: [
    TransactionalEmailService,
    {
      provide: EMAIL_TRANSPORT,
      useFactory: (): EmailTransport => {
        const config = env();
        if (config.EMAIL_TRANSPORT === "smtp") {
          return new SmtpEmailTransport({
            host: config.SMTP_HOST,
            port: config.SMTP_PORT,
            secure: config.SMTP_SECURE,
            username: config.SMTP_USERNAME,
            password: config.SMTP_PASSWORD,
            fromAddress: config.EMAIL_FROM_ADDRESS,
            fromName: config.EMAIL_FROM_NAME,
            timeoutMs: config.EMAIL_SEND_TIMEOUT_MS,
          });
        }
        return new LogEmailTransport();
      },
    },
    {
      provide: EmailOutboxPublisherService,
      inject: [Database, EMAIL_TRANSPORT],
      useFactory: (database: Database, transport: EmailTransport) =>
        new EmailOutboxPublisherService(database, transport, {
          ...defaultEmailPublisherConfig(),
          sendTimeoutMs: env().EMAIL_SEND_TIMEOUT_MS,
        }),
    },
  ],
  exports: [TransactionalEmailService, EmailOutboxPublisherService, EMAIL_TRANSPORT],
})
export class EmailModule {}
