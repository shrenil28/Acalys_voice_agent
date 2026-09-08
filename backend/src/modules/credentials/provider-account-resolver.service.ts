import { Injectable } from "@nestjs/common";
import { and, eq, isNull } from "drizzle-orm";
import { organizationCredentials } from "../../common/db/schema.js";
import { ApiError } from "../../common/errors/api-error.js";
import {
  providerEntry,
  selectableProviderAccounts,
  type ProviderKind,
} from "../provider-catalog/provider-registry.js";

/**
 * Which provider account a Call bills, decided once at admission.
 *
 * Until Round 1 there was only one possible answer, so nothing had to ask: the worker read one
 * platform key for every tenant. This is the thing that asks.
 *
 * The output is a REFERENCE, never material -- a credential id and the secret version current
 * at admission. Freezing material would put a provider key into durable Call history, where it
 * would outlive rotation, deletion and the customer's own revocation.
 */

/** One frozen answer. Mirrors exactly the closed key allowlist migration 0058 enforces. */
export type FrozenProviderAccount =
  | {
      readonly providerKey: string;
      readonly source: "organization";
      readonly credentialId: string;
      readonly secretVersion: number;
    }
  | {
      readonly providerKey: string;
      readonly source: "platform";
      readonly platformAccount: "openai" | "deepgram";
    };

export type ProviderAccountResolution = {
  readonly accounts: readonly FrozenProviderAccount[];
  /**
   * Providers resolved to an organization credential that no provider has confirmed.
   *
   * Surfaced rather than swallowed: the Call is admitted, because refusing would undo Round 1's
   * decision to store an unverified key rather than block onboarding during a provider outage,
   * but the operator gets a durable record that this Call ran on an unchecked credential.
   */
  readonly unverifiedProviders: readonly string[];
};

@Injectable()
export class ProviderAccountResolverService {
  /**
   * Resolve the organization's provider accounts, for freezing onto a Call.
   *
   * ## Why this resolves EVERY executable credential-bearing provider, not the three the
   * admitted snapshot names
   *
   * Squads. A Call admits an entry Assistant, but a handoff can move it to a member with a
   * different model or voice provider, and member snapshots are frozen by a different service
   * into a different table. Freezing only the entry Assistant's providers would leave a handoff
   * target with no frozen account to resolve against, and the runtime would have to either fail
   * mid-conversation or fall back to live configuration -- which is precisely what freezing
   * exists to prevent.
   *
   * The set is small and deterministic (the providers this deployment can drive AND that accept
   * a customer credential), so resolving all of it costs one indexed query and removes an entire
   * class of handoff-time gap.
   */
  async resolveTx(tx: any, orgId: string): Promise<ProviderAccountResolution> {
    const candidates = selectableProviderAccounts();
    if (candidates.length === 0) return { accounts: [], unverifiedProviders: [] };

    // One query for the organization's defaults across every candidate provider. Filtering on
    // `is_default` uses the partial unique index Round 1 added, which is also what guarantees
    // at most one row per provider comes back -- the ambiguity was designed out of the schema
    // rather than resolved here with an ORDER BY and a hope.
    const defaults = await tx.select({
      id: organizationCredentials.id,
      providerKey: organizationCredentials.providerKey,
      secretVersion: organizationCredentials.secretVersion,
      verificationStatus: organizationCredentials.verificationStatus,
    }).from(organizationCredentials).where(and(
      eq(organizationCredentials.orgId, orgId),
      eq(organizationCredentials.family, "provider"),
      eq(organizationCredentials.isDefault, true),
      isNull(organizationCredentials.deletedAt),
    ));

    const byProvider = new Map<string, {
      id: string; providerKey: string; secretVersion: number; verificationStatus: string;
    }>();
    for (const row of defaults as Array<{
      id: string; providerKey: string; secretVersion: number; verificationStatus: string;
    }>) {
      byProvider.set(row.providerKey, row);
    }

    const accounts: FrozenProviderAccount[] = [];
    const unverifiedProviders: string[] = [];

    for (const entry of candidates) {
      const chosen = byProvider.get(entry.providerKey);
      if (chosen) {
        if (chosen.verificationStatus === "failed") {
          // The provider positively rejected this key. Admitting on it puts the failure in
          // front of a customer mid-sentence, so this is refused here rather than discovered
          // at the first synthesis request.
          throw new ApiError(
            422,
            "PROVIDER_CREDENTIAL_REJECTED",
            "The default credential for a provider this Call needs was rejected by that provider.",
            { providerKey: entry.providerKey },
          );
        }
        if (chosen.verificationStatus !== "verified") unverifiedProviders.push(entry.providerKey);
        accounts.push({
          providerKey: entry.providerKey,
          source: "organization",
          credentialId: chosen.id,
          secretVersion: chosen.secretVersion,
        });
        continue;
      }

      // No organization credential. Fall back to the platform account, which is not a courtesy
      // but the compatibility path: every organization that existed before Round 1 has no
      // provider credential at all, so a policy without this would refuse every Call on the
      // deployment the moment it shipped.
      const platform = this.platformAccountFor(entry.providerKey);
      if (platform) {
        accounts.push({ providerKey: entry.providerKey, source: "platform", platformAccount: platform });
      }
      // Deliberately no entry when neither exists. Whether that stops THIS Call depends on
      // whether the admitted Assistant actually uses the provider, which `assertProviderAccounts`
      // decides against the snapshot -- refusing here would refuse Calls over a provider they
      // never touch.
    }

    return { accounts, unverifiedProviders };
  }

