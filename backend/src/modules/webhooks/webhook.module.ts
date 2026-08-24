import { Module } from "@nestjs/common";
import { Database } from "../../common/db/database.js";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { AuthModule } from "../auth/auth.module.js";
import { HttpWebhookSender } from "./http-webhook-sender.js";
import { OutboxPublisherService } from "./outbox-publisher.service.js";
import { WEBHOOK_SENDER, type WebhookSender } from "./webhook-sender.js";
import { WebhookDeliveryController, WebhookReplayController, WebhookSettingsController } from "./webhook-settings.controller.js";
import { WebhookReplayService } from "./webhook-replay.service.js";
import { WebhookSettingsService } from "./webhook-settings.service.js";

@Module({
  imports: [AuthModule],
  controllers: [WebhookSettingsController, WebhookDeliveryController, WebhookReplayController],
  providers: [
    { provide: WEBHOOK_SENDER, useClass: HttpWebhookSender },
    {
      provide: OutboxPublisherService,
      inject: [Database, EncryptionService, WEBHOOK_SENDER],
      useFactory: (database: Database, encryption: EncryptionService, sender: WebhookSender) =>
        new OutboxPublisherService(database, encryption, sender),
    },
    WebhookSettingsService,
    WebhookReplayService,
  ],
  exports: [OutboxPublisherService, WEBHOOK_SENDER],
})
export class WebhookModule {}
