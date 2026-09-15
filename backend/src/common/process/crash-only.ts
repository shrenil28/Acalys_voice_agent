import { Logger } from "@nestjs/common";
import { sanitizeDiagnosticMessage } from "../security/diagnostics.js";

/**
 * Production readiness R12 (owner decision, 16 September 2026): every long-running process is crash-only.
 *
 * An unhandled rejection or an uncaught exception means the process can no longer vouch for its own state.
 * It writes ONE final, redacted log line and exits non-zero. The orchestrator restarts it, and work resumes
 * from the lease heartbeat: dispatch, campaign, tool, telephony and file work already re-read before they
 * write, so an interrupted operation is recovered by another worker rather than trusted from memory.
 *
 * Node already exits on an unhandled rejection by default, but it prints the raw error and stack, which can
 * carry credentials from an upstream SDK message. This makes the policy explicit and identical everywhere,
 * and puts one redacted, structured line on the way out, so a crash loop is visible and safe to ship to logs.
 */

export type CrashKind = "unhandled_rejection" | "uncaught_exception";

export type CrashOnlyOptions = {
  /** Stable component name for the log line, e.g. "api" or "campaign_worker". */
  component: string;
  /** Injected for tests; defaults to the process exit and a Nest logger. */
  exit?: (code: number) => void;
  log?: (entry: Record<string, unknown>) => void;
};

let installed = false;

export function describeCrash(component: string, kind: CrashKind, error: unknown): Record<string, unknown> {
  return {
    event: "process_crashed",
    component,
    kind,
    errorName: error instanceof Error ? error.name : typeof error,
    errorMessage: sanitizeDiagnosticMessage(error, { fallback: "process crashed", limit: 300 }),
  };
}

/**
 * The handler both process events share. Exported so its once-only behaviour is testable without
 * registering real process handlers: the real exit ends the process at once, which hides a second report.
 */
export function createCrashHandler(options: CrashOnlyOptions): (kind: CrashKind) => (error: unknown) => void {
  const logger = new Logger("Process");
  const log = options.log ?? ((entry: Record<string, unknown>) => logger.error(entry));
  const exit = options.exit ?? ((code: number) => process.exit(code));
  let crashing = false;

  return (kind) => (error) => {
    // A second failure while the first is being reported -- including one thrown by the logger itself --
    // must not log again or change the exit.
    if (crashing) return;
    crashing = true;
    try {
      log(describeCrash(options.component, kind, error));
    } finally {
      exit(1);
    }
  };
}

/**
 * Installs the crash-only handlers once per process. A second call is a no-op, so an entry point and a
 * shared bootstrap cannot register the exit twice.
 */
export function installCrashOnlyHandlers(options: CrashOnlyOptions): boolean {
  if (installed) return false;
  installed = true;

  const crash = createCrashHandler(options);
  process.on("unhandledRejection", crash("unhandled_rejection"));
  process.on("uncaughtException", crash("uncaught_exception"));
  return true;
}
