import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

/**
 * The runtime is the only authority on which built-in variables exist, and the dashboard
 * fetches that catalogue at runtime. `BUILT_IN_VARIABLES` is purely the offline fallback the
 * editor shows before the fetch resolves or when it fails -- so if it drifts from the backend
 * list, an operator is offered a variable the runtime will never populate, or is never offered
 * one it would have. Nothing else ties the two files together, so it is asserted here.
 *
 * Paths only. Labels and descriptions are copy and may legitimately be worded for their
 * surface; the contract that matters is which variables are claimed to exist.
 */

const root = path.resolve(import.meta.dirname, "../..");
const backendCatalog = path.resolve(root, "../backend/src/modules/runtime/runtime-variable-catalog.ts");
const frontendCatalog = path.resolve(root, "src/features/variables/variable-catalog.ts");

const pathsIn = (source, pattern) => [...source.matchAll(pattern)].map((match) => match[1]).sort();

test("the offline built-in fallback matches the runtime catalogue exactly", async (t) => {
  // The backend is a sibling package rather than a dependency, so a frontend-only checkout
  // skips rather than failing on something it cannot see.
  if (!(await stat(backendCatalog).catch(() => null))) return t.skip("backend package not present");

  const backend = pathsIn(await readFile(backendCatalog, "utf8"), /^\s*entry\("([^"]+)"/gm);
  const frontend = pathsIn(await readFile(frontendCatalog, "utf8"), /^\s*\{ path: "([^"]+)",[^\n]*source: "built-in"/gm);

  assert.ok(backend.length > 20, `expected the backend catalogue to parse, got ${backend.length} entries`);
  assert.deepEqual(
    frontend,
    backend,
    "frontend BUILT_IN_VARIABLES has drifted from the backend RUNTIME_VARIABLE_CATALOG",
  );
});

/**
 * The editor validates alias and extracted-variable names so a mistake is reported at the
 * field rather than as a rejected save of the whole Squad. Those patterns are duplicated from
 * the control plane because the two packages share no code -- so if the server tightens or
 * relaxes a rule and the editor does not, the editor either rejects configuration the API
 * accepts or lets through a save the API refuses. Both are silent until someone hits them.
 */
test("client-side handoff name rules match the control plane's", async (t) => {
  const backendSchemas = path.resolve(root, "../backend/src/modules/squads/squad.schemas.ts");
  if (!(await stat(backendSchemas).catch(() => null))) return t.skip("backend package not present");

  const backend = await readFile(backendSchemas, "utf8");
  const frontend = await readFile(path.resolve(root, "src/features/squads/handoff-validation.ts"), "utf8");

  const backendAlias = /name: z\.string\(\)\.trim\(\)\.regex\((\/\^\[A-Za-z\].*?\/)/.exec(backend)?.[1];
  const backendExtraction = /const EXTRACTION_NAME = (\/.*?\/);/.exec(backend)?.[1];
  const frontendAlias = /export const ALIAS_NAME_PATTERN = (\/.*?\/);/.exec(frontend)?.[1];
  const frontendExtraction = /export const EXTRACTION_NAME_PATTERN = (\/.*?\/);/.exec(frontend)?.[1];

  assert.ok(backendAlias, "could not read the backend alias pattern");
  assert.ok(backendExtraction, "could not read the backend extraction pattern");
  assert.equal(frontendAlias, backendAlias, "alias name rule has drifted from the control plane");
  assert.equal(frontendExtraction, backendExtraction, "extracted name rule has drifted from the control plane");
});
