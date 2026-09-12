import { Injectable } from "@nestjs/common";
import { and, eq } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { assistantVersions, calls } from "../../common/db/schema.js";
import { Errors } from "../../common/errors/api-error.js";
import type { AssistantVersionSnapshot } from "../assistants/assistant-version.schemas.js";
import {
  CallArtifactHistoryResolutionService,
  type ResolvedFinalActiveMember,
} from "../runtime/context-history/call-artifact-history-resolution.service.js";
import type { ArtifactMessageRow } from "../runtime/context-history/artifact-history-selector.service.js";
import {
  DEFAULT_ASSISTANT_SPEAKER_LABEL,
  DEFAULT_USER_SPEAKER_LABEL,
} from "../runtime/transcript/transcript-plan.js";

/**
 * The one description of a finished Call that every post-call analysis reads.
 *
 * Structured Outputs need it now. Evals, Scorecards and Simulations need the same thing next,
 * and the failure mode if each builds its own is specific and nasty: two features would
 * disagree about what a Call SAID. One would honour `fullMessageHistoryEnabled` and the other
 * would not; one would include a privacy-suppressed member's turns and the other would not.
 * A customer would then see a scorecard and a structured output contradict each other over the
 * same conversation, and both would look correct in isolation.
 *
 * So this is the boundary, and it is built on the one the artifact layer already owns:
 * `CallArtifactHistoryResolutionService`, whose own comment says future post-call analysis
 * should call it rather than choosing a selector itself.
 *
 * ## Everything here is FROZEN state
 *
 * The final active member's configuration comes from the version the Call was admitted with,
 * never from the Assistant's current configuration. A Call that ended an hour ago is explained
 * by what it ran, not by what its Assistant looks like now -- which is also why an Assistant
 * edited or deleted after the Call cannot change this answer.
 */

export type PostCallAnalysisContext = {
  readonly orgId: string;
  readonly callId: string;

  /** Spoken text only, in call order, with the speaker labels captured at the time. */
  readonly transcript: string;
  /** The full history the artifact policy permits, including tool calls and their results. */
  readonly messages: readonly PostCallMessage[];
  /** Conversation messages, which is what a `minMessages` condition counts. */
  readonly messageCount: number;

  readonly endedReason: string | null;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly durationSeconds: number | null;

  /** The system prompt the FINAL active member actually ran with. */
  readonly systemPrompt: string;
  /** Which member was holding the Call when it ended, and the version it ran. */
  readonly finalActiveMember: ResolvedFinalActiveMember;
  /** That member's frozen configuration -- including its artifact plan. */
  readonly snapshot: AssistantVersionSnapshot;

  /** `assistantOverrides.variableValues` as recorded on the Call. */
  readonly variableValues: Record<string, unknown>;
  /** Present for a Squad Call. */
  readonly squadId: string | null;
};

/**
 * One conversation message, in the neutral shape analysis reads.
 *
 * Deliberately NOT the database row: a row carries internal identifiers (artifact id, execution
 * attempt, the row's own id) that have no business reaching a model provider or a customer's
 * evaluation, and that would silently become part of a prompt the moment somebody interpolated
 * `{{messages}}`.
 */
export type PostCallMessage = {
  readonly role: "user" | "assistant" | "tool" | "system";
  readonly content: string;
  readonly toolCalls?: Array<Record<string, unknown>>;
  readonly toolCallId?: string;
  readonly isError?: boolean;
  /** The display label captured when the message was stored, never re-derived now. */
  readonly speaker: string;
  readonly msFromStart: number;
};

@Injectable()
export class PostCallAnalysisContextService {
  constructor(
    private readonly database: Database,
    private readonly history: CallArtifactHistoryResolutionService,
  ) {}

