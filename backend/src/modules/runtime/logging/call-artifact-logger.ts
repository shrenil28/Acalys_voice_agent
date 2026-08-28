import type { CallArtifactLogEvent } from "./call-artifact-log-events.js";

/**
 * The customer Call log boundary.
 *
 * The ONLY way a runtime event becomes a customer-visible log entry. There is deliberately no
 * capture of stdout, of a logging library, or of anything else the application happens to
 * emit: an artifact assembled from incidental application output would be unstable as a public
 * contract and would eventually carry something it should not.
 *
 * This is not Acalys' operational observability and must never be confused with it. A worker
 * crash, a lost lease, a security violation or a dead-lettered job is recorded through the
 * platform's own channels regardless of what any Assistant's logging policy says.
 */
export interface CallArtifactLogger {
  /**
   * Must not throw.
   *
   * A live conversation outranks its log. An append failure degrades the artifact; it never
   * becomes a turn failure that drops a caller.
   */
  append(event: CallArtifactLogEvent): Promise<void>;
}

/**
 * The logger a session gets when nothing is retaining a customer log.
 *
 * Distinct from a suppressed event: this is "no artifact exists", not "policy said no". Both
 * produce no rows, and keeping them separate means a session without an artifact does not have
 * to pretend it has a policy.
 */
export const NOOP_CALL_ARTIFACT_LOGGER: CallArtifactLogger = {
  async append(): Promise<void> {},
};
