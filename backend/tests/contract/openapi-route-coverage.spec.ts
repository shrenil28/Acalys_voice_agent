import "reflect-metadata";
import { describe, expect, it } from "vitest";
import { RequestMethod } from "@nestjs/common";
import { AppModule } from "../../src/app.module.js";
import { PHASE1_OPENAPI } from "../../src/openapi/phase1-openapi.js";

/**
 * Every route the application registers must appear in the published OpenAPI document.
 *
 * The previous coverage test compared against a hand-maintained list of paths, so a whole
 * domain could ship undocumented without any test noticing -- which is exactly what happened
 * to Squads: six live endpoints, no OpenAPI entry, every suite green. This derives the routes
 * from the Nest module graph instead, so the document cannot fall behind the application
 * without failing here.
 */

/**
 * Nest's own metadata keys. Imported from `@nestjs/common/constants` originally, but that
 * subpath has no type declarations under this module resolution. The values are stable, and
 * the "finds the application's routes at all" test below fails loudly if they ever stop
 * matching -- so a silent change turns into a red test rather than vacuous coverage.
 */
const PATH_METADATA = "path";
const METHOD_METADATA = "method";

type Route = { method: string; path: string };

/** Nest stores `:id`; OpenAPI writes `{id}`. */
function toOpenApiPath(path: string): string {
  const normalized = `/${path.split("/").filter(Boolean).join("/")}`;
  return normalized.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
}

const METHOD_NAMES: Record<number, string> = {
  [RequestMethod.GET]: "get",
  [RequestMethod.POST]: "post",
  [RequestMethod.PUT]: "put",
  [RequestMethod.DELETE]: "delete",
  [RequestMethod.PATCH]: "patch",
  [RequestMethod.OPTIONS]: "options",
  [RequestMethod.HEAD]: "head",
};

/** Walks `imports` recursively so a controller registered in any feature module is found. */
function collectControllers(module: unknown, seen = new Set<unknown>()): unknown[] {
  if (!module || typeof module !== "function" || seen.has(module)) return [];
  seen.add(module);

  const controllers = (Reflect.getMetadata("controllers", module) as unknown[] | undefined) ?? [];
  const imports = (Reflect.getMetadata("imports", module) as unknown[] | undefined) ?? [];

  return imports.reduce<unknown[]>(
    (found, imported) => {
      // A dynamic module contributes its own `module` class rather than being one.
      const target =
        imported && typeof imported === "object" && "module" in imported
          ? (imported as { module: unknown }).module
          : imported;
      return found.concat(collectControllers(target, seen));
    },
    [...controllers],
  );
}

function routesOf(controller: unknown): Route[] {
  if (typeof controller !== "function") return [];
  const base = (Reflect.getMetadata(PATH_METADATA, controller) as string | undefined) ?? "";
  const prototype = controller.prototype as Record<string, unknown>;

  return Object.getOwnPropertyNames(prototype)
    .filter((name) => name !== "constructor")
    .flatMap((name) => {
      const handler = prototype[name];
      if (typeof handler !== "function") return [];
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as number | undefined;
      if (method === undefined) return [];
      const sub = (Reflect.getMetadata(PATH_METADATA, handler) as string | undefined) ?? "";
      return [{ method: METHOD_NAMES[method] ?? String(method), path: toOpenApiPath(`${base}/${sub}`) }];
    });
}

describe("OpenAPI route coverage", () => {
  const routes = collectControllers(AppModule)
    .flatMap(routesOf)
    // Deduplicated: two controllers may legitimately register the same path+method shape
    // across versions, and the document only needs the one entry.
    .filter((route, index, all) => all.findIndex((r) => r.method === route.method && r.path === route.path) === index)
    .sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));

  it("finds the application's routes at all", () => {
    // Without this, a change that broke the walk would make every assertion below vacuous
    // and the suite would go green by discovering nothing.
    expect(routes.length).toBeGreaterThan(60);
    expect(routes).toContainEqual({ method: "get", path: "/dashboard/v1/squads" });
    expect(routes).toContainEqual({ method: "put", path: "/dashboard/v1/squads/{id}/composition" });
    expect(routes).toEqual(expect.arrayContaining([
      { method: "get", path: "/squad" },
      { method: "post", path: "/squad" },
      { method: "get", path: "/squad/{id}" },
      { method: "patch", path: "/squad/{id}" },
      { method: "delete", path: "/squad/{id}" },
    ]));
  });

  it("documents every registered route", () => {
    const paths = PHASE1_OPENAPI.paths as Record<string, Record<string, unknown>>;
    const undocumented = routes.filter((route) => paths[route.path]?.[route.method] === undefined);

    expect(
      undocumented.map((r) => `${r.method.toUpperCase()} ${r.path}`),
      "Routes registered by the application but absent from PHASE1_OPENAPI",
    ).toEqual([]);
  });

  it("does not document routes the application does not serve", () => {
    const paths = PHASE1_OPENAPI.paths as Record<string, Record<string, unknown>>;
    const served = new Set(routes.map((r) => `${r.method} ${r.path}`));
    const phantom: string[] = [];

    for (const [path, operations] of Object.entries(paths)) {
      for (const method of Object.keys(operations)) {
        if (!METHOD_NAMES[RequestMethod.GET] || !Object.values(METHOD_NAMES).includes(method)) continue;
        if (!served.has(`${method} ${path}`)) phantom.push(`${method.toUpperCase()} ${path}`);
      }
    }

    expect(phantom, "Documented operations with no registered route behind them").toEqual([]);
  });
});
