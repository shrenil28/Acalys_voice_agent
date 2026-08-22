import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { ApiKeyAuthGuard } from "./api-key-auth.guard.js";
import { ApiKeyController } from "./api-key.controller.js";
import { ApiKeyService } from "./api-key.service.js";

@Module({
  imports: [AuthModule],
  controllers: [ApiKeyController],
  providers: [ApiKeyService, ApiKeyAuthGuard],
  exports: [ApiKeyService, ApiKeyAuthGuard],
})
export class ApiKeyModule {}
