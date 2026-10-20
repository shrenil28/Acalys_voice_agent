import { Injectable } from "@nestjs/common";
import { and, asc, desc, eq, gt, inArray, sql } from "drizzle-orm";
import type { Database } from "../../../../common/db/database.js";
import {
  indiaConsentTemplates, indiaContentTemplates, indiaHeaders, indiaMessagingRoutes, indiaPrincipalEntities, indiaTelemarketerChainHops,
  indiaTelemarketerChains, messagingPreferenceObservations, messagingRegistrations,
} from "../../../../common/db/schema.js";
import type { JurisdictionFactsGatherer } from "../jurisdiction-facts.js";
import { snapshotOf } from "../messaging-registration.service.js";
import type { RegistrationSnapshot } from "../registration-domain.js";
import type { MessagingEndpointRef, SmsRegulatoryParameters } from "../../sms-domain.js";
import { NO_INDIA_FACTS, type IndiaRouteFacts, type IndiaSendFacts, type IndiaTemplateFacts } from "./india-send-facts.js";

type Reader = Pick<Database["db"], "select">;

/**
 * India's records for one send (SMS phase 4A), read from Acalys' own tables, always scoped to the
 * sending organization: the Header the endpoint is, its PE, the named template (with its Consent
 * Template), and the endpoint's domestic route and chain. Nothing is fetched from a DLT platform.
 */
@Injectable()
export class IndiaFactsGatherer implements JurisdictionFactsGatherer {
  readonly jurisdiction = "IN";

  async gatherTx(db: Reader, input: { orgId: string; endpoint: MessagingEndpointRef; templateId: string | null; recipient?: string }): Promise<IndiaSendFacts> {
    const facts = await indiaSendFactsTx(db, input.orgId, input.endpoint, input.templateId);
    if (!input.recipient) return facts;
    // Unexpired by the database's clock, the one the policy judges by.
    const observations = await db.select({
      category: messagingPreferenceObservations.category,
      observedAt: messagingPreferenceObservations.observedAt,
      expiresAt: messagingPreferenceObservations.expiresAt,
    }).from(messagingPreferenceObservations).where(and(
      eq(messagingPreferenceObservations.orgId, input.orgId),
      eq(messagingPreferenceObservations.recipient, input.recipient),
      eq(messagingPreferenceObservations.jurisdiction, "IN"),
      gt(messagingPreferenceObservations.expiresAt, sql`clock_timestamp()`),
    )).orderBy(desc(messagingPreferenceObservations.observedAt)).limit(20);
    return { ...facts, preferenceObservations: observations };
  }

  /**
   * The DLT identities of one send (SMS phase 4B): the Header's own PE's DLT Entity ID, the named
   * template's DLT Template ID and its category -- only when the template is this Header's and
   * this PE's, all in the sending organization. Any gap or mismatch is null, and nothing is sent.
   */
  async transportParametersTx(db: Reader, input: { orgId: string; endpoint: MessagingEndpointRef; templateId: string | null }): Promise<SmsRegulatoryParameters | null> {
    if (!input.templateId) return null;
    const [row] = await db.select({
      headerId: indiaHeaders.id,
      headerPrincipalEntityId: indiaHeaders.principalEntityId,
      header: indiaHeaders.header,
      dltEntityId: indiaPrincipalEntities.principalEntityId,
      templateHeaderId: indiaContentTemplates.headerId,
      templatePrincipalEntityId: indiaContentTemplates.principalEntityId,
      dltTemplateId: indiaContentTemplates.dltTemplateId,
      category: indiaContentTemplates.category,
    }).from(indiaHeaders)
      .innerJoin(indiaPrincipalEntities, and(eq(indiaPrincipalEntities.orgId, indiaHeaders.orgId), eq(indiaPrincipalEntities.id, indiaHeaders.principalEntityId)))
      .innerJoin(indiaContentTemplates, and(eq(indiaContentTemplates.orgId, indiaHeaders.orgId), eq(indiaContentTemplates.id, input.templateId)))
      .where(and(eq(indiaHeaders.orgId, input.orgId), eq(indiaHeaders.endpointId, input.endpoint.id)))
      .limit(1);
    if (!row || !row.dltEntityId || !row.dltTemplateId) return null;
    // The sender's address is its Header; a template of another Header or PE is never carried.
    if (row.templateHeaderId !== row.headerId || row.templatePrincipalEntityId !== row.headerPrincipalEntityId) return null;
    if (row.header.toLowerCase() !== input.endpoint.address.toLowerCase()) return null;
    return { scheme: "india_dlt", principalEntityId: row.dltEntityId, contentTemplateId: row.dltTemplateId, category: row.category };
  }
}

