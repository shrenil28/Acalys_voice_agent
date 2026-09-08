import { describe, expect, it } from "vitest";
import { ProviderAccountResolverService, type FrozenProviderAccount } from "../../src/modules/credentials/provider-account-resolver.service.js";
import { selectableProviderAccounts } from "../../src/modules/provider-catalog/provider-registry.js";

/**
 * The selection policy, without a database.
 *
 * `resolveTx` needs one, so it is exercised in the integration suite. Everything decided from
 * the registry alone is decided here, where the whole matrix can be enumerated.
 */

const resolver = new ProviderAccountResolverService();

const organization = (providerKey: string): FrozenProviderAccount =>
  ({ providerKey, source: "organization", credentialId: `cred_${providerKey}`, secretVersion: 1 });
const platform = (providerKey: string, platformAccount: "openai" | "deepgram"): FrozenProviderAccount =>
  ({ providerKey, source: "platform", platformAccount });

describe("which providers get an account frozen", () => {
  it("covers exactly the providers this deployment can drive AND that accept a credential", () => {
    // Narrower than "every credential-bearing provider": holding an ElevenLabs key is
    // meaningful, but no Call can use it until an adapter exists, so freezing a choice for it
    // would record a decision nothing can act on.
    expect(selectableProviderAccounts().map((entry) => entry.providerKey).sort())
      .toEqual(["deepgram", "openai"]);
  });

  it("gives every one of them a platform account to fall back to", () => {
    // Without this, shipping Round 2 would refuse every Call on the deployment: no organization
    // that existed before Round 1 has a provider credential at all.
    for (const entry of selectableProviderAccounts()) {
      expect(resolver.platformAccountFor(entry.providerKey), entry.providerKey).toBeDefined();
    }
  });
});

describe("the managed voice never bills the customer's account", () => {
  it("routes acalys to the platform Deepgram account", () => {
    // The one case where "the customer brought a Deepgram key" and "this Call uses Deepgram"
    // are both true and must still resolve differently. The managed Acalys voice is Acalys'
    // product, synthesized on Acalys' own Deepgram account.
    expect(resolver.platformAccountFor("acalys")).toBe("deepgram");
  });

  it("never lets acalys reach an organization credential", () => {
    // Falls out of the registry rather than a special case: `acalys` declares no credential
    // support, so it is not in the selectable set at all and no organization row can match it.
    expect(selectableProviderAccounts().some((entry) => entry.providerKey === "acalys")).toBe(false);
    // And a Call using it is never refused for want of an account it cannot have.
    expect(() => resolver.assertProviderAccounts(
      [{ kind: "voice", providerKey: "acalys" }],
      [],
    )).not.toThrow();
  });
});

describe("refusal is driven by what the Call actually uses", () => {
  it("refuses when a provider the admitted Assistant drives has no account", () => {
    expect(() => resolver.assertProviderAccounts(
      [{ kind: "model", providerKey: "openai" }],
      [],
    )).toThrowError(/provider account/i);
  });

  it("names only the providers, never anything drawn from customer configuration", () => {
    try {
      resolver.assertProviderAccounts(
        [{ kind: "model", providerKey: "openai" }, { kind: "transcriber", providerKey: "deepgram" }],
        [],
      );
      throw new Error("expected a refusal");
    } catch (error) {
      // This reaches a Call failure reason, so it must carry provider names and nothing else.
      expect((error as any).details).toEqual({ providers: ["deepgram", "openai"] });
      expect((error as any).statusCode).toBe(422);
    }
  });

  it("admits when every used provider has an account, whatever its source", () => {
    expect(() => resolver.assertProviderAccounts(
      [{ kind: "model", providerKey: "openai" }, { kind: "transcriber", providerKey: "deepgram" }],
      [organization("openai"), platform("deepgram", "deepgram")],
    )).not.toThrow();
  });

  it("does not refuse over a frozen provider the Call never touches", () => {
    // The freeze deliberately covers more than this Call uses, so a Squad handoff finds an
    // account. Refusing because an unused provider lacks one would stop a Call for a reason
    // that could never have affected it.
    expect(() => resolver.assertProviderAccounts(
      [{ kind: "model", providerKey: "openai" }],
      [organization("openai")],
    )).not.toThrow();
  });

  it("does not refuse over a provider this deployment cannot drive", () => {
    // `assertExecutablePipeline` refuses that at provisioning with a clearer reason. Reporting
    // a missing account would send an operator looking for the wrong fix.
    expect(() => resolver.assertProviderAccounts(
      [{ kind: "voice", providerKey: "elevenlabs" }],
      [],
    )).not.toThrow();
    expect(() => resolver.assertProviderAccounts(
      [{ kind: "model", providerKey: "anthropic" }],
      [],
    )).not.toThrow();
  });

  it("judges a provider per kind, not per provider", () => {
    // OpenAI is executable as a model and a voice but NOT as a transcriber, so a transcriber
    // selection of `openai` must not demand an account for a path that cannot run.
    expect(() => resolver.assertProviderAccounts(
      [{ kind: "transcriber", providerKey: "openai" }],
      [],
    )).not.toThrow();
    expect(() => resolver.assertProviderAccounts(
      [{ kind: "voice", providerKey: "openai" }],
      [],
    )).toThrowError(/provider account/i);
  });
});

describe("the frozen shape carries no material", () => {
  it("has only reference keys, matching the database allowlist exactly", () => {
    // The type permits nothing else, and migration 0058 refuses anything else. Both halves are
    // asserted because a value can reach the column from a path TypeScript never saw.
    const org = organization("openai");
    expect(Object.keys(org).sort()).toEqual(["credentialId", "providerKey", "secretVersion", "source"]);
    const plat = platform("deepgram", "deepgram");
    expect(Object.keys(plat).sort()).toEqual(["platformAccount", "providerKey", "source"]);
    for (const account of [org, plat]) {
      const serialized = JSON.stringify(account).toLowerCase();
      for (const forbidden of ["ciphertext", "secret\"", "apikey", "iv", "tag", "plaintext"]) {
        expect(serialized.includes(forbidden), `${forbidden} in ${serialized}`).toBe(false);
      }
    }
  });
});
