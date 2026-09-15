import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createCrashHandler, describeCrash } from "../../src/common/process/crash-only.js";

/**
 * Production readiness R12 (owner decision, 16 September 2026): crash-only. On an unhandled rejection or an
 * uncaught exception a process writes one final redacted line and exits non-zero, so the orchestrator
 * restarts it and a crash loop is visible.
 *
 * Handlers are process-global, so each case runs in a real child process rather than inside the test runner.
 */

const TSX = fileURLToPath(new URL("../../node_modules/.bin/tsx", import.meta.url));
const FIXTURE = fileURLToPath(new URL("./fixtures/crash-only-child.ts", import.meta.url));
const SECRET = "sk_live_crash_only_fixture_1234567890";

function crash(mode: string) {
  const result = spawnSync(TSX, [FIXTURE, mode], {
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
  });
  const output = `${result.stdout}${result.stderr}`;
  return {
    status: result.status,
    output,
    crashLines: output.split("\n").filter((line) => line.includes("process_crashed")).length,
  };
}

describe("the final crash line", () => {
  it("names the component and the kind, and never carries the credential", () => {
    const entry = describeCrash("api", "unhandled_rejection", new Error(`upstream said Bearer ${SECRET}`));
    expect(entry).toMatchObject({ event: "process_crashed", component: "api", kind: "unhandled_rejection", errorName: "Error" });
    expect(String(entry.errorMessage)).not.toContain(SECRET);
    expect(String(entry.errorMessage)).toContain("[REDACTED]");
  });

  it("describes a thrown non-Error without assuming its shape", () => {
    expect(describeCrash("api", "uncaught_exception", "plain string")).toMatchObject({ errorName: "string" });
  });
});

describe("the shared crash handler", () => {
  /*
   * In a real process the first exit ends everything, so a second report can never be observed there. With an
   * exit that returns, the once-only rule is visible: that is the case of a logger that throws, or of an exit
   * that has not yet taken effect when the next failure arrives.
   */
  it("logs and exits once, however many failures follow", () => {
    const lines: Array<Record<string, unknown>> = [];
    const exits: number[] = [];
    const crash = createCrashHandler({ component: "api", log: (entry) => lines.push(entry), exit: (code) => exits.push(code) });

    crash("unhandled_rejection")(new Error("first"));
    crash("uncaught_exception")(new Error("second"));
    crash("unhandled_rejection")(new Error("third"));

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ kind: "unhandled_rejection", errorMessage: "first" });
    expect(exits).toEqual([1]);
  });

  it("still exits when writing the final line itself fails", () => {
    const exits: number[] = [];
    const crash = createCrashHandler({
      component: "api",
      log: () => { throw new Error("log sink down"); },
      exit: (code) => exits.push(code),
    });
    expect(() => crash("uncaught_exception")(new Error("boom"))).toThrow("log sink down");
    expect(exits).toEqual([1]);
  });
});

describe("a process with crash-only handlers", () => {
  it.each([
    ["an unhandled rejection", "rejection", "unhandled_rejection"],
    ["an uncaught exception", "exception", "uncaught_exception"],
  ])("exits non-zero after one redacted line on %s", (_label, mode, kind) => {
    const run = crash(mode);
    expect(run.status, run.output).toBe(1);
    expect(run.crashLines, run.output).toBe(1);
    expect(run.output).toContain(kind);
    expect(run.output).not.toContain(SECRET);
    expect(run.output).not.toContain("still alive");
  }, 40_000);

  it("reports only the first of several failures, and installs only once", () => {
    const run = crash("twice");
    expect(run.status, run.output).toBe(1);
    expect(run.crashLines, run.output).toBe(1);
    expect(run.output).toContain("installed first=true second=false");
    expect(run.output).not.toContain(SECRET);
  }, 40_000);

  it("routes a failed boot (a rejected top-level await) through the same line", () => {
    const run = crash("top-level-await");
    expect(run.status, run.output).toBe(1);
    expect(run.crashLines, run.output).toBe(1);
    expect(run.output).not.toContain(SECRET);
  }, 40_000);
});

describe("every long-running entry point", () => {
  /*
   * Entry points start real servers or workers when executed, so they are checked on source: each installs
   * the handlers inside its own "executed directly" guard (the API at module top level, before boot), under
   * its own component name. A new worker added without the policy fails here.
   */
  const ENTRY_POINTS: Array<[file: string, component: string]> = [
    ["src/main.ts", "api"],
    ["src/bin/campaign-worker.ts", "campaign_worker"],
    ["src/bin/telephony-worker.ts", "telephony_worker"],
    ["src/bin/files-worker.ts", "files_worker"],
    ["src/bin/tool-execution-worker.ts", "tool_execution_worker"],
    ["src/bin/structured-output-worker.ts", "structured_output_worker"],
    ["src/bin/runtime-worker.ts", "runtime_worker"],
  ];

  it.each(ENTRY_POINTS)("%s installs crash-only handlers as %s", (file, component) => {
    const source = readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
    expect(source).toContain(`installCrashOnlyHandlers({ component: "${component}" })`);
  });

  it("covers every worker binary", () => {
    const workers = readdirSync(new URL("../../src/bin/", import.meta.url)).filter((name) => name.endsWith("-worker.ts"));
    expect(workers.map((name) => `src/bin/${name}`).sort()).toEqual(
      ENTRY_POINTS.map(([file]) => file).filter((file) => file.startsWith("src/bin/")).sort(),
    );
  });
});
