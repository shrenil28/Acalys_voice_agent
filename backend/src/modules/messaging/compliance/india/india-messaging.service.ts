import { Injectable } from "@nestjs/common";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import { Database } from "../../../../common/db/database.js";
import { isPostgresCode, isPostgresConstraint } from "../../../../common/db/postgres-error.js";
import {
  auditEvents, indiaConsentTemplates, indiaContentTemplates, indiaContentTemplateVariables, indiaHeaders, indiaMessagingRoutes,
  indiaPrincipalEntities, indiaTelemarketerChainHops, indiaTelemarketerChains, indiaTemplateAllowedResources, messagingEndpointRegistrations,
  messagingEndpoints, messagingRegistrations, telephonyProviderAccounts,
  type IndiaTemplateCategory, type IndiaVariableTag,
} from "../../../../common/db/schema.js";
import { ApiError } from "../../../../common/errors/api-error.js";
import { newId } from "../../../../common/security/ids.js";
import { endpointById } from "../../messaging-endpoints.js";
import { smsSegments } from "../../sms-encoding.js";
import { MessagingComplianceService } from "../messaging-compliance.service.js";
import { MessagingRegistrationService, presentRegistration } from "../messaging-registration.service.js";
import type { RegistrationType } from "../registration-domain.js";
import type {
  ContentTemplateInput, TemplateStructureInput,
} from "./india-messaging.schemas.js";
import { headerCategoryFor, measureTemplate, normalizeResource, renderTemplate, validateTemplateStructure, type IndiaTemplateDefinition } from "./india-template.js";
import { loadIndiaTemplateTx } from "./india-template-renderer.js";

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];
type Reader = Pick<Database["db"], "select">;
type RegistrationRow = typeof messagingRegistrations.$inferSelect;

export type IndiaActor = { readonly authType: "session" | "apiKey"; readonly actorId: string; readonly requestId: string | null };

const NOT_FOUND = {
  principalEntity: () => new ApiError(404, "INDIA_PRINCIPAL_ENTITY_NOT_FOUND", "No such Principal Entity in this organization."),
  header: () => new ApiError(404, "INDIA_HEADER_NOT_FOUND", "No such Header in this organization."),
  template: () => new ApiError(404, "INDIA_TEMPLATE_NOT_FOUND", "No such Content Template in this organization."),
  consentTemplate: () => new ApiError(404, "INDIA_CONSENT_TEMPLATE_NOT_FOUND", "No such Consent Template in this organization."),
  chain: () => new ApiError(404, "INDIA_TELEMARKETER_CHAIN_NOT_FOUND", "No such Telemarketer chain in this organization."),
  route: () => new ApiError(404, "INDIA_ROUTE_NOT_FOUND", "No such route in this organization."),
  resource: () => new ApiError(404, "INDIA_RESOURCE_NOT_FOUND", "No such whitelisted resource in this organization."),
};

const notEditable = () => new ApiError(409, "INDIA_REGISTRATION_NOT_EDITABLE",
  "Only a draft can be changed. A submitted record is the DLT platform's to decide; a changed template is a new version.");

/**
 * India messaging setup (SMS phase 4A): the business's DLT records as Acalys holds them --
 * Principal Entities, Headers, Content and Consent Templates, Telemarketer chains and routes.
 *
 * Nothing is submitted anywhere and no regulatory identifier is invented: every DLT id is the one
 * the business copies from its DLT portal. A record the business creates is a draft; it says it
 * filed it (`submitted`); only an Acalys operator who checked the DLT record (or, later, a provider)
 * records approval. Every record is this organization's alone, and every relation between records
 * stays inside one organization and one Principal Entity -- the database holds the same.
 *
 * No provider is chosen here. A Header becomes a sender only on a delivery account the business
 * names; whether any provider can carry it is the messaging core's answer, and until one can, its
 * sends are judged in full and refused for the missing transport.
 */
@Injectable()
export class IndiaMessagingService {
  constructor(
    private readonly database: Database,
    private readonly registrations: MessagingRegistrationService,
    private readonly compliance: MessagingComplianceService,
  ) {}

  // ---------------------------------------------------------------------------------------------
  // Principal Entities
  // ---------------------------------------------------------------------------------------------

  async createPrincipalEntity(orgId: string, input: { legalName: string; principalEntityId?: string | undefined; entityType?: string | undefined; registrarAccessProvider?: string | undefined }, actor: IndiaActor) {
    return this.uniqueOr(() => this.database.db.transaction(async (tx) => {
      const registration = await this.newRegistrationTx(tx, orgId, "india_principal_entity", `PE ${input.legalName}`, actor);
      const [row] = await tx.insert(indiaPrincipalEntities).values({
        id: newId("indiaPrincipalEntity"), orgId, registrationId: registration.id, legalName: input.legalName,
        principalEntityId: input.principalEntityId ?? null, entityType: input.entityType ?? null, registrarAccessProvider: input.registrarAccessProvider ?? null,
      }).returning();
      await this.auditTx(tx, orgId, actor, "messaging_india.principal_entity_created", row!.id, {});
      return presentPrincipalEntity(row!, registration);
    }), "india_principal_entities_external_idx", "INDIA_PRINCIPAL_ENTITY_EXISTS", "That DLT Entity ID is already recorded in this organization.");
  }

