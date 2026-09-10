import { Module } from "@nestjs/common";
import { env } from "../../config/env.js";
import { AuthModule } from "../auth/auth.module.js";
import { CredentialController } from "./credential.controller.js";
import { CredentialService } from "./credential.service.js";
import { ProviderAccountResolverService } from "./provider-account-resolver.service.js";
import { HttpOAuthTokenClient, OAUTH_TOKEN_CLIENT } from "./oauth-token.client.js";
import { ServerAuthService } from "./server-auth.service.js";
import {
  HttpProviderCredentialVerifier,
  OfflineProviderCredentialVerifier,
  PROVIDER_CREDENTIAL_VERIFIER,
} from "./provider-credential-verifier.js";

@Module({
  imports: [AuthModule],
  controllers: [CredentialController],
  providers: [
    CredentialService,
    ProviderAccountResolverService,
    ServerAuthService,
    { provide: OAUTH_TOKEN_CLIENT, useClass: HttpOAuthTokenClient },
    {
      provide: PROVIDER_CREDENTIAL_VERIFIER,
      /**
       * The real verifier everywhere except tests, which have no business reaching a provider
       * over the network -- a suite whose result depends on OpenAI being up is not a test.
       *
       * `CredentialService` refuses the offline double in production rather than trusting this
       * wiring, so a misconfigured NODE_ENV cannot quietly turn verification off.
       */
      useFactory: () => (env().NODE_ENV === "test"
        ? new OfflineProviderCredentialVerifier()
        : new HttpProviderCredentialVerifier()),
    },
  ],
  exports: [CredentialService, ProviderAccountResolverService, ServerAuthService, PROVIDER_CREDENTIAL_VERIFIER],
})
export class CredentialModule {}
