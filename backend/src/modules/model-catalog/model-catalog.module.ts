import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { ModelCatalogController } from "./model-catalog.controller.js";
import { ModelCatalogService } from "./model-catalog.service.js";

@Module({
  imports: [AuthModule],
  controllers: [ModelCatalogController],
  providers: [ModelCatalogService],
  exports: [ModelCatalogService],
})
export class ModelCatalogModule {}
