import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { Database } from "../../src/common/db/database.js";
import { transactionalEmails } from "../../src/common/db/schema.js";
import { EmailOutboxPublisherService, defaultEmailPublisherConfig } from "../../src/modules/email/email-outbox-publisher.service.js";
import { EMAIL_TRANSPORT, type EmailMessage, type EmailSendResult, type EmailTransport } from "../../src/modules/email/email-transport.js";
import { TransactionalEmailService } from "../../src/modules/email/transactional-email.service.js";
import { createIntegrationAppWith, recreateTestDatabase } from "../helpers/integration-app.js";

/**
 * Production readiness R3, slice 1: the durable transactional email outbox.
 *
 * What this proves is the property the identity slices depend on: a message is never sent for a change that
 * rolled back, never lost once one committed, retried only when retrying could work, and never leaves a live
 * verification link sitting in the database after delivery.
 *
 * Only the transport is replaced. The application around it is the real one, from the same AppModule.
 */

class FakeEmailTransport implements EmailTransport {
  readonly sent: EmailMessage[] = [];
  private script: EmailSendResult[] = [];

  scriptNext(results: EmailSendResult[]): void {
    this.script = [...results];
  }

  async send(message: EmailMessage): Promise<EmailSendResult> {
    this.sent.push({ ...message });
    return this.script.shift() ?? { outcome: "sent", messageId: "fake-1" };
  }

  async close(): Promise<void> {}
}

type Harness = {
  app: NestFastifyApplication;
  database: Database;
  emails: TransactionalEmailService;
  publisher: EmailOutboxPublisherService;
  transport: FakeEmailTransport;
};

let harness: Harness | undefined;

async function createHarness(): Promise<Harness> {
  await recreateTestDatabase();
  const transport = new FakeEmailTransport();
  const app = await createIntegrationAppWith([{ token: EMAIL_TRANSPORT, value: transport }]);
  return {
    app,
    database: app.get(Database),
    emails: app.get(TransactionalEmailService),
    publisher: app.get(EmailOutboxPublisherService),
    transport,
  };
}

afterEach(async () => {
  harness?.publisher.stop();
  await harness?.app.close();
  harness = undefined;
});

async function readRow(current: Harness, id: string) {
  const [row] = await current.database.db.select().from(transactionalEmails).where(eq(transactionalEmails.id, id));
  return row;
}

function verification(to: string) {
  return {
    kind: "email.verification" as const,
    to,
    subject: "Verify your email",
    text: "Open https://app.example.com/verify?token=live-token-value",
  };
}

