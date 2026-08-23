import { Module } from "@nestjs/common";
import { Database } from "../../common/db/database.js";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { HttpWebhookSender } from "./http-webhook-sender.js";
import { OutboxPublisherService } from "./outbox-publisher.service.js";
import { WEBHOOK_SENDER, type WebhookSender } from "./webhook-sender.js";

@Module({
  providers: [
    { provide: WEBHOOK_SENDER, useClass: HttpWebhookSender },
    {
      provide: OutboxPublisherService,
      inject: [Database, EncryptionService, WEBHOOK_SENDER],
      useFactory: (database: Database, encryption: EncryptionService, sender: WebhookSender) =>
        new OutboxPublisherService(database, encryption, sender),
    },
  ],
  exports: [OutboxPublisherService, WEBHOOK_SENDER],
})
export class WebhookModule {}
