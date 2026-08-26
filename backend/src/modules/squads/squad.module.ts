import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { DashboardSquadController } from "./squad.controller.js";
import { SquadService } from "./squad.service.js";

@Module({
  imports: [AuthModule],
  controllers: [DashboardSquadController],
  providers: [SquadService],
  exports: [SquadService],
})
export class SquadModule {}
