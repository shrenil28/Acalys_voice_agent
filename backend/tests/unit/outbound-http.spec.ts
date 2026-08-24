import dns from "node:dns";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isForbiddenLiteralHost,
  isPublicHttpsUrl,
  isSafeHttpFieldName,
  isSafeHttpFieldValue,
  resolvePublicHttpsAddresses,
} from "../../src/common/security/outbound-http.js";

describe("outbound HTTP store/publish-time safety", () => {
  it("accepts normal public HTTPS endpoints", () => {
    expect(isPublicHttpsUrl("https://api.example.com/v1/tool?x=1")).toBe(true);
    expect(isPublicHttpsUrl("https://203.0.114.10/path")).toBe(true);
  });

  it.each([
    "http://api.example.com",
    "https://user:pass@api.example.com",
    "https://api.example.com/path#secret",
    "https://localhost/x",
    "https://service.local/x",
    "https://127.0.0.1/x",
    "https://10.0.0.1/x",
    "https://100.64.0.1/x",
    "https://169.254.169.254/latest/meta-data",
    "https://172.16.0.1/x",
    "https://192.168.1.1/x",
    "https://192.0.2.2/x",
    "https://198.18.0.1/x",
    "https://198.51.100.9/x",
    "https://203.0.113.9/x",
    "https://224.0.0.1/x",
    "https://[::1]/x",
    "https://[fc00::1]/x",
    "https://[fe80::1]/x",
    "https://[2001:2::1]/x",
    "https://[2001:20::1]/x",
    "https://[2001:1ff::1]/x",
    "https://[2001:db8::1]/x",
    "https://[3fff::1]/x",
    "https://example.com:0/x",
  ])("rejects non-public or structurally unsafe URL %s", (url) => {
    expect(isPublicHttpsUrl(url)).toBe(false);
  });

  it("accepts ordinary globally-routable IPv6 literals", () => {
    expect(isPublicHttpsUrl("https://[2606:4700:4700::1111]/dns-query")).toBe(true);
  });

  it("rejects special literal hosts independently of URL parsing", () => {
    expect(isForbiddenLiteralHost("localhost")).toBe(true);
    expect(isForbiddenLiteralHost("127.0.0.1")).toBe(true);
    expect(isForbiddenLiteralHost("8.8.8.8")).toBe(false);
  });

  it("enforces header names and prevents CRLF/NUL injection", () => {
    for (const name of ["Authorization", "X-Acalys-Signature", "x_trace.id", "X+Vendor"]) {
      expect(isSafeHttpFieldName(name)).toBe(true);
    }
    for (const name of ["", "Bad Header", "Bad:Header", "Bad\r\nInjected", "ümlaut"]) {
      expect(isSafeHttpFieldName(name)).toBe(false);
    }
    expect(isSafeHttpFieldValue("Bearer abc.def-123")).toBe(true);
    expect(isSafeHttpFieldValue("hello\r\nX-Injected: yes")).toBe(false);
    expect(isSafeHttpFieldValue("bad\0value")).toBe(false);
  });
});

describe("resolvePublicHttpsAddresses", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects a URL that fails the store-time check without ever resolving DNS", async () => {
    const spy = vi.spyOn(dns.promises, "lookup");
    await expect(resolvePublicHttpsAddresses("http://example.com")).rejects.toThrow(/store-time/);
    expect(spy).not.toHaveBeenCalled();
  });

  it("rejects when the resolved address is private, and accepts when it is public", async () => {
    const spy = vi.spyOn(dns.promises, "lookup").mockResolvedValue([{ address: "10.0.0.5", family: 4 }] as any);
    await expect(resolvePublicHttpsAddresses("https://internal.example.com/webhook")).rejects.toThrow(/not a public destination/);
    spy.mockResolvedValue([{ address: "93.184.216.34", family: 4 }] as any);
    const resolved = await resolvePublicHttpsAddresses("https://internal.example.com/webhook");
    expect(resolved.records).toEqual([{ address: "93.184.216.34", family: 4 }]);
    expect(spy).toHaveBeenLastCalledWith("internal.example.com", { all: true, verbatim: true });
  });

  it("passes a bracket-free IPv6 hostname to DNS resolution", async () => {
    const spy = vi.spyOn(dns.promises, "lookup").mockResolvedValue([{ address: "2606:4700:4700::1111", family: 6 }] as any);
    const resolved = await resolvePublicHttpsAddresses("https://[2606:4700:4700::1111]/hook");
    expect(resolved.hostname).toBe("2606:4700:4700::1111");
    expect(spy).toHaveBeenCalledWith("2606:4700:4700::1111", { all: true, verbatim: true });
  });
});
