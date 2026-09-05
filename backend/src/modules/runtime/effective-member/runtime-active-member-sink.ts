import type { RuntimeExecutionAuthority } from "../runtime-execution-fence.js";
import type { AssistantVersionSnapshot } from "../../assistants/assistant-version.schemas.js";

/**
 * Who is serving the Call, according to structural truth.
 *
 * A seam for the same reason the other sinks are: `RuntimeSession` stays constructible without a
 * database. When it is wired, it is AUTHORITATIVE -- the session sets its cached transcript and
 * logging plans from the member it returns, rather than from the target it happened to resolve.
 *
 * The two agree in the ordinary case. They stop agreeing exactly where it matters: the session's
 * in-memory target is what it *decided* to transfer to, while this is what the durable record
 * says actually happened.
 */
export type RuntimeActiveMemberSink = {
  resolve(input: {
    authority: RuntimeExecutionAuthority;
    orgId: string;
    callId: string;
  }): Promise<{
    memberName: string;
    snapshot: AssistantVersionSnapshot;
    assistantVersionId: string | null;
    /** Which arrival made this member active; null while the entry member still holds the Call. */
    arrivalId: string | null;
  }>;
};
