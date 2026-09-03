import { describe, expect, it } from "vitest";
import {
  CallSquadUniverseService,
  SquadUniverseIncoherentError,
} from "../../src/modules/calls/call-squad-universe.service.js";
import { SquadUniverseTooLargeError } from "../../src/modules/calls/call-squad-universe.js";

/**
 * Round C.4 -- the freeze protocol, at the seam where capture, verification and writing meet.
 *
 * The database-backed proofs live in the integration suite; what is pinned here is the ORDER of
 * the three phases, which is the part a reader cannot verify by inspection:
 *
 *   capture every node  ->  re-verify every revision  ->  write
 *
 * Re-verifying as each node is read would be the natural-looking mistake and would miss a change
 * to an early node made while later ones were still being walked.
 */

type Recorded = { op: "capture" | "verify" | "insert"; squadId: string };

/**
 * A deliberately dumb transaction double.
 *
 * The service reads revisions one Squad at a time, in closure order, so the double answers from
 * a queue in that same order and records what phase it is in. No proxies: the point of this
 * suite is the ORDER of the three phases, and a clever double would make the ordering assertion
 * a statement about the double rather than about the service.
 */
function harness(options: {
  graph: Record<string, string[]>;
  revisions?: Record<string, number>;
  liveRevisions?: Record<string, number>;
  failLoadFor?: string;
}) {
  const log: Recorded[] = [];
  const inserted: Array<{ squadId: string; origin: string }> = [];
  const revisions = options.revisions ?? {};
  const live = options.liveRevisions ?? {};
  const verifyQueue: string[] = [];

  const tx = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            const squadId = verifyQueue.shift()!;
            log.push({ op: "verify", squadId });
            return [{ revision: live[squadId] ?? revisions[squadId] ?? 1 }];
          },
        }),
      }),
    }),
    insert: () => ({
      values: async (row: { squadId: string; origin: string }) => {
        log.push({ op: "insert", squadId: row.squadId });
        inserted.push({ squadId: row.squadId, origin: row.origin });
      },
    }),
  };

  const loadSquad = async (squadId: string) => {
    log.push({ op: "capture", squadId });
    verifyQueue.push(squadId);
    if (options.failLoadFor === squadId) throw new Error("squad missing");
    return {
      squadId,
      revision: revisions[squadId] ?? 1,
      entryMemberName: "m",
      overrides: {},
      variables: [],
      policy: {},
      members: [{
        memberName: "m",
        assistantId: "asst",
        assistantVersionId: "ver",
        handoffTools: (options.graph[squadId] ?? []).map((toSquadId) => ({
          name: "t", destinations: [{ kind: "squad", toSquadId }],
        })),
        assistantOverrides: {},
        transientAssistant: null,
      }],
    };
  };

  return { log, inserted, tx, loadSquad };
}

describe("CallSquadUniverseService.freezeTx", () => {
  const service = new CallSquadUniverseService();

  it("captures the WHOLE closure before verifying any revision, and writes only after that", async () => {
    /**
     * The ordering invariant, and the reason it matters: verifying node A at the moment A is read
     * proves nothing about A changing while B and C are still being walked. A long closure is
     * exactly where that window opens.
     */
    const h = harness({ graph: { A: ["B"], B: ["C"], C: [] } });
    await service.freezeTx(h.tx as never, {
      orgId: "org", callId: "call", admittedSquadId: "A", loadSquad: h.loadSquad,
    });

    const phases = h.log.map((entry) => entry.op);
    const lastCapture = phases.lastIndexOf("capture");
    const firstVerify = phases.indexOf("verify");
    const firstInsert = phases.indexOf("insert");
    expect(firstVerify).toBeGreaterThan(lastCapture);
    expect(firstInsert).toBeGreaterThan(phases.lastIndexOf("verify"));
    expect(h.inserted.map((row) => row.squadId)).toEqual(["A", "B", "C"]);
  });

  it("refuses the universe when a captured Squad changed while later nodes were walked", async () => {
    // A is captured at revision 5, then edited while B is being walked. Committing here would
    // freeze A-as-it-was beside B-as-it-is: coherent by the metadata, wrong in fact.
    const h = harness({
      graph: { A: ["B"], B: [] },
      revisions: { A: 5, B: 2 },
      liveRevisions: { A: 6, B: 2 },
    });
    await expect(service.freezeTx(h.tx as never, {
      orgId: "org", callId: "call", admittedSquadId: "A", loadSquad: h.loadSquad,
    })).rejects.toBeInstanceOf(SquadUniverseIncoherentError);
    // Nothing written: the refusal happens before the write phase begins.
    expect(h.inserted).toEqual([]);
  });

  it("writes NOTHING when a later node cannot be loaded", async () => {
    /**
     * Either the whole static universe exists or none of it does. A partially frozen Call would
     * have some Squads immutable and the rest with no frozen node at all -- and the runtime
     * refuses the latter, so the Call would be admitted into a state it cannot execute.
     */
    const h = harness({ graph: { A: ["B"], B: ["C"], C: [] }, failLoadFor: "C" });
    await expect(service.freezeTx(h.tx as never, {
      orgId: "org", callId: "call", admittedSquadId: "A", loadSquad: h.loadSquad,
    })).rejects.toThrow();
    expect(h.inserted).toEqual([]);
  });

  it("propagates a budget refusal before writing anything", async () => {
    const graph: Record<string, string[]> = {};
    for (let index = 0; index < 60; index += 1) graph[`S${String(index).padStart(3, "0")}`] = [`S${String(index + 1).padStart(3, "0")}`];
    const h = harness({ graph });
    await expect(service.freezeTx(h.tx as never, {
      orgId: "org", callId: "call", admittedSquadId: "S000", loadSquad: h.loadSquad,
    })).rejects.toBeInstanceOf(SquadUniverseTooLargeError);
    expect(h.inserted).toEqual([]);
  });

  it("marks the admitted Squad distinctly from the ones merely reachable from it", async () => {
    const h = harness({ graph: { A: ["B"], B: [] } });
    await service.freezeTx(h.tx as never, {
      orgId: "org", callId: "call", admittedSquadId: "A", loadSquad: h.loadSquad,
    });
    expect(h.inserted.map((row) => `${row.squadId}:${row.origin}`))
      .toEqual(["A:admitted", "B:reachable"]);
  });
});
