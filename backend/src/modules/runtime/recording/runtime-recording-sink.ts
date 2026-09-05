import type { RuntimeExecutionAuthority } from "../runtime-execution-fence.js";

/**
 * Where the session states what it currently wants recorded.
 *
 * A seam rather than the coordinator itself, for the same reason `RuntimeMessageSink` is one:
 * `RuntimeSession` has to stay constructible without a database, and a session that depended
 * on the Nest provider could not be unit tested at all.
 *
 * The session says WHEN the active member may have changed. It deliberately does not say what
 * should be recorded: deriving that here would be a second implementation of a policy the
 * canonical active-member resolver already owns, and two derivations drift.
 *
 * The coordinator still owns the desired/observed/durable convergence and the segment model
 * where a pause is a stopped segment followed by a new one.
 */
export type RuntimeRecordingSink = {
  restate(input: {
    authority: RuntimeExecutionAuthority;
    orgId: string;
    callId: string;
  }): Promise<void>;
};
