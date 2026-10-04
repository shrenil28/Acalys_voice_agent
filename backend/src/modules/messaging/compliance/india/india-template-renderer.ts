import { Injectable } from "@nestjs/common";
import { and, asc, eq, isNull, or } from "drizzle-orm";
import type { Database } from "../../../../common/db/database.js";
import {
  indiaContentTemplates, indiaContentTemplateVariables, indiaHeaders, indiaTemplateAllowedResources,
} from "../../../../common/db/schema.js";
import { sha256Hex } from "../../../../common/security/hashing.js";
import type { MessageTemplateRenderer, RenderedTemplate } from "../../message-templates.js";
import type { MessagingEndpointRef } from "../../sms-domain.js";
import { renderTemplate, type IndiaAllowedResource, type IndiaTemplateVariable } from "./india-template.js";

type Reader = Pick<Database["db"], "select">;

/** India Content Template ids carry this prefix (see `newId("indiaContentTemplate")`). */
const TEMPLATE_ID = /^intp_[A-Za-z0-9]{1,60}$/;

/**
 * Renders an India DLT Content Template (SMS phase 4A): the registered structure, each value
 * validated against its pre-tagged slot and the PE's whitelist (only verified entries), the fixed
 * text exactly as registered. Whether the template may be used at all -- approved, active, of this
 * Header, the right category -- is the India policy's decision, not the renderer's.
 */
@Injectable()
export class IndiaTemplateRenderer implements MessageTemplateRenderer {
  owns(templateId: string): boolean {
    return TEMPLATE_ID.test(templateId);
  }

  async renderTx(db: Reader, input: {
    orgId: string; endpoint: MessagingEndpointRef; templateId: string; variables: Readonly<Record<string, unknown>>;
  }): Promise<RenderedTemplate | null> {
    const loaded = await loadIndiaTemplateTx(db, input.orgId, input.templateId);
    if (!loaded) return null;
    // Only a template of the very Header this endpoint is (one template, one Header): from any
    // other sender -- another Header, a phone number -- it is no template at all.
    const [header] = await db.select({ id: indiaHeaders.id }).from(indiaHeaders).where(and(
      eq(indiaHeaders.orgId, input.orgId), eq(indiaHeaders.id, loaded.template.headerId), eq(indiaHeaders.endpointId, input.endpoint.id),
    )).limit(1);
    if (!header) return null;
    const result = renderTemplate({ ast: loaded.template.ast, variables: loaded.variables }, input.variables, loaded.resources);
    return {
      templateId: loaded.template.id,
      templateVersion: loaded.template.version,
      body: result.body,
      problems: result.problems,
      bodySha256: result.body === null ? null : sha256Hex(result.body),
    };
  }
}

/** A template with its slots and the resources its values may name (verified only), by organization. */
export async function loadIndiaTemplateTx(db: Reader, orgId: string, templateId: string) {
  const [template] = await db.select().from(indiaContentTemplates)
    .where(and(eq(indiaContentTemplates.orgId, orgId), eq(indiaContentTemplates.id, templateId))).limit(1);
  if (!template) return null;
  const variableRows = await db.select().from(indiaContentTemplateVariables)
    .where(and(eq(indiaContentTemplateVariables.orgId, orgId), eq(indiaContentTemplateVariables.templateId, template.id)))
    .orderBy(asc(indiaContentTemplateVariables.position));
  const variables: IndiaTemplateVariable[] = variableRows.map((row) => ({ key: row.variableKey, tag: row.tag, maxLength: row.maxLength, label: row.label }));
  const resourceRows = await db.select({ kind: indiaTemplateAllowedResources.kind, normalizedValue: indiaTemplateAllowedResources.normalizedValue, verification: indiaTemplateAllowedResources.verification })
    .from(indiaTemplateAllowedResources).where(and(
      eq(indiaTemplateAllowedResources.orgId, orgId),
      eq(indiaTemplateAllowedResources.principalEntityId, template.principalEntityId),
      or(isNull(indiaTemplateAllowedResources.templateId), eq(indiaTemplateAllowedResources.templateId, template.id)),
    ));
  // A customer's declaration is not whitelisting: only what an operator or a provider verified counts.
  const resources: IndiaAllowedResource[] = resourceRows
    .filter((row) => row.verification === "manual_verified" || row.verification === "provider_api")
    .map((row) => ({ kind: row.kind, normalizedValue: row.normalizedValue }));
  return { template, variables, resources };
}