  /**
   * Build the context for one finished Call.
   *
   * Throws rather than degrading. Every failure here -- an unresolvable final member, a
   * structurally incomplete handoff record -- means the Call's own history is not known, and an
   * extraction run against a guess is worse than one that did not run: it would be stored,
   * shown, and believed.
   */
  async build(orgId: string, callId: string): Promise<PostCallAnalysisContext> {
    const [call] = await this.database.db.select().from(calls)
      .where(and(eq(calls.orgId, orgId), eq(calls.id, callId))).limit(1);
    if (!call) throw Errors.notFound("call");

    const selection = await this.history.resolveHistorySelection({ orgId, callId });
    const rows = await this.history.selectHistory({ orgId, callId });
    const messages = rows.map(toPostCallMessage);

    return {
      orgId,
      callId,
      transcript: renderTranscript(rows),
      messages,
      /**
       * Tool calls and their results are part of the history but are not things anybody SAID.
       * A `minMessages: 4` gate is a statement about how much conversation happened, so
       * counting a pair of tool rows towards it would let a two-turn call pass a gate its
       * author set to exclude exactly that.
       */
      messageCount: messages.filter((message) => message.role === "user" || message.role === "assistant").length,
      endedReason: call.endedReason,
      startedAt: call.startedAt?.toISOString() ?? null,
      endedAt: call.endedAt?.toISOString() ?? null,
      durationSeconds: durationSeconds(call.durationMs, call.startedAt, call.endedAt),
      systemPrompt: selection.member.snapshot.model.systemPrompt,
      finalActiveMember: selection.member,
      snapshot: selection.member.snapshot,
      variableValues: (call.artifactVariableValues ?? {}) as Record<string, unknown>,
      squadId: call.squadId,
    };
  }

  /**
   * The admitted snapshot of one Assistant version.
   *
   * Used where a plan must be read for a member other than the final one -- never to substitute
   * a current version for a missing frozen one.
   */
  async admittedSnapshot(orgId: string, assistantVersionId: string): Promise<AssistantVersionSnapshot> {
    const [version] = await this.database.db.select().from(assistantVersions)
      .where(and(eq(assistantVersions.orgId, orgId), eq(assistantVersions.id, assistantVersionId))).limit(1);
    if (!version) throw Errors.notFound("assistant_version");
    return version.snapshot as AssistantVersionSnapshot;
  }
}

function toPostCallMessage(row: ArtifactMessageRow): PostCallMessage {
  return {
    role: row.role,
    content: row.content,
    ...(row.toolCalls ? { toolCalls: row.toolCalls } : {}),
    ...(row.toolCallId ? { toolCallId: row.toolCallId } : {}),
    ...(row.isError ? { isError: true } : {}),
    speaker: row.speakerLabel ?? defaultSpeaker(row.role),
    msFromStart: row.msFromStart,
  };
}

function defaultSpeaker(role: ArtifactMessageRow["role"]): string {
  if (role === "user") return DEFAULT_USER_SPEAKER_LABEL;
  if (role === "assistant") return DEFAULT_ASSISTANT_SPEAKER_LABEL;
  return role;
}

/**
 * The transcript, rendered from the durable message rows.
 *
 * Rendered rather than stored separately, because the message rows are the single substrate the
 * artifact layer defines -- "`transcript`, `messages` and OpenAI-formatted views are renderings
 * over these rows, never three independently stored copies that can drift apart".
 *
 * Only spoken turns appear. Tool calls and their results are structure, not speech, and putting
 * a JSON payload in the middle of a transcript makes both harder for a model to read; a prompt
 * that wants them asks for `{{messages}}`.
 */
function renderTranscript(rows: readonly ArtifactMessageRow[]): string {
  return rows
    .filter((row) => row.role === "user" || row.role === "assistant")
    .map((row) => `${row.speakerLabel ?? defaultSpeaker(row.role)}: ${row.content}`)
    .join("\n");
}

/**
 * How long the Call lasted, or null when that genuinely cannot be established.
 *
 * The recorded duration is authoritative when present. Otherwise it is computed from the
 * timestamps, and only when both exist -- a Call with a start and no end has no duration, and
 * treating "not finished" as zero seconds would skip every `minCallDuration` gate on it.
 */
function durationSeconds(durationMs: number | null, startedAt: Date | null, endedAt: Date | null): number | null {
  if (durationMs !== null && durationMs >= 0) return durationMs / 1000;
  if (!startedAt || !endedAt) return null;
  const elapsed = endedAt.getTime() - startedAt.getTime();
  return elapsed >= 0 ? elapsed / 1000 : null;
}
