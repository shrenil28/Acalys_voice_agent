import { Injectable } from "@nestjs/common";
import { and, desc, eq, isNull, lt, sql, type SQL } from "drizzle-orm";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { Database } from "../../common/db/database.js";
import { auditEvents, idempotencyKeys, phoneNumbers } from "../../common/db/schema.js";
import { isPostgresConstraint } from "../../common/db/postgres-error.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import type { Principal } from "../../common/http/request-context.js";
import { newId } from "../../common/security/ids.js";
import { requestHash, validateIdempotencyKey } from "../idempotency/idempotency.js";
import { phoneNumberSecret, type ImportPhoneNumber, type PhoneNumberList, type UpdatePhoneNumber } from "./phone-number.schemas.js";
import { phoneNumberSecretAad } from "./phone-number-secret.js";

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];
type Row = typeof phoneNumbers.$inferSelect;
type Context = { principal: Principal; requestId?: string };
type PhoneEvent = "phone_number.registered" | "phone_number.updated" | "phone_number.deleted";

export function presentPhoneNumber(row: Row) {
  return {
    id: row.id, provider: row.provider, number: row.number ?? row.sipUri ?? "", label: row.name,
    smsEnabled: row.smsEnabled, revision: row.revision, status: row.registrationStatus,
    hasProviderCredentials: row.providerSecretCiphertext !== null,
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
  };
}

@Injectable()
export class PhoneNumberService {
  constructor(private readonly database: Database, private readonly encryption: EncryptionService) {}

  async list(orgId: string, query: PhoneNumberList) {
    const filters: SQL[] = [eq(phoneNumbers.orgId, orgId), isNull(phoneNumbers.deletedAt)];
    if (query.after) filters.push(lt(phoneNumbers.id, query.after));
    if (query.search) {
      const pattern = `%${query.search.replace(/[\\%_]/g, "\\$&")}%`;
      filters.push(sql`(${phoneNumbers.name} ILIKE ${pattern} OR ${phoneNumbers.number} ILIKE ${pattern})`);
    }
    const rows = await this.database.db.select().from(phoneNumbers).where(and(...filters))
      .orderBy(desc(phoneNumbers.id)).limit(query.limit + 1);
    return { items: rows.slice(0, query.limit).map(presentPhoneNumber),
      nextCursor: rows.length > query.limit ? rows[query.limit - 1]!.id : null };
  }

  async get(orgId: string, id: string) {
    const [row] = await this.database.db.select().from(phoneNumbers).where(and(
      eq(phoneNumbers.orgId, orgId), eq(phoneNumbers.id, id), isNull(phoneNumbers.deletedAt),
    ));
    if (!row) throw Errors.notFound("phone_number");
    return presentPhoneNumber(row);
  }

