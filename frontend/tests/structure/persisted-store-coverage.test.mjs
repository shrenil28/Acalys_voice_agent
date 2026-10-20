import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

/**
 * Every browser store's persisted allowlist matches the type it stores.
 *
 * The allowlist boundary fails CLOSED: a field a store holds but does not declare is silently
 * not persisted. That is the right default for storage that must never hold secrets -- and it
 * is also exactly how this codebase nearly lost data. The Assistant allowlist was written
 * against the August type; main then added the voicemail, transcript and logging primitives,
 * and a textually clean merge would have dropped all of them from the cache. The only signal a
 * wrong allowlist gives at runtime is a development-mode console warning.
 *
 * So the rule is checked against the COMPILER's view of each type, not a hand-kept list:
 *
 *   - a typed field that is not declared must be listed below as an intentional exclusion,
 *     with the reason it must never be persisted;
 *   - a declared field that no type describes is drift in the other direction, and fails;
 *   - an exclusion that no longer exists in the type fails too, so the list cannot rot into
 *     permission for something nobody remembers.
 */

const root = process.cwd();

const STORES = [
  {
    store: "src/features/assistants/use-assistants.ts",
    shape: "PERSISTABLE_ASSISTANTS",
    typeFile: "src/types/acalys-assistant.ts",
    typeName: "AcalysAssistant",
  },
  {
    store: "src/features/settings/use-settings.ts",
    shape: "PERSISTABLE_SETTINGS",
    typeFile: "src/features/settings/use-settings.ts",
    typeName: "SettingsState",
  },
  {
    store: "src/features/monitoring/use-notifiers.ts",
    shape: "PERSISTABLE_NOTIFIERS",
    typeFile: "src/features/monitoring/use-notifiers.ts",
    typeName: "Notifier",
  },
];

const config = ts.getParsedCommandLineOfConfigFile(path.join(root, "tsconfig.json"), {}, {
  ...ts.sys,
  onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
    throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
  },
});
const files = [...new Set(STORES.flatMap((s) => [s.store, s.typeFile]))].map((f) => path.join(root, f));
const program = ts.createProgram(files, config.options);
const checker = program.getTypeChecker();

function findNode(file, predicate) {
  let found;
  ts.forEachChild(program.getSourceFile(path.join(root, file)), function visit(node) {
    if (!found && predicate(node)) found = node;
    ts.forEachChild(node, visit);
  });
  return found;
}

const isPlainObject = (type) =>
  (type.flags & ts.TypeFlags.Object) !== 0 &&
  type.getCallSignatures().length === 0 &&
  checker.getPropertiesOfType(type).length > 0 &&
  type.symbol?.name !== "Date";

/** Dotted paths of every field the compiler says the type has; arrays contribute `[]`. */
function typePaths(typeFile, typeName) {
  const declaration = findNode(
    typeFile,
    (n) => (ts.isTypeAliasDeclaration(n) || ts.isInterfaceDeclaration(n)) && n.name.text === typeName,
  );
  assert.ok(declaration, `${typeName} is not declared in ${typeFile}`);
  const paths = new Set();
  const walk = (type, prefix, depth) => {
    if (depth > 8) return;
    for (const property of checker.getPropertiesOfType(type)) {
      let inner = checker.getNonNullableType(checker.getTypeOfSymbol(property));
      const here = prefix ? `${prefix}.${property.name}` : property.name;
      paths.add(here);
      let isArray = false;
      if (checker.isArrayType(inner)) {
        inner = checker.getNonNullableType(checker.getTypeArguments(inner)[0]);
        isArray = true;
      }
      const next = here + (isArray ? "[]" : "");
      if (inner.isUnion()) {
        // Every object member's fields, including in a union with a scalar (`"off" | { ... }`):
        // those fields are held too, and a store must declare them like any other.
        for (const member of inner.types.filter(isPlainObject)) walk(member, next, depth + 1);
      } else if (isPlainObject(inner)) {
        walk(inner, next, depth + 1);
      }
    }
  };
  walk(checker.getTypeAtLocation(declaration.name), "", 0);
  return paths;
}

