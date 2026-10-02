import { PhoneNumberModule } from "./modules/phone-numbers/phone-number.module.js";
import { Module } from "@nestjs/common";
import { DatabaseModule } from "./common/db/database.module.js";
import { SecurityModule } from "./common/security/security.module.js";
import { RedisModule } from "./common/redis/redis.module.js";
import { ApiKeyModule } from "./modules/api-keys/api-key.module.js";
import { AssistantFolderModule } from "./modules/assistant-folders/folder.module.js";
import { AssistantModule } from "./modules/assistants/assistant.module.js";
import { AssistantImportModule } from "./modules/assistant-import/assistant-import.module.js";
import { SquadModule } from "./modules/squads/squad.module.js";
import { AuthModule } from "./modules/auth/auth.module.js";
import { SessionMaintenanceModule } from "./modules/auth/session-maintenance.module.js";
import { HealthModule } from "./modules/health/health.module.js";
import { CredentialModule } from "./modules/credentials/credential.module.js";
import { ProviderCatalogModule } from "./modules/provider-catalog/provider-catalog.module.js";
import { ModelCatalogModule } from "./modules/model-catalog/model-catalog.module.js";
import { ToolModule } from "./modules/tools/tool.module.js";
import { CallModule } from "./modules/calls/call.module.js";
import { CampaignModule } from "./modules/campaigns/campaign.module.js";
import { TelephonyModule } from "./modules/telephony/telephony.module.js";
import { DurableJobModule } from "./modules/durable-jobs/durable-job.module.js";
import { WebhookModule } from "./modules/webhooks/webhook.module.js";
import { RuntimeVariableCatalogModule } from "./modules/runtime/runtime-variable-catalog.module.js";
import { FileModule } from "./modules/files/file.module.js";
import { KnowledgeBaseModule } from "./modules/knowledge-bases/knowledge-base.module.js";
import { StructuredOutputModule } from "./modules/structured-outputs/structured-output.module.js";
import { EmailModule } from "./modules/email/email.module.js";
import { OrganizationModule } from "./modules/organization/organization.module.js";
import { TelephonyProviderAccountModule } from "./modules/telephony-provider-accounts/telephony-provider-account.module.js";
import { MessagingModule } from "./modules/messaging/messaging.module.js";

@Module({
  imports: [
    DatabaseModule,
    PhoneNumberModule,
    RedisModule,
    SecurityModule,
    HealthModule,
    AuthModule,
    SessionMaintenanceModule,
    ApiKeyModule,
    AssistantFolderModule,
    AssistantModule,
    AssistantImportModule,
    SquadModule,
    CredentialModule,
    ProviderCatalogModule,
    ModelCatalogModule,
    ToolModule,
    CallModule,
    CampaignModule,
    TelephonyModule,
    WebhookModule,
    DurableJobModule,
    RuntimeVariableCatalogModule,
    KnowledgeBaseModule,
    FileModule,
    StructuredOutputModule,
    EmailModule,
    OrganizationModule,
    TelephonyProviderAccountModule,
    MessagingModule,
  ],
})
export class AppModule {}