describe("the transactional email outbox", () => {
  it("delivers a queued message and keeps no live link afterwards", async () => {
    harness = await createHarness();
    const queued = await harness.emails.enqueue(verification("sent@example.com"));
    expect(queued.created).toBe(true);

    const run = await harness.publisher.runOnce("email-test-1");
    expect(run).toMatchObject({ sent: 1, retried: 0, deadLettered: 0 });

    expect(harness.transport.sent).toHaveLength(1);
    expect(harness.transport.sent[0]).toMatchObject({ to: "sent@example.com", outboxId: queued.id });
    // The transport gets the body; the database does not keep it once delivery happened.
    expect(harness.transport.sent[0]!.text).toContain("live-token-value");

    const row = await readRow(harness, queued.id);
    expect(row!.state).toBe("sent");
    expect(row!.sentAt).not.toBeNull();
    expect(row!.bodyText).toBeNull();
    expect(row!.bodyHtml).toBeNull();
    expect(row!.leasedBy).toBeNull();
  }, 60_000);

  it("sends nothing for a change that rolled back", async () => {
    harness = await createHarness();
    const current = harness;
    await expect(current.database.db.transaction(async (tx) => {
      await current.emails.enqueue(verification("rolled-back@example.com"), tx);
      throw new Error("the change that justified the message failed");
    })).rejects.toThrow("the change that justified the message failed");

    const run = await current.publisher.runOnce("email-test-2");
    expect(run.sent).toBe(0);
    expect(current.transport.sent).toHaveLength(0);
    const rows = await current.database.db.select().from(transactionalEmails);
    expect(rows).toHaveLength(0);
  }, 60_000);

  it("keeps a message that failed temporarily, with its body, and waits before trying again", async () => {
    harness = await createHarness();
    harness.transport.scriptNext([{ outcome: "failed", retryable: true, reason: "greylisted", statusCode: 451 }]);
    const queued = await harness.emails.enqueue(verification("retry@example.com"));

    const run = await harness.publisher.runOnce("email-test-3");
    expect(run).toMatchObject({ sent: 0, retried: 1, deadLettered: 0 });

    const row = await readRow(harness, queued.id);
    expect(row!.state).toBe("pending");
    expect(row!.attempts).toBe(1);
    expect(row!.lastError).toContain("greylisted");
    // Still sendable: the body has to survive a retry, or the retry would deliver an empty message.
    expect(row!.bodyText).toContain("live-token-value");
    expect(row!.availableAt.getTime()).toBeGreaterThan(Date.now());
    expect(row!.leasedBy).toBeNull();

    // A second pass must not pick it up again while it is waiting.
    const again = await harness.publisher.runOnce("email-test-3");
    expect(again).toMatchObject({ sent: 0, retried: 0, deadLettered: 0 });
    expect(harness.transport.sent).toHaveLength(1);
  }, 60_000);

  it("dead-letters a permanent rejection at once, and keeps no link", async () => {
    harness = await createHarness();
    harness.transport.scriptNext([{ outcome: "failed", retryable: false, reason: "mailbox does not exist", statusCode: 550 }]);
    const queued = await harness.emails.enqueue(verification("gone@example.com"));

    const run = await harness.publisher.runOnce("email-test-4");
    expect(run).toMatchObject({ sent: 0, retried: 0, deadLettered: 1 });

    const row = await readRow(harness, queued.id);
    expect(row!.state).toBe("failed");
    expect(row!.attempts).toBe(1);
    expect(row!.lastError).toContain("mailbox does not exist");
    expect(row!.bodyText).toBeNull();
  }, 60_000);

  it("treats a repeated request with the same key as one message", async () => {
    harness = await createHarness();
    const input = { ...verification("resend@example.com"), idempotencyKey: "verify-attempt-1" };
    const first = await harness.emails.enqueue(input);
    const second = await harness.emails.enqueue(input);

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.id).toBe(first.id);

    const rows = await harness.database.db.select().from(transactionalEmails);
    expect(rows).toHaveLength(1);

    await harness.publisher.runOnce("email-test-5");
    expect(harness.transport.sent).toHaveLength(1);
  }, 60_000);

  it("lets no expired publisher undo the outcome of the one that took over", async () => {
    harness = await createHarness();
    const current = harness;
    const queued = await current.emails.enqueue(verification("fenced@example.com"));

    // Publisher A claims the message and is still inside its send when its lease runs out.
    let releaseA: (() => void) | undefined;
    const inFlight = new Promise<void>((resolve) => { releaseA = resolve; });
    let aCalled: (() => void) | undefined;
    const aStarted = new Promise<void>((resolve) => { aCalled = resolve; });
    const slowTransport: EmailTransport = {
      async send(): Promise<EmailSendResult> {
        aCalled?.();
        await inFlight;
        // A finally answers, and its answer is stale: it is about to report a failure for a message that
        // publisher B has already delivered.
        return { outcome: "failed", retryable: true, reason: "connection lost" };
      },
      async close() {},
    };
    const publisherA = new EmailOutboxPublisherService(current.database, slowTransport, defaultEmailPublisherConfig());
    const runA = publisherA.runOnce("email-stale-a");
    await aStarted;

    // The lease expires, and publisher B (the harness one) recovers, claims and delivers the message.
    await current.database.db.update(transactionalEmails)
      .set({ leaseExpiresAt: new Date(Date.now() - 60_000) })
      .where(eq(transactionalEmails.id, queued.id));
    const runB = await current.publisher.runOnce("email-stale-b");
    expect(runB.sent).toBe(1);

    releaseA?.();
    await runA;

    const row = await readRow(current, queued.id);
    // Unfenced, A's failure would send this delivered message back to `pending` -- and B already cleared the
    // body, so the retry would deliver an empty message to the customer.
    expect(row!.state).toBe("sent");
    expect(row!.claimGeneration).toBe(2);
    expect(row!.bodyText).toBeNull();
    expect(current.transport.sent).toHaveLength(1);
  }, 60_000);

  it("recovers a message whose publisher died mid-send, instead of losing it", async () => {
    harness = await createHarness();
    const queued = await harness.emails.enqueue(verification("recovered@example.com"));
    // Exactly what a killed publisher leaves behind: claimed, leased, and the lease now expired.
    await harness.database.db.update(transactionalEmails)
      .set({
        state: "sending",
        attempts: 1,
        claimGeneration: 1,
        leasedBy: "email-dead-worker",
        leaseExpiresAt: new Date(Date.now() - 60_000),
      })
      .where(eq(transactionalEmails.id, queued.id));

    const run = await harness.publisher.runOnce("email-test-6");
    expect(run.sent).toBe(1);
    const row = await readRow(harness, queued.id);
    expect(row!.state).toBe("sent");
    // The recovered attempt is counted, so a message cannot be retried forever by dying publishers.
    expect(row!.attempts).toBe(2);
  }, 60_000);
});
