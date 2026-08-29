import "reflect-metadata";
import { describe, expect, it } from "vitest";
import { RuntimeWorkerModule } from "../../src/runtime-worker.module.js";
import { AppModule } from "../../src/app.module.js";
import { RuntimeVariableCatalogController } from "../../src/modules/runtime/runtime-variable-catalog.controller.js";
import { SessionReaperService } from "../../src/modules/auth/session-reaper.service.js";

/**
 * What the runtime worker is allowed to own.
 *
 * RuntimeWorkerModule imports RuntimeModule, so anything hung off RuntimeModule is instantiated
 * in EVERY runtime worker process -- not just the API. Registering the variable-catalogue
 * controller there was enough to pull in AuthModule for its guards, and AuthModule provides
 * SessionReaperService, which starts a setInterval on bootstrap. The result would have been
 * every worker sweeping the sessions table on a timer: a background job silently acquiring new
 * owners, with no test naming it and no symptom until the write load showed up in production.
 *
 * The catalogue controller therefore lives on its own module registered by AppModule alone.
 * These assertions are about module OWNERSHIP rather than behaviour, so they run without a
 * database and fail the moment an HTTP concern is attached to the runtime again.
 */

/** Walks `imports` recursively, following dynamic modules to the class they contribute. */
function reachable(module: unknown, seen = new Set<unknown>()): Set<unknown> {
  if (!module || typeof module !== "function" || seen.has(module)) return seen;
  seen.add(module);
  const imports = (Reflect.getMetadata("imports", module) as unknown[] | undefined) ?? [];
  for (const imported of imports) {
    const target =
      imported && typeof imported === "object" && "module" in imported
        ? (imported as { module: unknown }).module
        : imported;
    reachable(target, seen);
  }
  return seen;
}

function collect(module: unknown, key: "providers" | "controllers"): unknown[] {
  return [...reachable(module)]
    .filter((found): found is object => typeof found === "function")
    .flatMap((found) => (Reflect.getMetadata(key, found) as unknown[] | undefined) ?? []);
}

describe("runtime worker module ownership", () => {
  it("finds the worker's module graph at all", () => {
    // Without this a broken walk would make every assertion below vacuously true.
    expect(reachable(RuntimeWorkerModule).size).toBeGreaterThan(1);
  });

  it("does not instantiate session maintenance in the runtime worker", () => {
    expect(collect(RuntimeWorkerModule, "providers")).not.toContain(SessionReaperService);
  });

  /**
   * The general form of the defect, so the next one is caught without being named.
   *
   * Controllers reachable from the worker are inert -- an application context registers no
   * routes, and constructing them has no side effect. A provider with a BOOTSTRAP HOOK is not
   * inert: it starts doing work in every process that can see it. This asserts the class
   * rather than the instance, so a future scheduled job added to any module the runtime
   * imports fails here instead of quietly running on every worker replica.
   */
  it("reaches no provider that schedules work on bootstrap", () => {
    const scheduled = collect(RuntimeWorkerModule, "providers")
      .filter((provider): provider is new (...args: never[]) => object => typeof provider === "function")
      .filter((provider) => {
        const proto = provider.prototype as Record<string, unknown> | undefined;
        return typeof proto?.onApplicationBootstrap === "function" || typeof proto?.onModuleInit === "function";
      })
      .map((provider) => provider.name);

    expect(scheduled).toEqual([]);
  });

  it("still serves the variable catalogue from the API application", () => {
    // The controller must not simply have been dropped to satisfy the assertions above.
    expect(collect(AppModule, "controllers")).toContain(RuntimeVariableCatalogController);
  });

  it("keeps session maintenance owned by the API application", () => {
    expect(collect(AppModule, "providers")).toContain(SessionReaperService);
  });
});
