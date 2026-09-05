import { Injectable } from "@nestjs/common";
import type { RuntimeExecutionAuthority } from "../runtime-execution-fence.js";
import type { AssistantVersionSnapshot } from "../../assistants/assistant-version.schemas.js";
import { CanonicalActiveMemberService } from "../effective-member/canonical-active-member.service.js";
import { RecordingCoordinatorService } from "./recording-coordinator.service.js";
import { deriveEffectiveRecordingPlan } from "./recording-plan.js";

/**
 * Recording's answer to "what should be captured right now", and the only place that decides it.
 *
 * The consumer asks one question -- who is serving this Call -- and derives its policy from that
 * member. It deliberately cannot tell whether the member came from the admitted Squad, a
 * reachable one, an inline definition or a routing server's answer, because behaving differently
 * for any of those would be a bug rather than a feature.
 *
 * What is NOT here matters as much: no member-name lookup, no newest-arrival query, no live
 * Assistant read, and no inference from whether recording rows happen to exist. Those were the
 * shapes each consumer used to reinvent, and each could be wrong in its own way.
 */
@Injectable()
export class RecordingRestatementService {
  constructor(
    private readonly canonical: CanonicalActiveMemberService,
    private readonly recording: RecordingCoordinatorService,
  ) {}

  async restate(
    authority: RuntimeExecutionAuthority,
    input: {
      orgId: string;
      callId: string;
      /** The admitted entry, used only while no handoff has completed. */
      entry: { memberName: string; snapshot: AssistantVersionSnapshot; assistantVersionId: string | null };
    },
  ): Promise<void> {
    const active = await this.canonical.resolveActive({
      orgId: input.orgId, callId: input.callId, entry: input.entry,
    });
    const plan = deriveEffectiveRecordingPlan({
      assistantVersionId: active.assistantVersionId,
      snapshot: active.snapshot,
    });
    // The coordinator still owns convergence: desire in, observed provider state out, with a
    // pause modelled as a stopped segment followed by a new one.
    await this.recording.converge({ kind: "execution", ...authority }, {
      orgId: input.orgId,
      callId: input.callId,
      desiredCapture: plan.recordingEnabled,
    });
  }
}
