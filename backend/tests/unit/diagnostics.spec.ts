import { describe, expect, it } from "vitest";
import { sanitizeDiagnosticMessage } from "../../src/common/security/diagnostics.js";

describe("security diagnostic sanitization", () => {
  it("redacts credentials across common error encodings", () => {
    const input = [
      "Authorization: Bearer super.secret.token",
      "proxy-authorization=Basic dXNlcjpwYXNz",
      '{"password":"hunter2","access_token":"abc123"}',
      "https://alice:secret@example.com/hook?token=abc&other=value",
    ].join("; ");
    const sanitized = sanitizeDiagnosticMessage(input);
    expect(sanitized).not.toContain("super.secret.token");
    expect(sanitized).not.toContain("dXNlcjpwYXNz");
    expect(sanitized).not.toContain("hunter2");
    expect(sanitized).not.toContain("abc123");
    expect(sanitized).not.toContain("alice:secret");
    expect(sanitized).not.toContain("other=value");
    expect(sanitized).toContain("[REDACTED]");
  });

  it("removes control characters and enforces a bounded result", () => {
    const sanitized = sanitizeDiagnosticMessage("line1\r\nline2\0secret", { limit: 12 });
    expect(sanitized).not.toMatch(/[\r\n\0]/);
    expect(sanitized.length).toBeLessThanOrEqual(12);
  });

  it("uses a stable fallback for empty diagnostics and ignores non-finite limits", () => {
    expect(sanitizeDiagnosticMessage(null, { fallback: "stable failure" })).toBe("stable failure");
    expect(sanitizeDiagnosticMessage("x", { limit: Number.NaN })).toBe("x");
  });
});
