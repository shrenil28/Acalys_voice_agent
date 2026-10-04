import { Injectable } from "@nestjs/common";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Database } from "../../../../common/db/database.js";
import {
  indiaConsentTemplates, indiaContentTemplates, indiaHeaders, indiaMessagingRoutes, indiaPrincipalEntities, indiaTelemarketerChainHops,
  indiaTelemarketerChains, messagingRegistrations,
} from "../../../../common/db/schema.js";
import type { JurisdictionFactsGatherer } from "../jurisdiction-facts.js";
import { snapshotOf } from "../messaging-registration.service.js";
import type { RegistrationSnapshot } from "../registration-domain.js";
import type { MessagingEndpointRef } from "../../sms-domain.js";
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

  async gatherTx(db: Reader, input: { orgId: string; endpoint: MessagingEndpointRef; templateId: string | null }): Promise<IndiaSendFacts> {
    return indiaSendFactsTx(db, input.orgId, input.endpoint, input.templateId);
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
