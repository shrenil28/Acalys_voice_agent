import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { ApiKeyModule } from "../api-keys/api-key.module.js";
import { DashboardSquadController, PublicSquadController } from "./squad.controller.js";
import { SquadService } from "./squad.service.js";

@Module({
  imports: [AuthModule, ApiKeyModule],
  controllers: [DashboardSquadController, PublicSquadController],
  providers: [SquadService],
  exports: [SquadService],
})
export class SquadModule {}
