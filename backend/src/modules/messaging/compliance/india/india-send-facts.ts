import type { IndiaHeaderCategory, IndiaTemplateCategory } from "../../../../common/db/schema.js";
import type { RegistrationSnapshot } from "../registration-domain.js";

/**
 * What India's own records say about one send (SMS phase 4A), as the India facts gatherer reads
 * them and the India policy judges them. Each typed record comes with its generic registration
 * (lifecycle and provenance); identities only -- never a template's text or a value sent in it.
 */
export type IndiaHeaderFacts = {
  readonly id: string;
  readonly principalEntityId: string;
  readonly category: IndiaHeaderCategory;
  readonly activityState: "active" | "temporarily_deactivated" | "suspended" | "blacklisted";
  readonly registration: RegistrationSnapshot;
};

export type IndiaTemplateFacts = {
  readonly id: string;
  readonly version: number;
  readonly headerId: string;
  readonly principalEntityId: string;
  readonly category: IndiaTemplateCategory;
  readonly activityState: "active" | "temporarily_deactivated" | "reactivation_pending" | "suspended" | "blacklisted";
  readonly contentFrozen: boolean;
  readonly registration: RegistrationSnapshot;
  readonly consentTemplate: { readonly id: string; readonly registration: RegistrationSnapshot } | null;
};

export type IndiaRouteFacts = {
  readonly id: string;
  readonly principalEntityId: string;
  readonly status: "draft" | "action_required" | "pending" | "ready" | "blocked";
  readonly statusSource: "customer" | "manual_verified" | "provider_api";
  readonly verifiedAt: Date | null;
  readonly chain: {
    readonly id: string;
    readonly principalEntityId: string;
    readonly registration: RegistrationSnapshot;
    readonly hops: readonly { readonly position: number; readonly function: "aggregator" | "delivery" }[];
  } | null;
};

export type IndiaSendFacts = {
  /** The Header this endpoint is; null when the endpoint is no registered Header. */
  readonly header: IndiaHeaderFacts | null;
  /** The Header's Principal Entity. */
  readonly principalEntity: { readonly id: string; readonly registration: RegistrationSnapshot } | null;
  /** The template the send names, when it names one of this organization's. */
  readonly template: IndiaTemplateFacts | null;
  /** The endpoint's domestic route. An international route is never consulted for a domestic send. */
  readonly route: IndiaRouteFacts | null;
  /**
   * Network preference refusals a provider reported for this recipient (SMS phase 4B), unexpired
   * at gathering: the refused text's category and when. Facts the provider gave, never consent.
   */
  readonly preferenceObservations?: readonly IndiaPreferenceObservation[];
};

export type IndiaPreferenceObservation = {
  readonly category: string | null;
  readonly observedAt: Date;
  readonly expiresAt: Date;
};

export const NO_INDIA_FACTS: IndiaSendFacts = { header: null, principalEntity: null, template: null, route: null };

/** The facts as passed through the generic context: anything not shaped by the gatherer counts as none. */
export function indiaFactsOf(value: unknown): IndiaSendFacts {
  if (!value || typeof value !== "object") return NO_INDIA_FACTS;
  const facts = value as Partial<IndiaSendFacts>;
  return {
    header: facts.header ?? null,
    principalEntity: facts.principalEntity ?? null,
    template: facts.template ?? null,
    route: facts.route ?? null,
    preferenceObservations: facts.preferenceObservations ?? [],
  };
}
