import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

/**
 * The dashboard's Assistant type mirrors what the server actually stores.
 *
 * The browser persistence allowlist is checked against the frontend TYPE by
 * persisted-store-coverage.test.mjs. That catches a declaration drifting from the type, but not
 * the type drifting from the SERVER. Both happened: the backend added
 * `advanced.fullMessageHistoryEnabled` and `voice.fallbackPlan`, the frontend type never learned
 * of them, and `fromServer` copies whole sections -- so the allowlist dropped the server's values
 * from the cache as unknown fields, visible only as a development console error. In the other
 * direction `advanced.serverUrl` outlived its removal from the server, carried in fixtures
 * for nothing.
 *
 * So each configuration section is compared against the backend's live Zod schema, read from
 * source with the TypeScript compiler, in both directions.
 */

const root = process.cwd();
const BACKEND_SCHEMA = path.resolve(root, "../backend/src/modules/assistants/assistant.schemas.ts");
const FRONTEND_TYPES = path.resolve(root, "src/types/acalys-assistant.ts");

/** Section -> [backend schema constant, frontend type]. */
const SECTIONS = {
  transcriber: ["TranscriberConfigSchema", "TranscriberConfig"],
  model: ["ModelConfigSchema", "ModelConfig"],
  voice: ["VoiceConfigSchema", "VoiceConfig"],
  analysis: ["AnalysisConfigSchema", "AnalysisConfig"],
  advanced: ["AdvancedConfigSchema", "AdvancedConfig"],
};

/**
 * Keys allowed to differ, each with the reason. Empty is the goal: every entry here is a field the
 * dashboard and the server genuinely disagree about on purpose.
 */
const CLIENT_ONLY = {};
const SERVER_ONLY = {};

function source(file) {
  return ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
}

/** Top-level keys of a backend `const X = z.object({...})`, following `.extend({...})` chains. */
function schemaKeys(sf, constName, seen = new Set()) {
  assert.ok(!seen.has(constName), `cyclic schema reference at ${constName}`);
  seen.add(constName);
  let init;
  ts.forEachChild(sf, function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(sf) === constName) init = node.initializer;
    ts.forEachChild(node, visit);
  });
  assert.ok(init, `${constName} is not declared in ${path.relative(root, BACKEND_SCHEMA)}`);

  const keys = new Set();
  const walk = (expr) => {
    if (!ts.isCallExpression(expr)) {
      if (ts.isIdentifier(expr)) for (const k of schemaKeys(sf, expr.text, seen)) keys.add(k);
      return;
    }
    const callee = expr.expression;
    if (ts.isPropertyAccessExpression(callee)) {
      const method = callee.name.text;
      if (method === "object" && callee.expression.getText(sf) === "z") {
        const [shape] = expr.arguments;
        assert.ok(shape && ts.isObjectLiteralExpression(shape), `${constName}: z.object needs an object literal`);
        for (const property of shape.properties) keys.add(property.name.getText(sf));
        return;
      }
      if (method === "extend") {
        walk(callee.expression);
        const [shape] = expr.arguments;
        assert.ok(shape && ts.isObjectLiteralExpression(shape), `${constName}: .extend needs an object literal`);
        for (const property of shape.properties) keys.add(property.name.getText(sf));
        return;
      }
      // .strict(), .partial(), .default(...), .superRefine(...) and friends wrap the same shape.
      walk(callee.expression);
    }
  };
  walk(init);
  assert.ok(keys.size > 0, `${constName}: no keys found -- the schema's shape is not one this guard can read`);
  return keys;
}

/** Top-level property names of a frontend type, as the compiler sees them. */
function typeKeys(typeName) {
  const program = ts.createProgram([FRONTEND_TYPES], { strict: true, skipLibCheck: true, noEmit: true });
  const checker = program.getTypeChecker();
  let declaration;
  ts.forEachChild(program.getSourceFile(FRONTEND_TYPES), (node) => {
    if ((ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) && node.name.text === typeName) declaration = node;
  });
  assert.ok(declaration, `${typeName} is not declared in ${path.relative(root, FRONTEND_TYPES)}`);
  return new Set(checker.getPropertiesOfType(checker.getTypeAtLocation(declaration.name)).map((p) => p.name));
}

const backend = source(BACKEND_SCHEMA);

for (const [section, [schemaName, typeName]] of Object.entries(SECTIONS)) {
  test(`Assistant ${section}: ${typeName} matches the server's ${schemaName}`, () => {
    const server = schemaKeys(backend, schemaName);
    const client = typeKeys(typeName);

    const missing = [...server].filter((k) => !client.has(k) && !(k in SERVER_ONLY)).sort();
    assert.deepEqual(
      missing,
      [],
      `The server's ${section} section has ${missing.join(", ")}, which ${typeName} does not. ` +
        `fromServer copies the whole section, so the browser allowlist will drop these values as unknown fields. ` +
        `Add them to ${typeName} and declare them in the store's persisted shape.`,
    );

    const stale = [...client].filter((k) => !server.has(k) && !(k in CLIENT_ONLY)).sort();
    assert.deepEqual(
      stale,
      [],
      `${typeName} has ${stale.join(", ")}, which the server's ${section} section no longer stores. ` +
        `Remove them from the type, its fixtures and the persisted shape.`,
    );
  });
}
