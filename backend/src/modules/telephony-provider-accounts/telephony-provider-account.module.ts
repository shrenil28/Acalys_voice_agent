import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { TelephonyProviderAccountController } from "./telephony-provider-account.controller.js";
import { TelephonyProviderAccountMigrationService } from "./telephony-provider-account-migration.service.js";
import { TelephonyProviderAccountService } from "./telephony-provider-account.service.js";
import { env } from "../../config/env.js";
import {
  CARRIER_CREDENTIAL_VERIFIER,
  OfflineCarrierCredentialVerifier,
  RegistryCarrierCredentialVerifier,
} from "../telephony/providers/carrier-credential-verifier.js";

@Module({
  imports: [AuthModule],
  controllers: [TelephonyProviderAccountController],
  providers: [
    TelephonyProviderAccountService,
    TelephonyProviderAccountMigrationService,
    {
      provide: CARRIER_CREDENTIAL_VERIFIER,
      useFactory: () => env().NODE_ENV === "test"
        ? new OfflineCarrierCredentialVerifier()
        : new RegistryCarrierCredentialVerifier(),
    },
  ],
  exports: [TelephonyProviderAccountService, CARRIER_CREDENTIAL_VERIFIER],
})
export class TelephonyProviderAccountModule {}
