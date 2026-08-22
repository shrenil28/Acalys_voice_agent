import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { ProviderCatalogController } from "./provider-catalog.controller.js";
import { ProviderCatalogService } from "./provider-catalog.service.js";

@Module({
  imports: [AuthModule],
  controllers: [ProviderCatalogController],
  providers: [ProviderCatalogService],
  exports: [ProviderCatalogService],
})
export class ProviderCatalogModule {}