/** Dotted paths the store's persisted shape declares, read from its source. */
/**
 * What the store's persisted shape declares, read from its source: the paths it persists, and the
 * paths it deliberately EXCLUDES via `excluded("reason")`. Exclusions live in the shape itself so
 * the decision and its reason sit next to the code, not in a second list that can drift from it.
 */
function declaredPaths(store, shapeName) {
  const variable = findNode(store, (n) => ts.isVariableDeclaration(n) && n.name.getText() === shapeName);
  assert.ok(variable, `${shapeName} is not declared in ${store}`);
  const source = variable.getSourceFile();
  const declared = new Set();
  const excludedPaths = new Map();
  const read = (node, prefix, isTop) => {
    assert.ok(ts.isCallExpression(node), `${shapeName} contains a shape that is not a persisted* call: ${node.getText(source)}`);
    const fn = node.expression.getText(source);
    const [argument] = node.arguments;
    if (fn === "persistedArray") {
      // An array of scalars (`persistedArray(persisted)`) declares nothing below the field itself.
      if (!ts.isCallExpression(argument)) return;
      return read(argument, isTop ? "" : `${prefix}[]`, false);
    }
    if (fn === "persistedUnion") {
      // Each alternative declares at the same path; a scalar alternative (`persisted`) adds nothing below it.
      for (const alternative of node.arguments) if (ts.isCallExpression(alternative)) read(alternative, prefix, false);
      return;
    }
    if (fn === "persistedObject") {
      assert.ok(ts.isObjectLiteralExpression(argument), `${shapeName}: persistedObject needs an object literal`);
      for (const property of argument.properties) {
        const key = property.name.getText(source);
        const here = prefix ? `${prefix}.${key}` : key;
        const init = ts.isPropertyAssignment(property) ? property.initializer : undefined;
        if (init && ts.isCallExpression(init) && init.expression.getText(source) === "excluded") {
          const [reason] = init.arguments;
          assert.ok(
            reason && ts.isStringLiteralLike(reason) && reason.text.trim().length > 0,
            `${shapeName}: excluded(...) at ${here} must state why the field is never stored`,
          );
          excludedPaths.set(here, reason.text);
          continue;
        }
        declared.add(here);
        if (init && ts.isCallExpression(init)) read(init, here, false);
      }
    }
  };
  read(variable.initializer, "", true);
  return { declared, excludedPaths };
}

for (const spec of STORES) {
  test(`${spec.shape} declares everything ${spec.typeName} holds, and nothing it does not`, () => {
    const typed = typePaths(spec.typeFile, spec.typeName);
    const { declared, excludedPaths } = declaredPaths(spec.store, spec.shape);
    const excluded = [...excludedPaths.keys()];

    const undeclared = [...typed].filter((p) => !declared.has(p) && !excluded.includes(p)).sort();
    assert.deepEqual(
      undeclared,
      [],
      `${spec.typeName} has fields ${spec.shape} does not declare, so they are silently not persisted: ` +
        `${undeclared.join(", ")}. Declare each one, or mark it excluded("reason") in the shape if it must never be stored.`,
    );

    const dead = [...declared].filter((p) => !typed.has(p)).sort();
    assert.deepEqual(
      dead,
      [],
      `${spec.shape} declares fields ${spec.typeName} does not have: ${dead.join(", ")}. ` +
        `A declaration nothing types lets an unplanned field into storage; remove it or add it to the type.`,
    );

    const stale = excluded.filter((p) => !typed.has(p)).sort();
    assert.deepEqual(
      stale,
      [],
      `Exclusions for ${spec.typeName} name fields the type no longer has: ${stale.join(", ")}. Remove the excluded(...) marker.`,
    );
  });
}
