import { Inject, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from "@nestjs/common";
import { env } from "../../config/env.js";
import { AuthService } from "./auth.service.js";

@Injectable()
export class SessionReaperService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(SessionReaperService.name);
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(@Inject(AuthService) private readonly auth: AuthService) {}

  onApplicationBootstrap(): void {
    void this.sweep();
    this.timer = setInterval(() => void this.sweep(), env().SESSION_REAPER_INTERVAL_SECONDS * 1_000);
    this.timer.unref?.();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private async sweep(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const revoked = await this.auth.revokeExpiredSessions();
      const purged = await this.auth.purgeRevokedSessions();
      if (revoked > 0 || purged > 0) {
        this.logger.debug(`Session maintenance revoked=${revoked} purged=${purged}`);
      }
    } catch (error) {
      // Expiration itself is still enforced synchronously by SessionAuthGuard. A failed sweep is
      // therefore a housekeeping/observability failure, not an authorization bypass; retry on the
      // next interval rather than crashing an otherwise healthy API replica.
      this.logger.error({
        event: "session_reaper_failed",
        errorName: error instanceof Error ? error.name : typeof error,
      });
    } finally {
      this.running = false;
    }
  }
}