  async updatePrincipalEntity(orgId: string, id: string, input: { legalName?: string | undefined; principalEntityId?: string | undefined; entityType?: string | undefined; registrarAccessProvider?: string | undefined }, actor: IndiaActor) {
    return this.uniqueOr(() => this.database.db.transaction(async (tx) => {
      const row = await this.principalEntityOrThrow(tx, orgId, id);
      const registration = await this.draftRegistrationTx(tx, orgId, row.registrationId);
      const [updated] = await tx.update(indiaPrincipalEntities).set({
        ...defined({ legalName: input.legalName, principalEntityId: input.principalEntityId, entityType: input.entityType, registrarAccessProvider: input.registrarAccessProvider }),
        updatedAt: new Date(),
      }).where(eq(indiaPrincipalEntities.id, row.id)).returning();
      await this.auditTx(tx, orgId, actor, "messaging_india.principal_entity_updated", row.id, {});
      return presentPrincipalEntity(updated!, registration);
    }), "india_principal_entities_external_idx", "INDIA_PRINCIPAL_ENTITY_EXISTS", "That DLT Entity ID is already recorded in this organization.");
  }

  async listPrincipalEntities(orgId: string) {
    const rows = await this.database.db.select({ pe: indiaPrincipalEntities, registration: messagingRegistrations }).from(indiaPrincipalEntities)
      .innerJoin(messagingRegistrations, eq(messagingRegistrations.id, indiaPrincipalEntities.registrationId))
      .where(eq(indiaPrincipalEntities.orgId, orgId)).orderBy(desc(indiaPrincipalEntities.id)).limit(100);
    return { items: rows.map((row) => presentPrincipalEntity(row.pe, row.registration)) };
  }

  async getPrincipalEntity(orgId: string, id: string) {
    const row = await this.principalEntityOrThrow(this.database.db, orgId, id);
    return presentPrincipalEntity(row, await this.registrationTx(this.database.db, orgId, row.registrationId));
  }

  // ---------------------------------------------------------------------------------------------
  // Headers
  // ---------------------------------------------------------------------------------------------

  async createHeader(orgId: string, input: { principalEntityId: string; header: string; category: "promotional" | "service" | "transactional" | "government"; dltHeaderId?: string | undefined }, actor: IndiaActor) {
    return this.uniqueOr(() => this.database.db.transaction(async (tx) => {
      const pe = await this.principalEntityOrThrow(tx, orgId, input.principalEntityId);
      const registration = await this.newRegistrationTx(tx, orgId, "india_header", `Header ${input.header}`, actor);
      const [row] = await tx.insert(indiaHeaders).values({
        id: newId("indiaHeader"), orgId, registrationId: registration.id, principalEntityId: pe.id, header: input.header,
        category: input.category, dltHeaderId: input.dltHeaderId ?? null,
      }).returning();
      await this.auditTx(tx, orgId, actor, "messaging_india.header_created", row!.id, { category: input.category });
      return this.presentHeaderTx(tx, row!, registration);
    }), "india_headers_org_header_idx", "INDIA_HEADER_EXISTS", "That Header is already recorded in this organization.");
  }

  async updateHeader(orgId: string, id: string, input: { header?: string | undefined; category?: "promotional" | "service" | "transactional" | "government" | undefined; dltHeaderId?: string | undefined }, actor: IndiaActor) {
    return this.uniqueOr(() => this.database.db.transaction(async (tx) => {
      const row = await this.headerOrThrow(tx, orgId, id);
      const registration = await this.draftRegistrationTx(tx, orgId, row.registrationId);
      if (input.header !== undefined && row.endpointId) {
        throw new ApiError(409, "INDIA_HEADER_HAS_SENDER", "This Header is already a sender; its identity cannot change.");
      }
      const [updated] = await tx.update(indiaHeaders).set({
        ...defined({ header: input.header, category: input.category, dltHeaderId: input.dltHeaderId }), updatedAt: new Date(),
      }).where(eq(indiaHeaders.id, row.id)).returning();
      await this.auditTx(tx, orgId, actor, "messaging_india.header_updated", row.id, {});
      return this.presentHeaderTx(tx, updated!, registration);
    }), "india_headers_org_header_idx", "INDIA_HEADER_EXISTS", "That Header is already recorded in this organization.");
  }

  async listHeaders(orgId: string) {
    const rows = await this.database.db.select({ header: indiaHeaders, registration: messagingRegistrations }).from(indiaHeaders)
      .innerJoin(messagingRegistrations, eq(messagingRegistrations.id, indiaHeaders.registrationId))
      .where(eq(indiaHeaders.orgId, orgId)).orderBy(desc(indiaHeaders.id)).limit(100);
    return { items: await Promise.all(rows.map((row) => this.presentHeaderTx(this.database.db, row.header, row.registration))) };
  }

  async getHeader(orgId: string, id: string) {
    const row = await this.headerOrThrow(this.database.db, orgId, id);
    return this.presentHeaderTx(this.database.db, row, await this.registrationTx(this.database.db, orgId, row.registrationId));
  }

