import { describe, expect, it } from "vitest";
import { isDashboardOriginAllowed } from "../../src/common/security/dashboard-origin.guard.js";

describe("dashboard CSRF origin boundary", () => {
  it("always permits safe methods", () => {
    expect(isDashboardOriginAllowed("GET", undefined, "production", "https://dashboard.acalys.ai")).toBe(true);
    expect(isDashboardOriginAllowed("HEAD", "https://evil.example", "production", "https://dashboard.acalys.ai")).toBe(true);
  });

  it("requires the exact configured Origin for production mutations", () => {
    expect(isDashboardOriginAllowed("POST", undefined, "production", "https://dashboard.acalys.ai")).toBe(false);
    expect(isDashboardOriginAllowed("PATCH", "https://evil.example", "production", "https://dashboard.acalys.ai")).toBe(false);
    expect(isDashboardOriginAllowed("DELETE", "https://dashboard.acalys.ai", "production", "https://dashboard.acalys.ai")).toBe(true);
  });

  it("does not block local/test non-browser clients", () => {
    expect(isDashboardOriginAllowed("POST", undefined, "development", "http://localhost:3000")).toBe(true);
    expect(isDashboardOriginAllowed("POST", undefined, "test", "http://localhost:3000")).toBe(true);
  });
});
