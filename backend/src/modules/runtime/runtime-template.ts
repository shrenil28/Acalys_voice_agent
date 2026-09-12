import { Liquid } from "liquidjs";

/** A bounded Liquid renderer shared by every runtime surface. */
const MAX_TEMPLATE_LENGTH = 64_000;
const MAX_RENDERED_LENGTH = 64_000;
const MAX_OUTPUT_TAGS = 250;
const POLLUTING = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Liquid's partial tags are a file-read primitive, and this engine must never have one.
 *
 * `dynamicPartials: false` only stops a VARIABLE filename; a literal one still resolved against
 * the working directory, so `{% include .env %}` returned real secrets. Templates here are
 * authored by tenants and rendered into a spoken message, a system prompt, an outbound tool
 * body and the Call artifact, which are four different ways for that content to leave.
 *
 * Denied at the filesystem rather than by pattern-matching the tags: a denylist has to
 * anticipate every spelling (`include`, `render`, `layout`, whitespace control, future tags),
 * while an engine that cannot open a file has nothing to spell.
 */
const NO_PARTIALS_ROOT = "/nonexistent/acalys/partials";
const denyPartial = (): never => {
  throw new Error("Liquid partials are disabled.");
};
const noPartialsFs = {
  readFileSync: denyPartial,
  readFile: async (): Promise<string> => denyPartial(),
  existsSync: () => false,
  exists: async () => false,
  resolve: (_dir: string, file: string) => file,
  dirname: (file: string) => file,
  contains: async () => false,
  sep: "/",
};

const engine = new Liquid({
  ownPropertyOnly: true,
  strictFilters: true,
  strictVariables: false,
  jsTruthy: false,
  timezoneOffset: 0,
  cache: 128,
  parseLimit: MAX_TEMPLATE_LENGTH,
  renderLimit: 50,
  memoryLimit: 2_000_000,
  dynamicPartials: false,
  relativeReference: false,
  root: NO_PARTIALS_ROOT,
  fs: noPartialsFs,
});

/** Splits a safe dotted/array path for compatibility with older call configurations. */
export function parseTemplatePath(path: string): string[] | null {
  const segments: string[] = [];
  for (const part of path.split(".")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)((?:\[\d{1,6}\])*)$/.exec(part);
    if (!match) return null;
    segments.push(match[1]!);
    for (const index of match[2]!.matchAll(/\[(\d{1,6})\]/g)) segments.push(index[1]!);
    if (segments.length > 12) return null;
  }
  return segments.length ? segments : null;
}

/** Own properties and real array indexes only. */
export function readTemplatePath(source: unknown, path: string): unknown {
  const segments = parseTemplatePath(path);
  if (!segments) return undefined;
  let current = source;
  for (const segment of segments) {
    if (POLLUTING.has(segment) || current === null || typeof current !== "object") return undefined;
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined;
      current = current[index];
    } else {
      if (!Object.hasOwn(current, segment)) return undefined;
      current = (current as Record<string, unknown>)[segment];
    }
  }
  return current;
}

/**
 * Preserve an unresolved output expression exactly as authored.
 *
 * Liquid itself must still see missing variables inside `if`/`unless` so they remain false.
 * Only output nodes are replaced with inert sentinels before Liquid renders the surrounding
 * template; this is how literal-unresolved behaviour coexists with real conditionals.
 */
function preserveMissingOutputs(template: string, variables: Record<string, unknown>): {
  template: string;
  restore: ReadonlyMap<string, string>;
} {
  const restore = new Map<string, string>();
  const localRoots = new Set<string>();
  for (const match of template.matchAll(/{%-?\s*(?:for\s+([A-Za-z_][A-Za-z0-9_]*)\s+in|assign\s+([A-Za-z_][A-Za-z0-9_]*)\s*=|capture\s+([A-Za-z_][A-Za-z0-9_]*))/g)) {
    const name = match[1] ?? match[2] ?? match[3];
    if (name) localRoots.add(name);
  }
  let count = 0;
  const prepared = template.replace(/{{-?\s*([A-Za-z_][A-Za-z0-9_]*(?:(?:\.[A-Za-z_][A-Za-z0-9_]*)|(?:\[\d{1,6}\]))*)(?:\s*\|[\s\S]*?)?\s*-?}}/g, (whole, path: string) => {
    count += 1;
    if (count > MAX_OUTPUT_TAGS || localRoots.has(path.split(/[.[]/, 1)[0]!) || readTemplatePath(variables, path) !== undefined) return whole;
    const marker = `__ACALYS_UNRESOLVED_${restore.size}_${Math.random().toString(36).slice(2)}__`;
    restore.set(marker, whole);
    return marker;
  });
  return { template: prepared, restore };
}

/** Renders Liquid without ever turning a template error into a dropped call. */
export function renderTemplate(template: string, variables: Record<string, unknown>): string {
  if (!template || template.length > MAX_TEMPLATE_LENGTH) return template.slice(0, MAX_RENDERED_LENGTH);
  const prepared = preserveMissingOutputs(template, variables);
  try {
    let rendered = String(engine.parseAndRenderSync(prepared.template, variables, {
      ownPropertyOnly: true,
      templateLimit: 10_000,
      renderLimit: 50,
      memoryLimit: 2_000_000,
    }));
    for (const [marker, original] of prepared.restore) rendered = rendered.replaceAll(marker, original);
    return rendered.slice(0, MAX_RENDERED_LENGTH);
  } catch {
    // An authoring error is visible in preview/validation, but a live call keeps the raw text.
    return template.slice(0, MAX_RENDERED_LENGTH);
  }
}

/**
 * Renders Liquid for text a caller will HEAR, where degrading is worse than refusing.
 *
 * `renderTemplate` keeps raw text on an authoring error and leaves `{{missing}}` in place,
 * which is the right trade for a prompt the model reads. It is the wrong one for a message left
 * on somebody's voicemail: that recording cannot be taken back, and "Hi, this is {{company}}"
 * is worse than no message. So this reports what went wrong and lets the caller decide.
 */
export function renderTemplateStrict(
  template: string,
  variables: Record<string, unknown>,
): { ok: true; text: string } | { ok: false; reason: "invalid_template" | "unresolved_variables" } {
  if (template.length > MAX_TEMPLATE_LENGTH) return { ok: false, reason: "invalid_template" };
  const prepared = preserveMissingOutputs(template, variables);
  if (prepared.restore.size > 0) return { ok: false, reason: "unresolved_variables" };
  try {
    const rendered = String(engine.parseAndRenderSync(prepared.template, variables, {
      ownPropertyOnly: true,
      templateLimit: 10_000,
      renderLimit: 50,
      memoryLimit: 2_000_000,
    }));
    return { ok: true, text: rendered.slice(0, MAX_RENDERED_LENGTH) };
  } catch {
    return { ok: false, reason: "invalid_template" };
  }
}

export function validateTemplate(template: string): { valid: true } | { valid: false; message: string } {
  if (template.length > MAX_TEMPLATE_LENGTH) return { valid: false, message: "Template exceeds 64000 characters." };
  try {
    engine.parse(template);
    return { valid: true };
  } catch (error) {
    return { valid: false, message: error instanceof Error ? error.message : "Invalid Liquid template." };
  }
}

export function referencedTemplateVariables(template: string): string[] {
  try {
    return engine.fullVariablesSync(template).filter((path) => !path.split(".").some((part) => POLLUTING.has(part)));
  } catch {
    return [];
  }
}
