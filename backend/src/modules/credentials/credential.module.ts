import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { CredentialController } from "./credential.controller.js";
import { CredentialService } from "./credential.service.js";

@Module({
  imports: [AuthModule],
  controllers: [CredentialController],
  providers: [CredentialService],
  exports: [CredentialService],
})
export class CredentialModule {}
