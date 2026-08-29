import swc from "unplugin-swc";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    /**
     * Nest resolves a constructor parameter typed as a class (rather than carrying an explicit
     * `@Inject(TOKEN)`) from the `design:paramtypes` metadata that `emitDecoratorMetadata`
     * writes. Vitest's default transform is esbuild, which does not implement that option and
     * drops the metadata silently -- so every such parameter arrived as `undefined`, Nest threw
     * an UndefinedDependencyException while building the container, and `abortOnError` turned
     * it into a hard `process.abort()`. The visible symptom was "Worker exited unexpectedly"
     * with no message, which reads like a vitest fault rather than a missing compiler feature.
     *
     * SWC implements it, so the container builds the same way it does under `tsc` for the real
     * application. Applied to the whole suite rather than only the integration tests: two
     * transforms would mean unit tests exercising decorated classes under different semantics
     * from the code that ships.
     */
    swc.vite({
      module: { type: "es6" },
      jsc: {
        target: "es2024",
        parser: { syntax: "typescript", decorators: true },
        transform: { decoratorMetadata: true, legacyDecorator: true },
      },
    }),
  ],
  test: {
    environment: "node",
    setupFiles: ["./tests/setup-env.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Integration suites recreate the same PostgreSQL schema; file-level parallelism would let
    // one suite drop the schema while another is asserting against it. Keep the full test command safe.
    fileParallelism: false,
  },
});
