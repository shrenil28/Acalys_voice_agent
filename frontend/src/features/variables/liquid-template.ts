import { Liquid } from "liquidjs";

const engine = new Liquid({
  ownPropertyOnly: true,
  strictFilters: true,
  strictVariables: false,
  timezoneOffset: 0,
  cache: 64,
  parseLimit: 64_000,
  renderLimit: 50,
  memoryLimit: 2_000_000,
  dynamicPartials: false,
  relativeReference: false,
});

function readPath(root: Record<string, unknown>, path: string): unknown {
  let current: unknown = root;
  for (const part of path.split(".")) {
    if (!current || typeof current !== "object" || !Object.hasOwn(current, part)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

export function liquidVariables(template: string): string[] {
  try { return engine.fullVariablesSync(template); } catch { return []; }
}

export function renderLiquidPreview(template: string, variables: Record<string, unknown>): string {
  const restore = new Map<string, string>();
  const prepared = template.replace(/{{-?\s*([A-Za-z_][A-Za-z0-9_.]*)(?:\s*\|[\s\S]*?)?\s*-?}}/g, (whole, path: string) => {
    if (readPath(variables, path) !== undefined) return whole;
    const marker = `__ACALYS_PREVIEW_UNRESOLVED_${restore.size}__`;
    restore.set(marker, whole);
    return marker;
  });
  try {
    let rendered = String(engine.parseAndRenderSync(prepared, variables, { templateLimit: 10_000, renderLimit: 50, memoryLimit: 2_000_000 }));
    for (const [marker, raw] of restore) rendered = rendered.replaceAll(marker, raw);
    return rendered.slice(0, 64_000);
  } catch {
    return template;
  }
}

export function valuesFromPaths(values: ReadonlyArray<{ key: string; value: unknown }>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const { key, value } of values) {
    const parts = key.split(".").filter((part) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(part));
    if (!parts.length) continue;
    let current = output;
    for (const part of parts.slice(0, -1)) {
      if (!current[part] || typeof current[part] !== "object") current[part] = {};
      current = current[part] as Record<string, unknown>;
    }
    current[parts.at(-1)!] = value;
  }
  return output;
}
