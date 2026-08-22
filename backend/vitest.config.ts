import { defineConfig } from "vitest/config";

export default defineConfig({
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
