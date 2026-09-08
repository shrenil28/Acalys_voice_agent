import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

/**
 * Removes comments so a contract assertion judges code rather than prose.
 *
 * Deliberately simple: it does not understand comment markers inside string literals, which is
 * acceptable here because these files contain none. A checker that silently mis-parsed would be
 * worse than one whose limits are written down.
 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
}

describe("runtime logging secret boundary", () => {
  it("never logs a provider-originated thrown value or stack", async () => {
    const worker = await readFile(new URL("../../src/bin/runtime-worker.ts", import.meta.url), "utf8");
    const terminalFailure = worker.slice(worker.indexOf("Runtime terminal state could not be committed."));
    expect(terminalFailure).not.toContain("error.stack");
    expect(terminalFailure).not.toContain("error.message");
    expect(worker).toMatch(/Logger\.error\("Runtime terminal state could not be committed\.", undefined, "RuntimeWorker"\)/);
  });

  it("never logs, stringifies or spreads a resolved provider secret", async () => {
    // The value this guards is a customer's provider account key. It exists as plaintext only
    // inside the worker, only between resolution and the adapter constructor, and only behind a
    // lookup function -- so a generic serializer walking a session, an admission or an adapter
    // finds nothing.
    const worker = await readFile(new URL("../../src/bin/runtime-worker.ts", import.meta.url), "utf8");
    expect(worker).not.toMatch(/Logger\.[a-z]+\([^)]*secrets/);
    expect(worker).not.toMatch(/JSON\.stringify\([^)]*secrets/);
    // `secrets` is only ever asked a question, never copied.
    for (const forbidden of ["...secrets", "secrets)", "{ secrets"]) {
      expect(worker.includes(forbidden), forbidden).toBe(false);
    }
  });

  it("keeps the resolver's failures free of decrypt causes and ciphertext", async () => {
    const resolver = await readFile(
      new URL("../../src/modules/runtime/runtime-provider-secrets.service.ts", import.meta.url),
      "utf8",
    );
    // A decrypt failure's own message can quote ciphertext, and these reach a Call failure
    // reason, so no branch may pass the cause through.
    expect(resolver).not.toContain("error.message");
    expect(resolver).not.toContain("error.stack");
    expect(resolver).not.toMatch(/cause:/);
    // Nothing here logs at all: the one thing this file holds is the value that must not be.
    //
    // Asserted against EXECUTABLE code only. The file's own comments name `console.log` while
    // explaining why it must never be called, and a naive substring check fails on the
    // explanation rather than on a defect -- which it did, the first time this was written.
    const executable = stripComments(resolver);
    expect(executable).not.toContain("Logger.");
    expect(executable).not.toContain("console.");
  });
});
