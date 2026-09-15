import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Production readiness R16: `swagger-ui-dist` depends on `@scarf/scarf`, whose postinstall script reports
 * every install (platform, Node version, hashed project name) to scarf.sh -- from every CI run and every
 * container build, including `npm ci --omit=dev` in the production image.
 *
 * Scarf's reporter reads the package.json of the project being installed and stops when
 * `scarfSettings.enabled` is exactly `false`. An environment variable would also work, but it has to be set
 * on every machine, pipeline and Dockerfile that installs; the manifest travels with the code, including into
 * the image, which copies `package*.json` before `npm ci`.
 */
const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
  scarfSettings?: { enabled?: unknown };
};

describe("install telemetry", () => {
  it("opts the backend out of Scarf install analytics in the manifest itself", () => {
    // Scarf checks `enabled === false`; a missing key or any other value leaves reporting on.
    expect(manifest.scarfSettings?.enabled).toBe(false);
  });
});