  /**
   * The platform account backing a provider.
   *
   * A REGISTRY fact, not an environment read. An earlier version of this checked
   * `OPENAI_API_KEY`/`DEEPGRAM_API_KEY` to decide whether the platform account was "available",
   * which broke Call creation on every deployment that does not put the media worker's secrets
   * in the API process -- including the test suite, which caught it immediately.
   *
   * `runtimeWorkerEnv()` says why that was wrong, in its own words: deployment-only runtime
   * secrets are validated "when the media worker starts, not when a control-plane-only API
   * process boots... this keeps the two deployables independent". Whether the key is actually
   * present is the worker's fail-closed concern, and it already refuses to accept a single job
   * without it. The control plane deciding which ACCOUNT a Call bills does not need the
   * account's secret, and requiring it would couple the two deployables back together.
   */
  platformAccountFor(providerKey: string): "openai" | "deepgram" | undefined {
    return providerEntry(providerKey)?.platformAccount;
  }

  /**
   * Refuse admission when a provider the Call ACTUALLY uses has no account behind it.
   *
   * Driven by the admitted snapshot rather than by the frozen set: the freeze deliberately
   * covers providers this Call may never touch, and refusing over one of those would stop a
   * Call for a reason that could never have affected it.
   *
   * Only executable providers are judged. A provider this deployment cannot drive is refused by
   * `assertExecutablePipeline` at provisioning with a clearer reason than "no credential", and
   * reporting a missing account for it would send an operator looking for the wrong fix.
   */
  assertProviderAccounts(
    used: ReadonlyArray<{ kind: ProviderKind; providerKey: string }>,
    accounts: readonly FrozenProviderAccount[],
  ): void {
    const resolved = new Set(accounts.map((account) => account.providerKey));
    const missing: string[] = [];

    for (const { kind, providerKey } of used) {
      const entry = providerEntry(providerKey);
      if (!entry || !entry.executableKinds.includes(kind)) continue;
      // A provider that accepts no customer credential has no selection to make: the managed
      // Acalys voice runs on Acalys' own account by definition, never the customer's Deepgram
      // credential even when they have one.
      if (!entry.credential.supported) continue;
      if (!resolved.has(providerKey)) missing.push(providerKey);
    }

    if (missing.length === 0) return;
    throw new ApiError(
      422,
      "PROVIDER_ACCOUNT_UNAVAILABLE",
      "This Call needs a provider account that neither the organization nor this deployment supplies.",
      // Provider names only. This reaches a Call failure reason, so it carries nothing drawn
      // from customer configuration.
      { providers: [...new Set(missing)].sort() },
    );
  }
}
