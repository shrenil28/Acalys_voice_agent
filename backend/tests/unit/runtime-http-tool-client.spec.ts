import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  MAX_TOOL_REQUEST_BYTES,
  MAX_TOOL_REQUEST_HEADER_BYTES,
  MAX_TOOL_REQUEST_URL_BYTES,
  MAX_TOOL_RESPONSE_BYTES,
  PinnedHttpToolClient,
  collectBoundedBody,
} from "../../src/modules/runtime/runtime-http-tool-client.js";

/**
 * A tool result is fed straight into a model context and reaches a live caller, so two things
 * matter here: an endpoint cannot be reached that should not be, and an endpoint that IS
 * reached cannot hand back something unbounded.
 */

const client = new PinnedHttpToolClient();
const base = { method: "POST" as const, headers: {}, timeoutMs: 1_000 };

describe("PinnedHttpToolClient delivery evidence", () => {
  it("marks a destination refused before any connection as never sent, so a retry cannot act twice", async () => {
    // Refused at resolution: no socket was ever opened, so this request provably never left.
    const result = await client.send({ ...base, url: "https://127.0.0.1/hook" });
    expect(result).toMatchObject({ outcome: "error", notSent: true });
  });

  it("does not claim a request was never sent when it was refused for its own shape", async () => {
    // Not a delivery question at all: resending the same malformed request changes nothing.
    const result = await client.send({ ...base, url: "https://example.com/hook", headers: { "bad header": "x" } });
    expect(result).toMatchObject({ outcome: "error" });
    expect(result).not.toHaveProperty("notSent");
  });
});

describe("PinnedHttpToolClient destination guard", () => {
  it("refuses a static-egress Tool when the deployment has not asserted fixed egress", async () => {
    const result = await client.send({
      ...base,
      url: "https://example.com/hook",
      requireStaticEgress: true,
    });
    expect(result).toEqual({
      outcome: "error",
      reason: "static egress is unavailable in this runtime deployment",
    });
  });

  it("refuses anything that is not a public HTTPS destination", async () => {
    for (const url of [
      "http://example.com/hook",
      "https://127.0.0.1/hook",
      "https://localhost/hook",
      "https://10.0.0.1/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://user:pass@example.com/hook",
      "https://[::1]/hook",
    ]) {
      const result = await client.send({ ...base, url });
      expect(result, url).toMatchObject({ outcome: "error" });
      expect((result as { reason: string }).reason, url).toContain("unsafe destination");
    }
  });

  it("refuses a header that could forge a second request line", async () => {
    const cases: Record<string, string>[] = [
      { "x-inject": "value\r\nX-Admin: true" },
      { "x-inject": "value\nX-Admin: true" },
      { "bad name": "value" },
    ];
    for (const headers of cases) {
      const result = await client.send({ ...base, url: "https://example.com/hook", headers });
      expect(result).toEqual({ outcome: "error", reason: "tool request headers are not well formed" });
    }
  });

  it("checks headers before resolving the destination", async () => {
    // Order matters: a malformed header must not cause a DNS lookup for an attacker-chosen
    // hostname, which is an observable side effect on its own.
    const result = await client.send({
      ...base,
      url: "https://attacker-controlled.example.com/hook",
      headers: { "x-inject": "a\r\nb" },
    });
    expect(result).toEqual({ outcome: "error", reason: "tool request headers are not well formed" });
  });

  it("refuses oversized URLs, headers and bodies before DNS", async () => {
    const headerChunk = "x".repeat(Math.floor(MAX_TOOL_REQUEST_HEADER_BYTES / 3) + 1);
    const cases = [
      { ...base, url: `https://example.com/${"x".repeat(MAX_TOOL_REQUEST_URL_BYTES)}` },
      {
        ...base,
        url: "https://example.com",
        headers: {
          "x-large-1": headerChunk,
          "x-large-2": headerChunk,
          "x-large-3": headerChunk,
        },
      },
      { ...base, url: "https://example.com", body: "x".repeat(MAX_TOOL_REQUEST_BYTES + 1) },
    ];
    for (const request of cases) {
      await expect(client.send(request)).resolves.toEqual({
        outcome: "error",
        reason: "tool request exceeds runtime size limits",
      });
    }
  });
});

describe("collectBoundedBody", () => {
  it("returns a small body whole", async () => {
    const collected = await collectBoundedBody(Readable.from([Buffer.from("hello")]), 1_024);
    expect(collected).toEqual({ body: "hello", truncated: false });
  });

  it("joins chunks in order", async () => {
    const stream = Readable.from([Buffer.from("abc"), Buffer.from("def"), Buffer.from("ghi")]);
    expect(await collectBoundedBody(stream, 1_024)).toEqual({ body: "abcdefghi", truncated: false });
  });

  it("caps at the limit and reports truncation", async () => {
    const stream = Readable.from([Buffer.alloc(10, 0x61), Buffer.alloc(10, 0x62)]);
    const collected = await collectBoundedBody(stream, 15);
    expect(collected.truncated).toBe(true);
    expect(collected.body).toBe("a".repeat(10) + "b".repeat(5));
  });

  it("stops an endless stream instead of reading it forever", async () => {
    // The failure this prevents: an endpoint that never ends, holding a caller turn open and
    // growing memory until something else breaks.
    let produced = 0;
    const endless = new Readable({
      read() {
        produced += 1;
        this.push(Buffer.alloc(1_024, 0x63));
      },
    });

    const collected = await collectBoundedBody(endless, 4_096);
    expect(collected.truncated).toBe(true);
    expect(collected.body).toHaveLength(4_096);
    expect(endless.destroyed).toBe(true);
    // Bounded work, not merely a bounded result.
    expect(produced).toBeLessThan(50);
  });

  it("treats a chunk landing exactly on the limit as a complete read", async () => {
    const collected = await collectBoundedBody(Readable.from([Buffer.alloc(8, 0x64)]), 8);
    expect(collected.body).toHaveLength(8);
  });

  it("propagates a stream error rather than returning a partial body as success", async () => {
    const failing = new Readable({ read() { this.destroy(new Error("connection reset")); } });
    await expect(collectBoundedBody(failing, 1_024)).rejects.toThrow("connection reset");
  });

  it("keeps the response cap small enough to protect a model context", () => {
    // A tool result becomes tokens. 64 KiB is already generous for one turn.
    expect(MAX_TOOL_RESPONSE_BYTES).toBeLessThanOrEqual(64 * 1024);
  });
});
