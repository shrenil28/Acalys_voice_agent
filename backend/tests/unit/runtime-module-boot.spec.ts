import "reflect-metadata";
import { describe, expect, it } from "vitest";
import { RuntimeModule } from "../../src/modules/runtime/runtime.module.js";
import { RuntimeDynamicDestinationService } from "../../src/modules/runtime/runtime-dynamic-destination.service.js";

/**
 * The routing service must be registered in a way Nest can actually construct.
 *
 * This exists because of a specific failure. Its constructor takes an INTERFACE-typed client,
 * and a TypeScript interface leaves no runtime token for the container to resolve -- so
 * registering the class directly made the whole module fail to start. The presentation was
 * useless: every integration spec died with "Worker exited unexpectedly", no error naming the
 * cause, and the first guess was memory pressure.
 *
 * Booting the real graph here is not an option -- it reaches auth, Redis and the rest of the
 * application -- so this asserts the registration SHAPE, which is the thing that broke. If
 * anyone re-registers it as a bare class, this fails in milliseconds and says why, instead of
 * killing a worker eleven minutes into a suite.
 */
describe("runtime module registration", () => {
  const providers = (Reflect.getMetadata("providers", RuntimeModule) ?? []) as unknown[];

  function registration(token: unknown) {
    return providers.find(
      (provider): provider is { provide: unknown; useFactory: (...args: unknown[]) => unknown; inject?: unknown[] } =>
        typeof provider === "object" && provider !== null && (provider as { provide?: unknown }).provide === token,
    );
  }

  it("registers the routing service through a factory, not as a bare class", () => {
    // A bare class entry would make Nest read constructor paramtypes, which is what fails.
    expect(providers).not.toContain(RuntimeDynamicDestinationService);
    expect(registration(RuntimeDynamicDestinationService)?.useFactory).toBeTypeOf("function");
  });

  it("builds an instance with a usable outbound client", () => {
    const entry = registration(RuntimeDynamicDestinationService)!;
    // The factory declares what it needs; a stub stands in for the Assistant resolver.
    const built = entry.useFactory(...(entry.inject ?? []).map(() => ({ resolve: async () => undefined })));

    expect(built).toBeInstanceOf(RuntimeDynamicDestinationService);
    // The parameter that could not be injected. Present means the factory really supplied it.
    expect((built as unknown as { client?: { send?: unknown } }).client?.send).toBeTypeOf("function");
  });

  it("exports it, so a worker can reach it", () => {
    const exported = (Reflect.getMetadata("exports", RuntimeModule) ?? []) as unknown[];
    expect(exported).toContain(RuntimeDynamicDestinationService);
  });
});