  /**
   * Make a Header a sender on one of the organization's provider accounts: a messaging endpoint
   * (alphanumeric, India, `dlt_header`), never a phone number. Outbound only -- India two-way is not
   * offered. Whether the account's provider can deliver India DLT traffic is not decided here; until
   * one can, the endpoint's sends stop at "delivery provider required".
   */
  async setHeaderDelivery(orgId: string, id: string, input: { telephonyProviderAccountId: string }, actor: IndiaActor) {
    return this.database.db.transaction(async (tx) => {
      const header = await this.headerOrThrow(tx, orgId, id, true);
      if (header.endpointId) throw new ApiError(409, "INDIA_HEADER_HAS_SENDER", "This Header is already a sender.");
      const [account] = await tx.select({ id: telephonyProviderAccounts.id, provider: telephonyProviderAccounts.providerKey }).from(telephonyProviderAccounts)
        .where(and(eq(telephonyProviderAccounts.orgId, orgId), eq(telephonyProviderAccounts.id, input.telephonyProviderAccountId), isNull(telephonyProviderAccounts.deletedAt)))
        .limit(1);
      if (!account) throw new ApiError(404, "TELEPHONY_PROVIDER_ACCOUNT_NOT_FOUND", "No such provider account in this organization.");
      let endpointId: string;
      try {
        const [endpoint] = await tx.insert(messagingEndpoints).values({
          id: newId("messagingEndpoint"), orgId, kind: "alphanumeric", address: header.header, country: "IN", provider: account.provider,
          telephonyProviderAccountId: account.id, senderClass: "dlt_header", active: true,
        }).returning({ id: messagingEndpoints.id });
        endpointId = endpoint!.id;
      } catch (error) {
        if (isPostgresConstraint(error, "23505", "messaging_endpoints_active_address_idx")) {
          throw new ApiError(409, "INDIA_HEADER_SENDER_EXISTS", "A sender with this Header already exists on this provider.");
        }
        throw error;
      }
      await tx.update(indiaHeaders).set({ endpointId, updatedAt: new Date() }).where(eq(indiaHeaders.id, header.id));
      // The Header's registration is what this sender relies on.
      await tx.insert(messagingEndpointRegistrations).values({ orgId, endpointId, registrationId: header.registrationId, registrationType: "india_header", createdBy: actor.actorId });
      await this.auditTx(tx, orgId, actor, "messaging_india.header_sender_created", header.id, { endpointId, provider: account.provider });
      const [updated] = await tx.select().from(indiaHeaders).where(eq(indiaHeaders.id, header.id)).limit(1);
      return this.presentHeaderTx(tx, updated!, await this.registrationTx(tx, orgId, header.registrationId));
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Consent Templates
  // ---------------------------------------------------------------------------------------------

  async createConsentTemplate(orgId: string, input: { principalEntityId: string; brandName: string; scope: string; canonicalBody?: string | undefined; dltConsentTemplateId?: string | undefined }, actor: IndiaActor) {
    return this.uniqueOr(() => this.database.db.transaction(async (tx) => {
      const pe = await this.principalEntityOrThrow(tx, orgId, input.principalEntityId);
      const registration = await this.newRegistrationTx(tx, orgId, "india_consent_template", `Consent ${input.brandName}`, actor);
      const [row] = await tx.insert(indiaConsentTemplates).values({
        id: newId("indiaConsentTemplate"), orgId, registrationId: registration.id, principalEntityId: pe.id, brandName: input.brandName,
        scope: input.scope, canonicalBody: input.canonicalBody ?? null, dltConsentTemplateId: input.dltConsentTemplateId ?? null,
      }).returning();
      await this.auditTx(tx, orgId, actor, "messaging_india.consent_template_created", row!.id, {});
      return presentConsentTemplate(row!, registration);
    }), "india_consent_templates_external_idx", "INDIA_CONSENT_TEMPLATE_EXISTS", "That DLT Consent Template ID is already recorded in this organization.");
  }

  async updateConsentTemplate(orgId: string, id: string, input: { brandName?: string | undefined; scope?: string | undefined; canonicalBody?: string | undefined; dltConsentTemplateId?: string | undefined }, actor: IndiaActor) {
    return this.uniqueOr(() => this.database.db.transaction(async (tx) => {
      const row = await this.consentTemplateOrThrow(tx, orgId, id);
      const registration = await this.draftRegistrationTx(tx, orgId, row.registrationId);
      const [updated] = await tx.update(indiaConsentTemplates).set({ ...defined(input), updatedAt: new Date() })
        .where(eq(indiaConsentTemplates.id, row.id)).returning();
      await this.auditTx(tx, orgId, actor, "messaging_india.consent_template_updated", row.id, {});
      return presentConsentTemplate(updated!, registration);
    }), "india_consent_templates_external_idx", "INDIA_CONSENT_TEMPLATE_EXISTS", "That DLT Consent Template ID is already recorded in this organization.");
  }

  async listConsentTemplates(orgId: string) {
    const rows = await this.database.db.select({ row: indiaConsentTemplates, registration: messagingRegistrations }).from(indiaConsentTemplates)
      .innerJoin(messagingRegistrations, eq(messagingRegistrations.id, indiaConsentTemplates.registrationId))
      .where(eq(indiaConsentTemplates.orgId, orgId)).orderBy(desc(indiaConsentTemplates.id)).limit(100);
    return { items: rows.map((row) => presentConsentTemplate(row.row, row.registration)) };
  }

  // ---------------------------------------------------------------------------------------------
  // Content Templates
  // ---------------------------------------------------------------------------------------------

  /** Whether a structure can be registered under the rules in force, and how it measures. Writes nothing. */
  validateStructure(input: TemplateStructureInput) {
    const definition = definitionOf(input);
    const measure = measureTemplate(definition);
    return {
      valid: validateTemplateStructure(definition).length === 0,
      problems: validateTemplateStructure(definition),
      canonicalBody: measure.canonicalBody,
      fixedCharacters: measure.fixedCharacters,
      variableCount: measure.variableCount,
      variableCapacity: measure.variableCapacity,
      fixedRatio: measure.fixedRatio,
      // The fixed text's encoding: a non-GSM character anywhere makes every message from it UCS-2.
      fixedEncoding: smsSegments(definition.ast.segments.map((segment) => (segment.type === "fixed" ? segment.value : "")).join("")).encoding,
    };
  }

  async createTemplate(orgId: string, input: ContentTemplateInput, actor: IndiaActor) {
    const checked = this.checkedStructure(input);
    return this.uniqueOr(() => this.database.db.transaction(async (tx) => {
      const header = await this.headerOrThrow(tx, orgId, input.headerId);
      this.checkCategory(header.category, input.category as IndiaTemplateCategory);
      const consentTemplateId = await this.consentTemplateFor(tx, orgId, header.principalEntityId, input.category as IndiaTemplateCategory, input.consentTemplateId);
      const registration = await this.newRegistrationTx(tx, orgId, "india_content_template", `Template ${header.header} v1`, actor);
      const id = newId("indiaContentTemplate");
      await tx.insert(indiaContentTemplates).values({
        id, orgId, registrationId: registration.id, principalEntityId: header.principalEntityId, headerId: header.id, consentTemplateId,
        dltTemplateId: input.dltTemplateId ?? null, category: input.category as IndiaTemplateCategory, version: 1,
        canonicalBody: checked.measure.canonicalBody, ast: { segments: [...checked.definition.ast.segments] },
        fixedCharacters: checked.measure.fixedCharacters, variableCount: checked.measure.variableCount, variableCapacity: checked.measure.variableCapacity,
        variableExceptionReference: input.variableExceptionReference ?? null,
      });
      await this.insertVariablesTx(tx, orgId, id, checked.definition);
      await this.auditTx(tx, orgId, actor, "messaging_india.template_created", id, { category: input.category, version: 1, variableCount: checked.measure.variableCount });
      return this.getTemplateTx(tx, orgId, id);
    }), "india_content_templates_external_idx", "INDIA_TEMPLATE_EXISTS", "That DLT Template ID is already recorded in this organization.");
  }

  /** Change a draft. Once submitted, the content is frozen (the database refuses): a change is a new version. */
  async updateTemplate(orgId: string, id: string, input: Partial<Omit<ContentTemplateInput, "headerId">>, actor: IndiaActor) {
    return this.uniqueOr(() => this.database.db.transaction(async (tx) => {
      const template = await this.templateOrThrow(tx, orgId, id, true);
      await this.draftRegistrationTx(tx, orgId, template.registrationId);
      if (template.contentFrozenAt) throw notEditable();
      const header = await this.headerOrThrow(tx, orgId, template.headerId);
      const current = await loadIndiaTemplateTx(tx, orgId, id);
      const structure: TemplateStructureInput = {
        segments: input.segments ?? template.ast.segments,
        variables: input.variables ?? current!.variables.map((variable) => ({ key: variable.key, tag: variable.tag, maxLength: variable.maxLength, ...(variable.label ? { label: variable.label } : {}) })),
        variableExceptionReference: input.variableExceptionReference ?? template.variableExceptionReference ?? undefined,
      };
      const checked = this.checkedStructure(structure);
      const category = (input.category ?? template.category) as IndiaTemplateCategory;
      this.checkCategory(header.category, category);
      const consentTemplateId = await this.consentTemplateFor(tx, orgId, header.principalEntityId, category, input.consentTemplateId ?? template.consentTemplateId ?? undefined);
      await tx.delete(indiaContentTemplateVariables).where(and(eq(indiaContentTemplateVariables.orgId, orgId), eq(indiaContentTemplateVariables.templateId, id)));
      await tx.update(indiaContentTemplates).set({
        category, consentTemplateId, dltTemplateId: input.dltTemplateId ?? template.dltTemplateId,
        canonicalBody: checked.measure.canonicalBody, ast: { segments: [...checked.definition.ast.segments] },
        fixedCharacters: checked.measure.fixedCharacters, variableCount: checked.measure.variableCount, variableCapacity: checked.measure.variableCapacity,
        variableExceptionReference: structure.variableExceptionReference ?? null, updatedAt: new Date(),
      }).where(eq(indiaContentTemplates.id, id));
      await this.insertVariablesTx(tx, orgId, id, checked.definition);
      await this.auditTx(tx, orgId, actor, "messaging_india.template_updated", id, { version: template.version });
      return this.getTemplateTx(tx, orgId, id);
    }), "india_content_templates_external_idx", "INDIA_TEMPLATE_EXISTS", "That DLT Template ID is already recorded in this organization.");
  }

  /** A new draft version of a template, copied from it, to be changed and registered anew. */
  async newTemplateVersion(orgId: string, id: string, actor: IndiaActor) {
    return this.database.db.transaction(async (tx) => {
      const template = await this.templateOrThrow(tx, orgId, id);
      const current = (await loadIndiaTemplateTx(tx, orgId, id))!;
      const header = await this.headerOrThrow(tx, orgId, template.headerId);
      const version = template.version + 1;
      const registration = await this.newRegistrationTx(tx, orgId, "india_content_template", `Template ${header.header} v${version}`, actor);
      const newIdValue = newId("indiaContentTemplate");
      await tx.insert(indiaContentTemplates).values({
        id: newIdValue, orgId, registrationId: registration.id, principalEntityId: template.principalEntityId, headerId: template.headerId,
        consentTemplateId: template.consentTemplateId, dltTemplateId: null, category: template.category, version, supersedesTemplateId: template.id,
        canonicalBody: template.canonicalBody, ast: template.ast, fixedCharacters: template.fixedCharacters, variableCount: template.variableCount,
        variableCapacity: template.variableCapacity, variableExceptionReference: template.variableExceptionReference,
      });
      await this.insertVariablesTx(tx, orgId, newIdValue, { ast: template.ast, variables: current.variables, exceptionReference: template.variableExceptionReference });
      await this.auditTx(tx, orgId, actor, "messaging_india.template_versioned", newIdValue, { supersedes: template.id, version });
      return this.getTemplateTx(tx, orgId, newIdValue);
    });
  }

  async listTemplates(orgId: string, query: { headerId?: string | undefined } = {}) {
    const rows = await this.database.db.select({ id: indiaContentTemplates.id }).from(indiaContentTemplates)
      .where(and(eq(indiaContentTemplates.orgId, orgId), ...(query.headerId ? [eq(indiaContentTemplates.headerId, query.headerId)] : [])))
      .orderBy(desc(indiaContentTemplates.id)).limit(100);
    return { items: await Promise.all(rows.map((row) => this.getTemplateTx(this.database.db, orgId, row.id))) };
  }

  async getTemplate(orgId: string, id: string) {
    return this.getTemplateTx(this.database.db, orgId, id);
  }

  /**
   * A template rendered with these values, exactly as a send would render it -- slots validated,
   * whitelist applied -- with its encoding and segments. No recipient, no policy, nothing sent.
   */
  async previewTemplate(orgId: string, id: string, variables: Readonly<Record<string, unknown>>) {
    const loaded = await loadIndiaTemplateTx(this.database.db, orgId, id);
    if (!loaded) throw NOT_FOUND.template();
    const result = renderTemplate({ ast: loaded.template.ast, variables: loaded.variables }, variables, loaded.resources);
    return {
      sent: false,
      templateId: loaded.template.id,
      version: loaded.template.version,
      body: result.body,
      problems: result.problems,
      encoding: result.body === null ? null : smsSegments(result.body),
    };
  }

  /** The business filed the record on its DLT portal: submitted, awaiting the DLT decision. Freezes a template's content. */
  async submit(orgId: string, kind: "principal_entity" | "header" | "template" | "consent_template" | "chain", id: string, input: { externalRegistrationId?: string | undefined }, actor: IndiaActor) {
    const db = this.database.db;
    const registrationId = kind === "principal_entity" ? (await this.principalEntityOrThrow(db, orgId, id)).registrationId
      : kind === "header" ? (await this.headerOrThrow(db, orgId, id)).registrationId
        : kind === "template" ? (await this.templateOrThrow(db, orgId, id)).registrationId
          : kind === "consent_template" ? (await this.consentTemplateOrThrow(db, orgId, id)).registrationId
            : (await this.chainOrThrow(db, orgId, id)).registrationId;
    if (kind === "template") {
      const template = await this.templateOrThrow(db, orgId, id);
      const loaded = (await loadIndiaTemplateTx(db, orgId, id))!;
      const problems = validateTemplateStructure({ ast: template.ast, variables: loaded.variables, exceptionReference: template.variableExceptionReference });
      if (problems.length > 0) throw new ApiError(422, "INDIA_TEMPLATE_STRUCTURE_INVALID", "This template's structure cannot be registered under the rules in force.", { problems });
    }
    return this.registrations.transition(orgId, registrationId, { to: "submitted", externalRegistrationId: input.externalRegistrationId }, "customer", { kind: "principal", ...actor });
  }

  // ---------------------------------------------------------------------------------------------
  // Whitelisted resources
  // ---------------------------------------------------------------------------------------------

  /** Declare a URL, domain, OTT/APK link or callback number the PE whitelisted. Usable only once verified. */
  async addResource(orgId: string, principalEntityId: string, input: { kind: "url_domain" | "url" | "ott_link" | "apk_link" | "callback_number"; value: string; templateId?: string | undefined }, actor: IndiaActor) {
    const normalized = normalizeResource(input.kind, input.value);
    if (!normalized) throw new ApiError(422, "INDIA_RESOURCE_INVALID", "That is not a valid value of this kind.", { kind: input.kind });
    return this.uniqueOr(() => this.database.db.transaction(async (tx) => {
      const pe = await this.principalEntityOrThrow(tx, orgId, principalEntityId);
      if (input.templateId) {
        const template = await this.templateOrThrow(tx, orgId, input.templateId);
        if (template.principalEntityId !== pe.id) throw NOT_FOUND.template();
      }
      const [row] = await tx.insert(indiaTemplateAllowedResources).values({
        id: newId("indiaAllowedResource"), orgId, principalEntityId: pe.id, templateId: input.templateId ?? null,
        kind: input.kind, value: input.value, normalizedValue: normalized, verification: "declared",
      }).returning();
      await this.auditTx(tx, orgId, actor, "messaging_india.resource_declared", row!.id, { kind: input.kind });
      return presentResource(row!);
    }), "india_template_allowed_resources_value_idx", "INDIA_RESOURCE_EXISTS", "That resource is already recorded for this Principal Entity.");
  }

  async listResources(orgId: string, principalEntityId: string) {
    await this.principalEntityOrThrow(this.database.db, orgId, principalEntityId);
    const rows = await this.database.db.select().from(indiaTemplateAllowedResources).where(and(
      eq(indiaTemplateAllowedResources.orgId, orgId), eq(indiaTemplateAllowedResources.principalEntityId, principalEntityId),
    )).orderBy(desc(indiaTemplateAllowedResources.id)).limit(500);
    return { items: rows.map(presentResource) };
  }

  async removeResource(orgId: string, id: string, actor: IndiaActor) {
    await this.database.db.transaction(async (tx) => {
      const [row] = await tx.delete(indiaTemplateAllowedResources)
        .where(and(eq(indiaTemplateAllowedResources.orgId, orgId), eq(indiaTemplateAllowedResources.id, id))).returning();
      if (!row) throw NOT_FOUND.resource();
      await this.auditTx(tx, orgId, actor, "messaging_india.resource_removed", id, { kind: row.kind });
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Telemarketer chains and routes
  // ---------------------------------------------------------------------------------------------

  async createChain(orgId: string, input: { principalEntityId: string; chainReference?: string | undefined; hops: { function: "aggregator" | "delivery"; telemarketerName: string; telemarketerRegistrationId?: string | undefined }[] }, actor: IndiaActor) {
    return this.database.db.transaction(async (tx) => {
      const pe = await this.principalEntityOrThrow(tx, orgId, input.principalEntityId);
      const registration = await this.newRegistrationTx(tx, orgId, "india_telemarketer_chain", `Chain ${input.chainReference ?? pe.legalName}`.slice(0, 120), actor);
      const id = newId("indiaTelemarketerChain");
      await tx.insert(indiaTelemarketerChains).values({ id, orgId, registrationId: registration.id, principalEntityId: pe.id, chainReference: input.chainReference ?? null });
      await tx.insert(indiaTelemarketerChainHops).values(input.hops.map((hop, index) => ({
        orgId, chainId: id, position: index + 1, function: hop.function, telemarketerName: hop.telemarketerName,
        telemarketerRegistrationId: hop.telemarketerRegistrationId ?? null,
      })));
      await this.auditTx(tx, orgId, actor, "messaging_india.chain_created", id, { hops: input.hops.length });
      return this.getChainTx(tx, orgId, id);
    });
  }

  async listChains(orgId: string) {
    const rows = await this.database.db.select({ id: indiaTelemarketerChains.id }).from(indiaTelemarketerChains)
      .where(eq(indiaTelemarketerChains.orgId, orgId)).orderBy(desc(indiaTelemarketerChains.id)).limit(100);
    return { items: await Promise.all(rows.map((row) => this.getChainTx(this.database.db, orgId, row.id))) };
  }

  /**
   * The domestic route of a Header sender: its PE and chain. It starts `action_required`; only an
   * Acalys operator (or, later, the provider) marks it ready, on evidence. There is never an
   * automatic international alternative.
   */
  async createRoute(orgId: string, input: { headerId: string; telemarketerChainId?: string | undefined; routeClass: "domestic" }, actor: IndiaActor) {
    return this.uniqueOr(() => this.database.db.transaction(async (tx) => {
      const header = await this.headerOrThrow(tx, orgId, input.headerId);
      if (!header.endpointId) throw new ApiError(409, "INDIA_HEADER_NOT_A_SENDER", "Give this Header a delivery account before configuring its route.");
      const chainId = input.telemarketerChainId ? await this.chainOfPeTx(tx, orgId, header.principalEntityId, input.telemarketerChainId) : null;
      const [row] = await tx.insert(indiaMessagingRoutes).values({
        id: newId("indiaMessagingRoute"), orgId, principalEntityId: header.principalEntityId, endpointId: header.endpointId,
        telemarketerChainId: chainId, routeClass: input.routeClass, status: "action_required", statusSource: "customer",
      }).returning();
      await this.auditTx(tx, orgId, actor, "messaging_india.route_created", row!.id, { routeClass: input.routeClass });
      return presentRoute(row!);
    }), "india_messaging_routes_endpoint_class_idx", "INDIA_ROUTE_EXISTS", "This sender already has a route of this class.");
  }

  /** Change a route's chain. Any change returns it to `action_required`: a verified route stays verified only as it was. */
  async updateRoute(orgId: string, id: string, input: { telemarketerChainId: string | null }, actor: IndiaActor) {
    return this.database.db.transaction(async (tx) => {
      const [route] = await tx.select().from(indiaMessagingRoutes).where(and(eq(indiaMessagingRoutes.orgId, orgId), eq(indiaMessagingRoutes.id, id))).limit(1).for("update");
      if (!route) throw NOT_FOUND.route();
      const chainId = input.telemarketerChainId ? await this.chainOfPeTx(tx, orgId, route.principalEntityId, input.telemarketerChainId) : null;
      const [updated] = await tx.update(indiaMessagingRoutes).set({
        telemarketerChainId: chainId, status: "action_required", statusSource: "customer", verifiedAt: null, updatedAt: new Date(),
      }).where(eq(indiaMessagingRoutes.id, id)).returning();
      await this.auditTx(tx, orgId, actor, "messaging_india.route_updated", id, {});
      return presentRoute(updated!);
    });
  }

  async listRoutes(orgId: string) {
    const rows = await this.database.db.select().from(indiaMessagingRoutes).where(eq(indiaMessagingRoutes.orgId, orgId))
      .orderBy(desc(indiaMessagingRoutes.id)).limit(100);
    return { items: rows.map(presentRoute) };
  }

  // ---------------------------------------------------------------------------------------------
  // Readiness
  // ---------------------------------------------------------------------------------------------

  /**
   * Every Header with its checklist: PE, Header, chain, route -- and the transport, which no
   * registration can stand in for. "Ready" is never shown while no provider can deliver.
   */
  async readiness(orgId: string) {
    const headers = await this.database.db.select().from(indiaHeaders).where(eq(indiaHeaders.orgId, orgId)).orderBy(asc(indiaHeaders.header)).limit(100);
    const items = [];
    for (const header of headers) {
      if (!header.endpointId) {
        items.push({
          headerId: header.id, header: header.header, endpointId: null, status: "action_required", reasons: ["india_header_not_a_sender"],
          policyReady: false, requirements: [], transport: { available: false, code: null }, deliveryAccount: null,
        });
        continue;
      }
      const endpoint = await endpointById(this.database.db, orgId, header.endpointId);
      const readiness = endpoint ? await this.compliance.readiness(endpoint) : null;
      // The provider account the Header sends on: the organization's existing connection, never a second one.
      const [account] = endpoint?.providerAccountId
        ? await this.database.db.select({
          id: telephonyProviderAccounts.id, provider: telephonyProviderAccounts.providerKey, name: telephonyProviderAccounts.name,
          verificationStatus: telephonyProviderAccounts.verificationStatus,
        }).from(telephonyProviderAccounts).where(and(
          eq(telephonyProviderAccounts.orgId, orgId), eq(telephonyProviderAccounts.id, endpoint.providerAccountId), isNull(telephonyProviderAccounts.deletedAt),
        )).limit(1)
        : [];
      items.push({
        headerId: header.id, header: header.header, endpointId: header.endpointId,
        status: readiness?.status ?? "blocked", reasons: readiness?.reasons ?? ["endpoint_missing"], policyReady: readiness?.policyReady ?? false,
        requirements: readiness?.requirements ?? [], transport: readiness?.transport ?? { available: false, code: null },
        deliveryAccount: account ?? null,
      });
    }
    return { items };
  }

  // ---------------------------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------------------------

  private checkedStructure(input: TemplateStructureInput) {
    const definition = definitionOf(input);
    const problems = validateTemplateStructure(definition);
    if (problems.length > 0) {
      throw new ApiError(422, "INDIA_TEMPLATE_STRUCTURE_INVALID", "This template's structure cannot be registered under the rules in force.", { problems });
    }
    return { definition, measure: measureTemplate(definition) };
  }

  /** A template is sent under its Header's category (the -P/-S/-T/-G a recipient sees). */
  private checkCategory(headerCategory: string, category: IndiaTemplateCategory) {
    if (headerCategoryFor(category) !== headerCategory) {
      throw new ApiError(422, "INDIA_TEMPLATE_CATEGORY_MISMATCH", "This template's category does not match its Header's.", { headerCategory, category });
    }
  }

  /** Explicit-consent service templates name the PE's Consent Template; no other kind may. */
  private async consentTemplateFor(tx: Reader, orgId: string, principalEntityId: string, category: IndiaTemplateCategory, consentTemplateId: string | undefined): Promise<string | null> {
    if (category !== "service_explicit") {
      if (consentTemplateId) throw new ApiError(422, "INDIA_CONSENT_TEMPLATE_NOT_APPLICABLE", "Only an explicit-consent service template names a Consent Template.");
      return null;
    }
    if (!consentTemplateId) throw new ApiError(422, "INDIA_CONSENT_TEMPLATE_REQUIRED", "An explicit-consent service template must name the Consent Template its consent is taken through.");
    const consent = await this.consentTemplateOrThrow(tx, orgId, consentTemplateId);
    if (consent.principalEntityId !== principalEntityId) throw NOT_FOUND.consentTemplate();
    return consent.id;
  }

  private async insertVariablesTx(tx: Transaction, orgId: string, templateId: string, definition: IndiaTemplateDefinition) {
    if (definition.variables.length === 0) return;
    const order = definition.ast.segments.flatMap((segment) => (segment.type === "variable" ? [segment.key] : []));
    await tx.insert(indiaContentTemplateVariables).values(definition.variables.map((variable) => ({
      orgId, templateId, position: order.indexOf(variable.key), variableKey: variable.key, tag: variable.tag, maxLength: variable.maxLength, label: variable.label ?? null,
    })));
  }

  private async newRegistrationTx(tx: Transaction, orgId: string, type: RegistrationType, label: string, actor: IndiaActor): Promise<RegistrationRow> {
    const [registration] = await tx.insert(messagingRegistrations).values({
      id: newId("messagingRegistration"), orgId, registrationType: type, jurisdiction: "IN", label: label.slice(0, 120),
      status: "draft", source: "external_portal", createdBy: actor.actorId,
    }).returning();
    return registration!;
  }

  private async registrationTx(db: Reader, orgId: string, id: string): Promise<RegistrationRow> {
    const [row] = await db.select().from(messagingRegistrations).where(and(eq(messagingRegistrations.orgId, orgId), eq(messagingRegistrations.id, id))).limit(1);
    if (!row) throw new ApiError(404, "SMS_REGISTRATION_NOT_FOUND", "No such messaging registration in this organization.");
    return row;
  }

  private async draftRegistrationTx(tx: Transaction, orgId: string, id: string): Promise<RegistrationRow> {
    const [row] = await tx.select().from(messagingRegistrations).where(and(eq(messagingRegistrations.orgId, orgId), eq(messagingRegistrations.id, id))).limit(1).for("update");
    if (!row) throw new ApiError(404, "SMS_REGISTRATION_NOT_FOUND", "No such messaging registration in this organization.");
    if (row.status !== "draft" && row.status !== "action_required") throw notEditable();
    return row;
  }

  private async principalEntityOrThrow(db: Reader, orgId: string, id: string) {
    const [row] = await db.select().from(indiaPrincipalEntities).where(and(eq(indiaPrincipalEntities.orgId, orgId), eq(indiaPrincipalEntities.id, id))).limit(1);
    if (!row) throw NOT_FOUND.principalEntity();
    return row;
  }

  private async headerOrThrow(db: Reader | Transaction, orgId: string, id: string, lock = false) {
    const query = db.select().from(indiaHeaders).where(and(eq(indiaHeaders.orgId, orgId), eq(indiaHeaders.id, id))).limit(1);
    const [row] = lock ? await query.for("update") : await query;
    if (!row) throw NOT_FOUND.header();
    return row;
  }

  private async templateOrThrow(db: Reader | Transaction, orgId: string, id: string, lock = false) {
    const query = db.select().from(indiaContentTemplates).where(and(eq(indiaContentTemplates.orgId, orgId), eq(indiaContentTemplates.id, id))).limit(1);
    const [row] = lock ? await query.for("update") : await query;
    if (!row) throw NOT_FOUND.template();
    return row;
  }

  private async consentTemplateOrThrow(db: Reader, orgId: string, id: string) {
    const [row] = await db.select().from(indiaConsentTemplates).where(and(eq(indiaConsentTemplates.orgId, orgId), eq(indiaConsentTemplates.id, id))).limit(1);
    if (!row) throw NOT_FOUND.consentTemplate();
    return row;
  }

  private async chainOrThrow(db: Reader, orgId: string, id: string) {
    const [row] = await db.select().from(indiaTelemarketerChains).where(and(eq(indiaTelemarketerChains.orgId, orgId), eq(indiaTelemarketerChains.id, id))).limit(1);
    if (!row) throw NOT_FOUND.chain();
    return row;
  }

  /** A chain of this PE; another PE's (or another organization's) is none. */
  private async chainOfPeTx(db: Reader, orgId: string, principalEntityId: string, id: string): Promise<string> {
    const chain = await this.chainOrThrow(db, orgId, id);
    if (chain.principalEntityId !== principalEntityId) throw NOT_FOUND.chain();
    return chain.id;
  }

  private async getTemplateTx(db: Reader, orgId: string, id: string) {
    const loaded = await loadIndiaTemplateTx(db, orgId, id);
    if (!loaded) throw NOT_FOUND.template();
    const registration = await this.registrationTx(db, orgId, loaded.template.registrationId);
    const t = loaded.template;
    return {
      id: t.id, headerId: t.headerId, principalEntityId: t.principalEntityId, consentTemplateId: t.consentTemplateId, dltTemplateId: t.dltTemplateId,
      category: t.category, version: t.version, supersedesTemplateId: t.supersedesTemplateId,
      segments: t.ast.segments, variables: loaded.variables.map((variable) => ({ key: variable.key, tag: variable.tag as IndiaVariableTag, maxLength: variable.maxLength, label: variable.label ?? null })),
      canonicalBody: t.canonicalBody, fixedCharacters: t.fixedCharacters, variableCount: t.variableCount, variableCapacity: t.variableCapacity,
      variableExceptionReference: t.variableExceptionReference, activityState: t.activityState,
      contentFrozen: t.contentFrozenAt !== null, contentFrozenAt: t.contentFrozenAt?.toISOString() ?? null,
      registration: presentRegistration(registration),
      createdAt: t.createdAt.toISOString(), updatedAt: t.updatedAt.toISOString(),
    };
  }

  private async getChainTx(db: Reader, orgId: string, id: string) {
    const chain = await this.chainOrThrow(db, orgId, id);
    const hops = await db.select().from(indiaTelemarketerChainHops)
      .where(and(eq(indiaTelemarketerChainHops.orgId, orgId), eq(indiaTelemarketerChainHops.chainId, id))).orderBy(asc(indiaTelemarketerChainHops.position));
    return {
      id: chain.id, principalEntityId: chain.principalEntityId, chainReference: chain.chainReference,
      hops: hops.map((hop) => ({ position: hop.position, function: hop.function, telemarketerName: hop.telemarketerName, telemarketerRegistrationId: hop.telemarketerRegistrationId })),
      registration: presentRegistration(await this.registrationTx(db, orgId, chain.registrationId)),
    };
  }

  private presentHeaderTx(_db: Reader, row: typeof indiaHeaders.$inferSelect, registration: RegistrationRow) {
    return {
      id: row.id, principalEntityId: row.principalEntityId, header: row.header, category: row.category, dltHeaderId: row.dltHeaderId,
      endpointId: row.endpointId, activityState: row.activityState,
      // Senders are outbound only: India two-way messaging is not offered.
      direction: "outbound_only",
      registration: presentRegistration(registration),
      createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
    };
  }

  private async uniqueOr<T>(run: () => Promise<T>, constraint: string, code: string, message: string): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (isPostgresConstraint(error, "23505", constraint)) throw new ApiError(409, code, message);
      if (isPostgresCode(error, "23514")) throw notEditable();
      throw error;
    }
  }

  private async auditTx(tx: Transaction, orgId: string, actor: IndiaActor, action: string, resourceId: string, metadata: Record<string, unknown>) {
    // Identities and counts only: never a template's text, a value, a number or a link.
    await tx.insert(auditEvents).values({
      id: newId("audit"), orgId, actorType: actor.authType === "session" ? "user" : "api_key", actorId: actor.actorId,
      action, resourceType: "messaging_india", resourceId, requestId: actor.requestId, metadata,
    });
  }
}

function definitionOf(input: TemplateStructureInput): IndiaTemplateDefinition {
  return {
    ast: { segments: input.segments },
    variables: input.variables.map((variable) => ({ key: variable.key, tag: variable.tag as IndiaVariableTag, maxLength: variable.maxLength, label: variable.label ?? null })),
    exceptionReference: input.variableExceptionReference ?? null,
  };
}

function defined<T extends Record<string, unknown>>(values: T): Partial<T> {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as Partial<T>;
}

function presentPrincipalEntity(row: typeof indiaPrincipalEntities.$inferSelect, registration: RegistrationRow) {
  return {
    id: row.id, legalName: row.legalName, principalEntityId: row.principalEntityId, entityType: row.entityType,
    registrarAccessProvider: row.registrarAccessProvider, registration: presentRegistration(registration),
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
  };
}

function presentConsentTemplate(row: typeof indiaConsentTemplates.$inferSelect, registration: RegistrationRow) {
  return {
    id: row.id, principalEntityId: row.principalEntityId, brandName: row.brandName, scope: row.scope, canonicalBody: row.canonicalBody,
    dltConsentTemplateId: row.dltConsentTemplateId, registration: presentRegistration(registration),
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
  };
}

function presentResource(row: typeof indiaTemplateAllowedResources.$inferSelect) {
  return {
    id: row.id, principalEntityId: row.principalEntityId, templateId: row.templateId, kind: row.kind, value: row.value,
    normalizedValue: row.normalizedValue, verification: row.verification,
    // A declaration is not whitelisting: only a verified entry is checked against when a value is sent.
    usable: row.verification === "manual_verified" || row.verification === "provider_api",
  };
}

function presentRoute(row: typeof indiaMessagingRoutes.$inferSelect) {
  return {
    id: row.id, principalEntityId: row.principalEntityId, endpointId: row.endpointId, telemarketerChainId: row.telemarketerChainId,
    routeClass: row.routeClass, status: row.status, statusSource: row.statusSource, verifiedAt: row.verifiedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
  };
}