export async function indiaSendFactsTx(db: Reader, orgId: string, endpoint: Pick<MessagingEndpointRef, "id">, templateId: string | null): Promise<IndiaSendFacts> {
  const [header] = await db.select().from(indiaHeaders)
    .where(and(eq(indiaHeaders.orgId, orgId), eq(indiaHeaders.endpointId, endpoint.id))).limit(1);
  const [template] = templateId
    ? await db.select().from(indiaContentTemplates).where(and(eq(indiaContentTemplates.orgId, orgId), eq(indiaContentTemplates.id, templateId))).limit(1)
    : [];
  const [route] = await db.select().from(indiaMessagingRoutes).where(and(
    eq(indiaMessagingRoutes.orgId, orgId), eq(indiaMessagingRoutes.endpointId, endpoint.id), eq(indiaMessagingRoutes.routeClass, "domestic"),
  )).limit(1);
  if (!header && !template && !route) return NO_INDIA_FACTS;

  const [principalEntity] = header
    ? await db.select().from(indiaPrincipalEntities).where(and(eq(indiaPrincipalEntities.orgId, orgId), eq(indiaPrincipalEntities.id, header.principalEntityId))).limit(1)
    : [];
  const [consentTemplate] = template?.consentTemplateId
    ? await db.select().from(indiaConsentTemplates).where(and(eq(indiaConsentTemplates.orgId, orgId), eq(indiaConsentTemplates.id, template.consentTemplateId))).limit(1)
    : [];
  const [chain] = route?.telemarketerChainId
    ? await db.select().from(indiaTelemarketerChains).where(and(eq(indiaTelemarketerChains.orgId, orgId), eq(indiaTelemarketerChains.id, route.telemarketerChainId))).limit(1)
    : [];
  const hops = chain
    ? await db.select({ position: indiaTelemarketerChainHops.position, function: indiaTelemarketerChainHops.function }).from(indiaTelemarketerChainHops)
      .where(and(eq(indiaTelemarketerChainHops.orgId, orgId), eq(indiaTelemarketerChainHops.chainId, chain.id))).orderBy(asc(indiaTelemarketerChainHops.position))
    : [];

  const registrationIds = [header?.registrationId, principalEntity?.registrationId, template?.registrationId, consentTemplate?.registrationId, chain?.registrationId]
    .filter((id): id is string => typeof id === "string");
  const rows = registrationIds.length === 0 ? [] : await db.select().from(messagingRegistrations)
    .where(and(eq(messagingRegistrations.orgId, orgId), inArray(messagingRegistrations.id, registrationIds)));
  const snapshots = new Map(rows.map((row) => [row.id, snapshotOf(row)]));
  // The database ties each typed record to its registration; one missing is a broken record, and never usable.
  const registration = (id: string | undefined): RegistrationSnapshot | null => (id ? snapshots.get(id) ?? null : null);

  const headerRegistration = registration(header?.registrationId);
  const peRegistration = registration(principalEntity?.registrationId);
  const templateRegistration = registration(template?.registrationId);
  const consentRegistration = registration(consentTemplate?.registrationId);
  const chainRegistration = registration(chain?.registrationId);

  const templateFacts: IndiaTemplateFacts | null = template && templateRegistration ? {
    id: template.id,
    version: template.version,
    headerId: template.headerId,
    principalEntityId: template.principalEntityId,
    category: template.category,
    activityState: template.activityState,
    contentFrozen: template.contentFrozenAt !== null,
    registration: templateRegistration,
    consentTemplate: consentTemplate && consentRegistration ? { id: consentTemplate.id, registration: consentRegistration } : null,
  } : null;
  const routeFacts: IndiaRouteFacts | null = route ? {
    id: route.id,
    principalEntityId: route.principalEntityId,
    status: route.status,
    statusSource: route.statusSource,
    verifiedAt: route.verifiedAt,
    chain: chain && chainRegistration ? { id: chain.id, principalEntityId: chain.principalEntityId, registration: chainRegistration, hops } : null,
  } : null;
  return {
    header: header && headerRegistration ? {
      id: header.id, principalEntityId: header.principalEntityId, category: header.category, activityState: header.activityState, registration: headerRegistration,
    } : null,
    principalEntity: principalEntity && peRegistration ? { id: principalEntity.id, registration: peRegistration } : null,
    template: templateFacts,
    route: routeFacts,
  };
}
