import { Injectable } from "@nestjs/common";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { assistantFolderOrderKey, assistantOrderKey, assistantRelocationKey, lockTextKeys } from "../../common/db/advisory-lock.js";
import { assistantFolders, assistants, auditEvents, outboxEvents } from "../../common/db/schema.js";
import { Errors } from "../../common/errors/api-error.js";
import type { Principal } from "../../common/http/request-context.js";
import { newId } from "../../common/security/ids.js";

function normalizeName(name: string): string {
  return name.trim().normalize("NFKC").toLocaleLowerCase("en-US");
}

function actor(principal: Principal) {
  return { actorType: principal.authType === "session" ? "user" : "api_key", actorId: principal.actorId };
}

@Injectable()
export class AssistantFolderService {
  constructor(private readonly database: Database) {}

  async list(orgId: string) {
    const rows = await this.database.db
      .select({
        id: assistantFolders.id,
        name: assistantFolders.name,
        position: assistantFolders.position,
        createdAt: assistantFolders.createdAt,
        updatedAt: assistantFolders.updatedAt,
        assistantCount: sql<number>`count(${assistants.id})::int`,
      })
      .from(assistantFolders)
      .leftJoin(
        assistants,
        and(
          eq(assistants.folderId, assistantFolders.id),
          eq(assistants.orgId, orgId),
          isNull(assistants.deletedAt),
        ),
      )
      .where(and(eq(assistantFolders.orgId, orgId), isNull(assistantFolders.deletedAt)))
      .groupBy(assistantFolders.id)
      .orderBy(asc(assistantFolders.position), asc(assistantFolders.createdAt));

    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      assistantCount: row.assistantCount,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    }));
  }

  async create(orgId: string, name: string, principal: Principal, requestId?: string) {
    const id = newId("assistantFolder");
    const normalizedName = normalizeName(name);
    const now = new Date();
    try {
      await this.database.db.transaction(async (tx) => {
        await lockTextKeys(tx, [assistantFolderOrderKey(orgId)]);
        const [{ maxPosition = -1 } = { maxPosition: -1 }] = await tx
          .select({ maxPosition: sql<number>`coalesce(max(${assistantFolders.position}), -1)::int` })
          .from(assistantFolders)
          .where(and(eq(assistantFolders.orgId, orgId), isNull(assistantFolders.deletedAt)));
        await tx.insert(assistantFolders).values({
          id,
          orgId,
          name,
          normalizedName,
          position: maxPosition + 1,
          createdAt: now,
          updatedAt: now,
        });
        await this.appendEvents(tx, orgId, principal, requestId, "assistant_folder.created", id, { name });
      });
    } catch (error: any) {
      if (error?.code === "23505" || error?.cause?.code === "23505" || String(error?.message).includes("23505") || String(error).includes("assistant_folders_org_name_uidx")) {
        throw Errors.conflict("FOLDER_NAME_EXISTS", "A folder with this name already exists.");
      }
      throw error;
    }
    return { id, name, assistantCount: 0, createdAt: now.toISOString(), updatedAt: now.toISOString() };
  }

  async rename(orgId: string, id: string, name: string, principal: Principal, requestId?: string) {
    const now = new Date();
    try {
      await this.database.db.transaction(async (tx) => {
        const rows = await tx.update(assistantFolders)
          .set({ name, normalizedName: normalizeName(name), updatedAt: now })
          .where(and(eq(assistantFolders.id, id), eq(assistantFolders.orgId, orgId), isNull(assistantFolders.deletedAt)))
          .returning({ id: assistantFolders.id });
        if (!rows.length) throw Errors.notFound("assistant_folder");
        await this.appendEvents(tx, orgId, principal, requestId, "assistant_folder.renamed", id, { name });
      });
    } catch (error: any) {
      if (error?.code === "23505" || error?.cause?.code === "23505" || String(error?.message).includes("23505") || String(error).includes("assistant_folders_org_name_uidx")) {
        throw Errors.conflict("FOLDER_NAME_EXISTS", "A folder with this name already exists.");
      }
      throw error;
    }
    const folders = await this.list(orgId);
    const folder = folders.find((item) => item.id === id);
    if (!folder) throw Errors.notFound("assistant_folder");
    return folder;
  }

  async reorder(orgId: string, folderIds: string[], principal: Principal, requestId?: string): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [assistantFolderOrderKey(orgId)]);
      const current = await tx.select({ id: assistantFolders.id }).from(assistantFolders)
        .where(and(eq(assistantFolders.orgId, orgId), isNull(assistantFolders.deletedAt)))
        .orderBy(asc(assistantFolders.position), asc(assistantFolders.createdAt));
      const currentIds = current.map((row) => row.id);
      if (folderIds.length !== currentIds.length || new Set(folderIds).size !== folderIds.length) {
        throw Errors.validation({ folderIds: "folderIds must contain every active folder exactly once." });
      }
      if (folderIds.some((id) => !currentIds.includes(id))) {
        throw Errors.validation({ folderIds: "One or more folders do not belong to this organization." });
      }
      for (let position = 0; position < folderIds.length; position += 1) {
        const folderId = folderIds[position]!;
        await tx.update(assistantFolders).set({ position, updatedAt: new Date() })
          .where(and(eq(assistantFolders.id, folderId), eq(assistantFolders.orgId, orgId)));
      }
      await this.appendEvents(tx, orgId, principal, requestId, "assistant_folder.reordered", "collection", { folderIds });
    });
  }

  async delete(orgId: string, id: string, principal: Principal, requestId?: string): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      // Lock hierarchy: relocation -> assistant order(s) -> folder order.
      // Every cross-folder assistant mutation follows this hierarchy so concurrent moves,
      // deletes and folder deletion cannot form a lock-order cycle.
      await lockTextKeys(tx, [assistantRelocationKey(orgId)]);
      await lockTextKeys(tx, [assistantOrderKey(orgId, id), assistantOrderKey(orgId, null)]);
      await lockTextKeys(tx, [assistantFolderOrderKey(orgId)]);
      const [folder] = await tx.select().from(assistantFolders)
        .where(and(eq(assistantFolders.id, id), eq(assistantFolders.orgId, orgId), isNull(assistantFolders.deletedAt)))
        .limit(1)
        .for("update");
      if (!folder) throw Errors.notFound("assistant_folder");

      const root = await tx.select({ id: assistants.id }).from(assistants)
        .where(and(eq(assistants.orgId, orgId), isNull(assistants.folderId), isNull(assistants.deletedAt)))
        .orderBy(asc(assistants.position), asc(assistants.createdAt));
      const contained = await tx.select({ id: assistants.id }).from(assistants)
        .where(and(eq(assistants.orgId, orgId), eq(assistants.folderId, id), isNull(assistants.deletedAt)))
        .orderBy(asc(assistants.position), asc(assistants.createdAt));

      let position = root.length;
      for (const assistant of contained) {
        await tx.update(assistants).set({
          folderId: null,
          position,
          revision: sql`${assistants.revision} + 1`,
          updatedAt: new Date(),
        }).where(and(eq(assistants.id, assistant.id), eq(assistants.orgId, orgId)));
        const who = actor(principal);
        await tx.insert(auditEvents).values({
          id: newId("audit"),
          orgId,
          actorType: who.actorType,
          actorId: who.actorId,
          action: "assistant.moved",
          resourceType: "assistant",
          resourceId: assistant.id,
          requestId,
          metadata: { folderId: null, reason: "folder_deleted", deletedFolderId: id },
        });
        await tx.insert(outboxEvents).values({
          id: newId("event"),
          orgId,
          eventType: "assistant.moved",
          aggregateType: "assistant",
          aggregateId: assistant.id,
          payload: { id: assistant.id, folderId: null, reason: "folder_deleted", deletedFolderId: id },
        });
        position += 1;
      }

      await tx.update(assistantFolders).set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(assistantFolders.id, id), eq(assistantFolders.orgId, orgId)));

      const remaining = await tx.select({ id: assistantFolders.id }).from(assistantFolders)
        .where(and(eq(assistantFolders.orgId, orgId), isNull(assistantFolders.deletedAt)))
        .orderBy(asc(assistantFolders.position), asc(assistantFolders.createdAt));
      for (let nextPosition = 0; nextPosition < remaining.length; nextPosition += 1) {
        const remainingFolderId = remaining[nextPosition]!.id;
        await tx.update(assistantFolders).set({ position: nextPosition })
          .where(and(eq(assistantFolders.id, remainingFolderId), eq(assistantFolders.orgId, orgId)));
      }

      await this.appendEvents(tx, orgId, principal, requestId, "assistant_folder.deleted", id, {
        name: folder.name,
        unfiledAssistantCount: contained.length,
      });
    });
  }

  async assertOwnsFolders(orgId: string, ids: string[]): Promise<void> {
    if (!ids.length) return;
    const rows = await this.database.db.select({ id: assistantFolders.id }).from(assistantFolders)
      .where(and(eq(assistantFolders.orgId, orgId), inArray(assistantFolders.id, ids), isNull(assistantFolders.deletedAt)));
    if (rows.length !== new Set(ids).size) throw Errors.notFound("assistant_folder");
  }

  private async appendEvents(
    tx: any,
    orgId: string,
    principal: Principal,
    requestId: string | undefined,
    eventType: string,
    resourceId: string,
    metadata: Record<string, unknown>,
  ) {
    const who = actor(principal);
    await tx.insert(auditEvents).values({
      id: newId("audit"),
      orgId,
      actorType: who.actorType,
      actorId: who.actorId,
      action: eventType,
      resourceType: "assistant_folder",
      resourceId,
      requestId,
      metadata,
    });
    await tx.insert(outboxEvents).values({
      id: newId("event"),
      orgId,
      eventType,
      aggregateType: "assistant_folder",
      aggregateId: resourceId,
      payload: { id: resourceId, ...metadata },
    });
  }
}
