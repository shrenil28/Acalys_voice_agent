import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  artifactTransitionTable,
  canTransitionSegment,
  isRecordingSegmentOpen,
  isRecordingSegmentTerminal,
  requiresProviderOperationIdentity,
  segmentTransitionTable,
  type RecordingSegmentState,
} from "../../src/modules/runtime/recording/recording-state-machine.js";

const MIGRATION = readFileSync(
  fileURLToPath(new URL("../../migrations/0040_call_recording_artifacts.sql", import.meta.url)),
  "utf8",
);

/**
 * The recording state machine is written down twice: once as a PostgreSQL trigger, which is
 * the authority, and once in TypeScript, so the coordinator can refuse an impossible move
 * before opening a transaction.
 *
 * Two copies that can disagree are worse than one copy in either place, so this parses the
 * transitions straight out of the migration and compares them. It is the guard that makes the
 * duplication safe rather than merely convenient.
 */
function parseTransitions(functionName: string): Record<string, string[]> {
  const start = MIGRATION.indexOf(`CREATE OR REPLACE FUNCTION ${functionName}`);
  expect(start).toBeGreaterThan(-1);
  const body = MIGRATION.slice(start, MIGRATION.indexOf("END $$;", start));
  const table: Record<string, string[]> = {};
  // Comment lines are stripped first: prose inside the function mentions state names, and a
  // regex sweeping the whole body would otherwise pick sentences up as transitions.
  const code = body.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");
  const pattern = /WHEN\s+'([a-z_]+)'\s+THEN\s+NEW\.state\s+IN\s+\(([^)]*)\)/g;
  for (const match of code.matchAll(pattern)) {
    table[match[1]!] = [...match[2]!.matchAll(/'([a-z_]+)'/g)].map((entry) => entry[1]!);
  }
  return table;
}

describe("recording state machine", () => {
  it("matches the transition table PostgreSQL enforces for segments", () => {
    const sqlTable = parseTransitions("enforce_call_recording_segment_transition()");
    const tsTable = segmentTransitionTable();

    expect(Object.keys(sqlTable).sort()).toEqual(["active", "planned", "starting", "stopping"]);
    for (const [from, to] of Object.entries(sqlTable)) {
      expect([...tsTable[from as RecordingSegmentState]].sort()).toEqual([...to].sort());
    }
    // Every state the SQL does not name falls into its `ELSE false`, so it must be terminal
    // in TypeScript too. Otherwise the coordinator would attempt a move the database refuses.
    for (const [from, to] of Object.entries(tsTable)) {
      if (!(from in sqlTable)) expect(to).toEqual([]);
    }
  });

  it("matches the transition table PostgreSQL enforces for artifacts", () => {
    const sqlTable = parseTransitions("enforce_call_artifact_transition()");
    const tsTable = artifactTransitionTable();

    expect(Object.keys(sqlTable).sort()).toEqual(["finalizing", "pending", "recording"]);
    for (const [from, to] of Object.entries(sqlTable)) {
      expect([...tsTable[from as keyof typeof tsTable]].sort()).toEqual([...to].sort());
    }
  });

  it("never allows a segment back to a state that denies the provider was contacted", () => {
    // `planned` asserts nothing external exists. Reaching it from any later state would erase
    // the record of a request that may already have started a recorder.
    for (const from of ["starting", "active", "stopping", "finalized", "failed", "abandoned", "cancelled"] as const) {
      expect(canTransitionSegment(from, "planned")).toBe(false);
    }
  });

  it("treats terminal states as terminal in every direction", () => {
    for (const from of ["finalized", "failed", "abandoned", "cancelled"] as const) {
      expect(isRecordingSegmentTerminal(from)).toBe(true);
      expect(isRecordingSegmentOpen(from)).toBe(false);
      for (const to of ["planned", "starting", "active", "stopping"] as const) {
        expect(canTransitionSegment(from, to)).toBe(false);
      }
    }
  });

  it("requires a provider identity for every state that asserts an operation exists", () => {
    expect(requiresProviderOperationIdentity("active")).toBe(true);
    expect(requiresProviderOperationIdentity("stopping")).toBe(true);
    expect(requiresProviderOperationIdentity("finalized")).toBe(true);
    // These make no claim about an external operation, so they need no identity.
    expect(requiresProviderOperationIdentity("planned")).toBe(false);
    expect(requiresProviderOperationIdentity("starting")).toBe(false);
    expect(requiresProviderOperationIdentity("cancelled")).toBe(false);
  });

  it("agrees with PostgreSQL about which states count as open", () => {
    // The one-active-segment invariant is a partial unique index over exactly this set. If the
    // two lists drifted, the coordinator would look for an open segment the index does not
    // protect, and a duplicate recording would become possible.
    const index = /call_recording_segments_single_open_uidx[\s\S]*?WHERE state IN \(([^)]*)\)/.exec(MIGRATION);
    expect(index).not.toBeNull();
    const indexed = [...index![1]!.matchAll(/'([a-z_]+)'/g)].map((entry) => entry[1]!).sort();
    const open = (["planned", "starting", "active", "stopping", "finalized", "failed", "abandoned", "cancelled"] as const)
      .filter(isRecordingSegmentOpen).sort();
    expect(indexed).toEqual(open);
  });
});
