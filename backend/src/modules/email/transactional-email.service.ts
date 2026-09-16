import { Injectable } from "@nestjs/common";
import { and, eq } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { transactionalEmails } from "../../common/db/schema.js";
import { newId } from "../../common/security/ids.js";

/** The caller's open transaction, typed the way the rest of the codebase types one. */
type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];

/**
 * What a message is for. Kept narrow on purpose: each identity slice adds its own kind with its own template,
 * and an unrecognised kind never reaches the outbox.
 */
export type TransactionalEmailKind =
  | "email.verification"
  | "password.reset"
  | "password.changed"
  | "organization.invitation";

export type EnqueueEmailInput = {
  kind: TransactionalEmailKind;
  to: string;
  subject: string;
  text: string;
  html?: string;
  orgId?: string | null;
  userId?: string | null;
  /**
   * Makes a repeat of the same request one message. A customer who clicks "resend" twice, or a retried
   * request that reaches the server twice, must not produce two live links to the same address.
   */
  idempotencyKey?: string | null;
};

/**
 * Production readiness R3, slice 1: enqueue only.
 *
 * The row is written through the caller's transaction, so the message and the state change that justifies it
 * commit or roll back together. Nothing here talks to a mail server: a slow SMTP host must never hold a
 * signup open, and a signup that already committed must never lose its verification message.
 */
@Injectable()
export class TransactionalEmailService {
  constructor(private readonly database: Database) {}

  async enqueue(input: EnqueueEmailInput, tx?: Transaction): Promise<{ id: string; created: boolean }> {
    const db = tx ?? this.database.db;
    const id = newId("transactionalEmail");
    const inserted = await db.insert(transactionalEmails).values({
      id,
      orgId: input.orgId ?? null,
      userId: input.userId ?? null,
      kind: input.kind,
      recipientEmail: input.to,
      subject: input.subject,
      bodyText: input.text,
      bodyHtml: input.html ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
    }).onConflictDoNothing().returning({ id: transactionalEmails.id });

    if (inserted.length > 0) return { id, created: true };

    // The unique index refused it: the same kind, recipient and key is already queued or sent. Report the
    // message that exists rather than inventing a second one.
    const [existing] = await db.select({ id: transactionalEmails.id }).from(transactionalEmails)
      .where(and(
        eq(transactionalEmails.kind, input.kind),
        eq(transactionalEmails.recipientEmail, input.to),
        eq(transactionalEmails.idempotencyKey, input.idempotencyKey ?? ""),
      )).limit(1);
    return { id: existing?.id ?? id, created: false };
  }
}