  async register(orgId: string, input: ImportPhoneNumber, context: Context, rawKey: string) {
    let key: string;
    try { key = validateIdempotencyKey(rawKey); } catch { throw Errors.validation({ idempotencyKey: "Use 1–255 visible ASCII characters." }); }
    // The digest detects drift without retaining the credential-bearing request body.
    const hash = requestHash(input);
    const route = `POST /dashboard/v1/phone-numbers:${context.principal.actorId}`;
    try {
      return await this.database.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([orgId, route, key])}, 0))`);
        await tx.delete(idempotencyKeys).where(and(eq(idempotencyKeys.orgId, orgId), eq(idempotencyKeys.route, route),
          eq(idempotencyKeys.key, key), sql`${idempotencyKeys.expiresAt} <= clock_timestamp()`));
        const [prior] = await tx.select().from(idempotencyKeys).where(and(eq(idempotencyKeys.orgId, orgId),
          eq(idempotencyKeys.route, route), eq(idempotencyKeys.key, key)));
        if (prior) {
          if (prior.requestHash !== hash) throw Errors.conflict("IDEMPOTENCY_KEY_REUSED", "This key was used for a different registration.");
          return prior.responseBody as ReturnType<typeof presentPhoneNumber>;
        }
        const [existing] = await tx.select({ id: phoneNumbers.id }).from(phoneNumbers).where(and(
          eq(phoneNumbers.orgId, orgId), eq(phoneNumbers.number, input.number), isNull(phoneNumbers.deletedAt),
        ));
        if (existing) throw Errors.conflict("PHONE_NUMBER_EXISTS", "This number is already registered in this organization.");
        const id = newId("phoneNumber");
        const encrypted = this.encryption.encrypt(JSON.stringify(phoneNumberSecret(input)), phoneNumberSecretAad(orgId, id));
        const [row] = await tx.insert(phoneNumbers).values({ id, orgId, provider: input.provider,
          number: input.number, name: input.label, smsEnabled: input.provider === "twilio" && input.smsEnabled,
          registrationStatus: "requires_setup", providerSecretCiphertext: encrypted.ciphertext,
          providerSecretIv: encrypted.iv, providerSecretTag: encrypted.tag, providerSecretKeyVersion: encrypted.keyVersion,
        }).returning();
        const result = presentPhoneNumber(row!);
        await this.event(tx, context, orgId, id, "phone_number.registered");
        await tx.insert(idempotencyKeys).values({ id: newId("idempotency"), orgId, route, key, requestHash: hash,
          resourceType: "phone_number", resourceId: id, responseStatus: 201, responseBody: result,
          expiresAt: sql`clock_timestamp() + interval '24 hours'`,
        });
        return result;
      });
    } catch (error) {
      /**
       * BOTH unique indexes, because the older one fires first.
       *
       * `phone_numbers_org_number_uidx` (0011) covers (org_id, number) wherever a number exists,
       * so it is strictly broader than the registration index added here and wins the race. The
       * pre-check above catches the sequential case; only concurrent registrations reach an
       * index at all, and they were reaching the wrong catch and escaping as INTERNAL_ERROR.
       */
      if (isPostgresConstraint(error, "23505", [
        "phone_numbers_registered_number_uidx",
        "phone_numbers_org_number_uidx",
      ])) {
        throw Errors.conflict("PHONE_NUMBER_EXISTS", "This number is already registered in this organization.");
      }
      throw error;
    }
  }

  async update(orgId: string, id: string, input: UpdatePhoneNumber, revision: number, context: Context) {
    return this.database.db.transaction(async (tx) => {
      const row = await this.lock(tx, orgId, id, revision);
      if (input.smsEnabled !== undefined && row.provider !== "twilio") {
        throw Errors.validation({ smsEnabled: "SMS configuration is supported only for Twilio registrations." });
      }
      const [next] = await tx.update(phoneNumbers).set({ name: input.label ?? row.name,
        smsEnabled: input.smsEnabled ?? row.smsEnabled, revision: row.revision + 1, updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(phoneNumbers.orgId, orgId), eq(phoneNumbers.id, id))).returning();
      await this.event(tx, context, orgId, id, "phone_number.updated");
      return presentPhoneNumber(next!);
    });
  }

  async remove(orgId: string, id: string, revision: number, context: Context) {
    await this.database.db.transaction(async (tx) => {
      const row = await this.lock(tx, orgId, id, revision);
      if (row.registrationStatus !== "requires_setup") {
        throw Errors.conflict("PHONE_NUMBER_RELEASE_REQUIRED", "This existing endpoint must be released through its provider before removal.");
      }
      await tx.update(phoneNumbers).set({ deletedAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
        revision: row.revision + 1, providerSecretCiphertext: null, providerSecretIv: null,
        providerSecretTag: null, providerSecretKeyVersion: null,
      }).where(and(eq(phoneNumbers.orgId, orgId), eq(phoneNumbers.id, id)));
      await this.event(tx, context, orgId, id, "phone_number.deleted");
    });
  }

  private async lock(tx: Transaction, orgId: string, id: string, revision: number) {
    const [row] = await tx.select().from(phoneNumbers).where(and(eq(phoneNumbers.orgId, orgId),
      eq(phoneNumbers.id, id), isNull(phoneNumbers.deletedAt))).for("update");
    if (!row) throw Errors.notFound("phone_number");
    if (row.revision !== revision) throw Errors.preconditionFailed({ currentRevision: row.revision });
    if (row.registrationStatus !== "requires_setup") {
      throw new ApiError(409, "PHONE_NUMBER_MIGRATION_REQUIRED", "This existing endpoint needs provider reconciliation before editing.");
    }
    return row;
  }

  private async event(tx: Transaction, context: Context, orgId: string, id: string, type: PhoneEvent) {
    await tx.insert(auditEvents).values({ id: newId("audit"), orgId,
      actorType: context.principal.authType === "session" ? "user" : "api_key",
      actorId: context.principal.actorId, action: type, resourceType: "phone_number", resourceId: id,
      requestId: context.requestId, metadata: {},
    });
    await emitPlatformEvent(tx, { orgId, type, aggregateId: id, payload: { id } });
  }
}
