import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

describe("runtime logging secret boundary", () => {
  it("never logs a provider-originated thrown value or stack", async () => {
    const worker = await readFile(new URL("../../src/bin/runtime-worker.ts", import.meta.url), "utf8");
    const terminalFailure = worker.slice(worker.indexOf("Runtime terminal state could not be committed."));
    expect(terminalFailure).not.toContain("error.stack");
    expect(terminalFailure).not.toContain("error.message");
    expect(worker).toMatch(/Logger\.error\("Runtime terminal state could not be committed\.", undefined, "RuntimeWorker"\)/);
  });
});
