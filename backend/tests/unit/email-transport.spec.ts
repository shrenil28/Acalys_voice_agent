import { Logger } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { emailBackoffMs } from "../../src/modules/email/email-outbox-publisher.service.js";
import type { EmailTransport } from "../../src/modules/email/email-transport.js";
import { LogEmailTransport } from "../../src/modules/email/log-email-transport.js";
import { classifySmtpFailure } from "../../src/modules/email/smtp-email-transport.js";

/**
 * Production readiness R3, slice 1. Two things decide whether a customer ever receives a verification or a
 * reset: whether a failure is retried, and whether the development transport leaks the live link it carries.
 */

describe("which SMTP failures are retried", () => {
  it("never retries a permanent rejection", () => {
    // A 5xx is the server saying "not ever" for this message; retrying it for hours only delays the dead
    // letter and looks like abuse to the receiving side.
    expect(classifySmtpFailure({ responseCode: 550 })).toMatchObject({ retryable: false, reasonCode: "message_rejected" });
    expect(classifySmtpFailure({ code: "EENVELOPE", responseCode: 553 })).toMatchObject({ retryable: false, reasonCode: "recipient_refused" });
  });

  it("never retries an authentication failure, because credentials are configuration and not weather", () => {
    expect(classifySmtpFailure({ code: "EAUTH", responseCode: 535 })).toMatchObject({ retryable: false, reasonCode: "authentication_failed" });
  });

  it("retries a temporary refusal, a timeout, and a connection that produced no reply", () => {
    expect(classifySmtpFailure({ responseCode: 451 })).toMatchObject({ retryable: true, reasonCode: "transport_error" });
    expect(classifySmtpFailure({ code: "ETIMEDOUT" })).toMatchObject({ retryable: true, reasonCode: "timeout" });
    // Nothing came back at all: the message may never have been seen, so it is owed another attempt.
    expect(classifySmtpFailure(new Error("socket closed"))).toMatchObject({ retryable: true, reasonCode: "transport_error" });
  });

  it("reports the server's reply code when there was one", () => {
    expect(classifySmtpFailure({ responseCode: 421 }).statusCode).toBe(421);
    expect(classifySmtpFailure(new Error("no reply")).statusCode).toBeUndefined();
  });
});

describe("the retry schedule", () => {
  it("grows with each attempt and stays inside half an hour", () => {
    const first = emailBackoffMs(1);
    const later = emailBackoffMs(6);
    expect(first).toBeGreaterThan(0);
    expect(later).toBeGreaterThan(first);
    for (const attempt of [1, 5, 10, 20, 50]) {
      const delay = emailBackoffMs(attempt);
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThanOrEqual(30 * 60_000);
    }
  });
});

describe("the development transport", () => {
  it("records the message, reaches nobody, and keeps the body out of the log", async () => {
    const logged: Array<Record<string, unknown>> = [];
    const spy = vi.spyOn(Logger.prototype, "log").mockImplementation((entry: unknown) => {
      logged.push(entry as Record<string, unknown>);
    });
    try {
      const log = new LogEmailTransport();
      // Called through the interface, the way the publisher calls it: the transport owns its own timeout.
      const transport: EmailTransport = log;
      const result = await transport.send({
        to: "person@example.com",
        subject: "Verify your email",
        text: "Open https://app.example.com/verify?token=live-token-value",
        outboxId: "mail_1",
      }, 1_000);

      expect(result).toEqual({ outcome: "sent", messageId: null });
      // The message is available to a test, which is how a flow is asserted without reading any log.
      expect(log.sentMessages).toHaveLength(1);
      expect(log.sentMessages[0]!.to).toBe("person@example.com");

      expect(logged).toHaveLength(1);
      expect(logged[0]).toMatchObject({ event: "transactional_email_logged", recipient: "person@example.com" });
      // The body carries a live link; a developer's terminal and log files are not where that belongs.
      expect(JSON.stringify(logged[0])).not.toContain("live-token-value");
    } finally {
      spy.mockRestore();
    }
  });
});
