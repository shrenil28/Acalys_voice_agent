import { Module } from "@nestjs/common";
import { AuthModule } from "./auth.module.js";
import { SessionReaperService } from "./session-reaper.service.js";

/**
 * Session maintenance, owned by the API application alone.
 *
 * The reaper is the only provider in the codebase with a bootstrap lifecycle hook: it starts a
 * setInterval that performs DB WRITES (revoking expired and purging revoked sessions). Living
 * in AuthModule made it a transitive dependency of everything that imports AuthModule for its
 * guards -- including SquadModule, which RuntimeModule imports, which RuntimeWorkerModule
 * imports. Every LiveKit runtime worker therefore swept the sessions table on a timer, a table
 * it does not own, multiplying that write load by the worker replica count.
 *
 * Guards are a legitimate shared dependency; a scheduled job is not. Separating them keeps
 * AuthModule importable anywhere without silently acquiring a background writer.
 */
@Module({
  imports: [AuthModule],
  providers: [SessionReaperService],
})
export class SessionMaintenanceModule {}
