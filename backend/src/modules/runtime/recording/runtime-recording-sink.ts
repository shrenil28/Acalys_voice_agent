import type { RuntimeExecutionAuthority } from "../runtime-execution-fence.js";

/**
 * Where the session states what it currently wants recorded.
 *
 * A seam rather than the coordinator itself, for the same reason `RuntimeMessageSink` is one:
 * `RuntimeSession` has to stay constructible without a database, and a session that depended
 * on the Nest provider could not be unit tested at all.
 *
 * Deliberately expresses DESIRE, not an action. The coordinator already owns the
 * desired/observed/durable convergence and the segment model where a pause is a stopped
 * segment followed by a new one; the session's only job at a handoff is to say what the
 * arriving member's frozen policy asks for.
 */
export type RuntimeRecordingSink = {
  converge(input: {
    authority: RuntimeExecutionAuthority;
    orgId: string;
    callId: string;
    desiredCapture: boolean;
  }): Promise<void>;
};
