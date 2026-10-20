import { describe, expect, it } from "vitest";
import { releaseFailureCode } from "../../src/modules/telephony/telephony-deprovisioning.service.js";

describe("release failure codes on the number", () => {
  it("keeps Acalys' closed codes, folds a detail suffix in, and never stores anything else", () => {
    expect(releaseFailureCode("carrier_release_permission_denied")).toBe("carrier_release_permission_denied");
    expect(releaseFailureCode("carrier_release_not_applied:connection_id")).toBe("carrier_release_not_applied_connection_id");
    expect(releaseFailureCode("x".repeat(90))).toHaveLength(64);
    expect(releaseFailureCode("")).toBe("release_failed");
    for (const code of [releaseFailureCode("Bad Text <b>"), releaseFailureCode("ümlaut")]) {
      expect(code).toMatch(/^[a-z0-9_]{1,64}$/);
    }
  });
});
