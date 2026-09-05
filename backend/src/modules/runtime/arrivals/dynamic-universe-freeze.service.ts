import { Injectable } from "@nestjs/common";
import { and, eq } from "drizzle-orm";
import { Database } from "../../../common/db/database.js";
import { ApiError, Errors } from "../../../common/errors/api-error.js";
import { callRuntimeSquadGraphs, runtimeSessions, squads } from "../../../common/db/schema.js";
import { RuntimeSquadResolutionService } from "../runtime-squad-resolution.service.js";
import {
  assertLiveExecutionOwner, validateExecutionAuthority, type RuntimeExecutionAuthority,
} from "../runtime-execution-fence.js";

/** What a dynamically named Squad contributes, resolved by the caller that owns org scoping. */
export type DynamicSquadGraph = {
  squadId: string;
  entryMemberName: string;
  members: unknown;
  overrides?: Record<string, unknown>;
  variables?: unknown;
  policy?: Record<string, unknown>;
  revision: number;
};

/**
 * Admits a Squad into a running Call's universe, once, under live execution authority.
 *
 * C.4 froze every Squad a Call could reach at admission. A routing server's answer is not
 * reachable in that sense -- it does not exist until the Call is already running -- so this is
 * the one place a node joins the universe later. It is still not a live read: the Squad is
 * resolved ONCE here and read from frozen state forever afterwards.
 *
 * The fence is the point of the whole service. An HTTP request issued by a worker that has since
 * lost the Call may still return successfully; that is expected and harmless. What must not
 * happen is that its answer becomes Call truth. Ownership is therefore asserted against live
 * database state inside the writing transaction, so a late response from a stale execution is
 * inert rather than merely rejected somewhere further along.
 */
@Injectable()
export class DynamicUniverseFreezeService {
  constructor(
    private readonly database: Database,
    private readonly resolution: RuntimeSquadResolutionService,
  ) {}

  /**
   * Resolve a routed Squad and admit it, as one operation.
   *
   * The resolution is live -- legitimately, and exactly once. It is the first time this Squad
   * has ever been knowable to the Call, so there is nothing frozen to read instead. Everything
   * after this reads the node it writes.
   */
  async admitRoutedSquad(
    authority: RuntimeExecutionAuthority,
    input: { orgId: string; callId: string; squadId: string; source: "inbound" | "outbound" | "web" },
  ): Promise<{ squadId: string; created: boolean }> {
    const [row] = await this.database.db.select({ revision: squads.revision }).from(squads)
      .where(and(eq(squads.orgId, input.orgId), eq(squads.id, input.squadId))).limit(1);
    // Org-scoped: a Squad in another tenant is indistinguishable from one that does not exist.
    if (!row) throw Errors.notFound("squad");
    const graph = await this.resolution.resolveSavedSquad(input.orgId, input.squadId, input.source);
    return this.freezeSquad(authority, {
      orgId: input.orgId, callId: input.callId,
      graph: {
        squadId: input.squadId,
        entryMemberName: graph.entryMemberName,
        members: graph.members,
        overrides: graph.overrides,
        variables: graph.variables,
        policy: graph.policy,
        revision: row.revision,
      },
    });
  }

  async freezeSquad(
    authority: RuntimeExecutionAuthority,
    input: { orgId: string; callId: string; graph: DynamicSquadGraph },
  ): Promise<{ squadId: string; created: boolean }> {
    return this.database.db.transaction(async (tx) => {
      const [session] = await tx.select().from(runtimeSessions).where(and(
        eq(runtimeSessions.orgId, input.orgId),
        eq(runtimeSessions.callId, input.callId),
      )).limit(1).for("update");
      if (!session) throw Errors.notFound("runtime_session");

      validateExecutionAuthority(authority);
      if (session.id !== authority.sessionId) {
        throw new ApiError(409, "RUNTIME_EXECUTION_LEASE_STALE", "Runtime execution authority names a different session.");
      }
      // Live, inside the writing transaction. Shape validation alone would let a revoked lease
      // through, since a revoked token is still a well-formed one.
      assertLiveExecutionOwner(session, authority);

      /**
       * The coherence token, same as a Squad frozen at admission: the revision the graph was
       * read at must still be current, or this node would describe a Squad that changed while
       * it was being admitted into the Call.
       */
      const [live] = await tx.select({ revision: squads.revision }).from(squads)
        .where(and(eq(squads.orgId, input.orgId), eq(squads.id, input.graph.squadId))).limit(1);
      if (!live || live.revision !== input.graph.revision) {
        throw new ApiError(409, "RUNTIME_DYNAMIC_SQUAD_INCOHERENT", "The routed Squad changed while it was being admitted to this Call.");
      }

      const inserted = await tx.insert(callRuntimeSquadGraphs).values({
        id: `crsg_${input.callId}_${input.graph.squadId}`.slice(0, 60),
        orgId: input.orgId,
        callId: input.callId,
        squadId: input.graph.squadId,
        transientDigest: null,
        origin: "dynamic",
        entryMemberName: input.graph.entryMemberName,
        membersOverrides: input.graph.overrides ?? {},
        variables: (input.graph.variables ?? []) as never,
        policy: input.graph.policy ?? {},
        members: input.graph.members as never,
        squadRevision: input.graph.revision,
      }).onConflictDoNothing().returning();

      // Already present -- the same routing decision replayed, or a Squad that was reachable at
      // admission and named again dynamically. Either way the Call already owns a frozen answer
      // and this one does not replace it.
      return { squadId: input.graph.squadId, created: inserted.length > 0 };
    });
  }
}
