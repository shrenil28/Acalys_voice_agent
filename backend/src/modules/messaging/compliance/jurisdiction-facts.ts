import type { Database } from "../../../common/db/database.js";
import type { MessagingEndpointRef, SmsRegulatoryParameters } from "../sms-domain.js";

type Reader = Pick<Database["db"], "select">;

/**
 * What a jurisdiction's own records say about one send (SMS phase 4A), gathered from local durable
 * state before the engine decides -- the way consent and registrations are. The core asks every
 * gatherer whose jurisdiction the send involves and passes what each returns, untouched, to that
 * jurisdiction's policy; it never reads or interprets the facts itself. A gatherer never calls a
 * provider or fetches anything.
 */
export interface JurisdictionFactsGatherer {
  /** ISO 3166-1 alpha-2 of the jurisdiction whose facts this gathers. */
  readonly jurisdiction: string;
  gatherTx(db: Reader, input: {
    readonly orgId: string;
    readonly endpoint: MessagingEndpointRef;
    /** The registered template the send names, when it names one. */
    readonly templateId: string | null;
    /** The recipient, for a send (absent when judging a sender alone). */
    readonly recipient?: string;
  }): Promise<unknown>;
  /**
   * The regulated identities a send from this sender must carry to its provider (SMS phase 4B),
   * read from the same records at dispatch, after the policy allowed the send: never from the
   * request. Null when the records do not hold a complete, coherent set -- and then nothing is sent.
   */
  transportParametersTx?(db: Reader, input: {
    readonly orgId: string;
    readonly endpoint: MessagingEndpointRef;
    readonly templateId: string | null;
  }): Promise<SmsRegulatoryParameters | null>;
}

export const JURISDICTION_FACTS_GATHERERS = Symbol("JURISDICTION_FACTS_GATHERERS");
