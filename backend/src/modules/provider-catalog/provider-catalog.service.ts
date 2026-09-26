import { Injectable } from "@nestjs/common";
import { and, asc, eq } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { providerCatalogEntries } from "../../common/db/schema.js";
import { env } from "../../config/env.js";
import {
  providerEntry,
  type PhoneNumberProviderCapabilities,
  type ProviderKind,
} from "./provider-registry.js";

const UNKNOWN_PHONE_NUMBER_CAPABILITIES: PhoneNumberProviderCapabilities = {
  registration: { available: false, reasonCode: "provider_not_registered" },
  inboundVoice: false,
  outboundVoice: false,
  sms: false,
};

@Injectable()
export class ProviderCatalogService {
  constructor(private readonly database: Database) {}

  /**
   * The provider catalogue, served from the table and enriched from the registry.
   *
   * The table is still the source of the ROWS -- an operator can disable a provider by setting
   * `enabled = false` without a deploy, and that has to keep working. What the table cannot
   * answer is what a provider requires of a customer, so `acceptsCredential`, `credentialFields`
   * and `executable` come from `provider-registry.ts`, which is the one declaration those facts
   * live in.
   *
   * A row with no registry entry is served with everything defaulted off. That is the honest
   * answer for a provider this build does not know: it exists in the database, and nothing here
   * can say what it needs. Dropping it instead would hide an operator's row from the operator.
   */
  async list(kind?: ProviderKind) {
    const where = kind
      ? and(eq(providerCatalogEntries.enabled, true), eq(providerCatalogEntries.kind, kind))
      : eq(providerCatalogEntries.enabled, true);
    const rows = await this.database.db.select().from(providerCatalogEntries)
      .where(where)
      .orderBy(asc(providerCatalogEntries.kind), asc(providerCatalogEntries.sortOrder), asc(providerCatalogEntries.displayName));
    return rows.map((row) => {
      const entry = providerEntry(row.providerKey);
      const rowKind = row.kind as ProviderKind;
      return {
        id: row.id,
        kind: row.kind,
        key: row.providerKey,
        name: row.displayName,
        capabilities: row.capabilities,
        // Read from the column, not from the registry: the column is what the database
        // actually enforces on a credential insert, so reporting anything else would let the
        // dashboard offer a connect flow the database will refuse.
        acceptsCredential: row.acceptsCredential,
        /**
         * The fields a credential for this provider collects, so a client can render a connect
         * form without a per-provider special case. Secret fields are marked, never valued.
         */
        credentialFields: entry?.credential.supported
          ? entry.credential.fields.map((field) => ({
              name: field.name,
              label: field.label,
              secret: field.secret,
              required: field.required,
              maxLength: field.maxLength,
            }))
          : [],
        /**
         * Whether THIS deployment can actually run a Call using this provider as this kind.
         *
         * Previously known only to `runtime-pipeline-support.ts` and never told to anyone, so
         * a customer could configure a catalogued provider and first learn at Call admission
         * that it cannot execute.
         */
        executable: entry?.executableKinds.includes(rowKind) ?? false,
        /** Whether an Assistant may currently select it, which is narrower than catalogued. */
        selectable: entry?.assistantSelectableKinds.includes(rowKind) ?? false,
        /**
         * Authoritative telephony-operation availability. Null outside the phone catalogue;
         * an unknown phone row fails closed instead of inheriting a browser default.
         */
        phoneNumberCapabilities: rowKind === "phone"
          ? deploymentPhoneCapabilities(entry?.phoneNumberCapabilities ?? UNKNOWN_PHONE_NUMBER_CAPABILITIES)
          : null,
      };
    });
  }
}

/**
 * The registry says which adapters exist; the catalogue says what THIS deployment will do.
 * Outbound calling is advertised only while the deployment has it switched on.
 */
function deploymentPhoneCapabilities(capabilities: PhoneNumberProviderCapabilities): PhoneNumberProviderCapabilities {
  return { ...capabilities, outboundVoice: capabilities.outboundVoice && env().TELEPHONY_OUTBOUND_ENABLED };
}
