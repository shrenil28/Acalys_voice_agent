import "reflect-metadata";
import { describe, expect, it } from "vitest";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";

/**
 * An `@Injectable()` constructor parameter is a container resolution request.
 *
 * Nest reads `design:paramtypes` and asks the container for every constructor parameter,
 * including optional ones. Adding `keyring?: EncryptionKeyring` to `EncryptionService` -- a
 * plain class nobody registers as a provider -- therefore made application creation abort:
 * `NestFactory.create` calls `process.abort()` on an initialization failure, which under a
 * Vitest worker surfaces only as "Worker exited unexpectedly".
 *
 * Nothing in the unit suite could see it. Unit tests construct the service directly and never
 * build a container, so 782 of them passed against a build whose API could not start at all.
 * This test asks the question those cannot: are this provider's declared dependencies
 * resolvable?
 *
 * It runs without a database on purpose, so it fails in the fastest suite rather than in the
 * one that needs PostgreSQL.
 */

/** What Nest itself would ask for when it constructs this provider. */
function declaredDependencies(provider: abstract new (...args: never[]) => unknown): unknown[] {
  return (Reflect.getMetadata("design:paramtypes", provider) as unknown[] | undefined) ?? [];
}

describe("injectable constructors only request what the container can provide", () => {
  it("EncryptionService asks the container for nothing", () => {
    // The keyring is configuration, not a provider. A caller needing a different one uses the
    // explicit factory, which keeps a second encryption instance off the container entirely --
    // two registered encryption providers is how a service quietly encrypts under the wrong key.
    expect(declaredDependencies(EncryptionService)).toEqual([]);
    expect(typeof EncryptionService.withKeyring).toBe("function");
  });

  it("no injectable declares a dependency on a crypto value object", () => {
    // Generalised so the next value type -- a keyring, a key, a policy object -- cannot be
    // added to a constructor and reach production as an unresolvable token.
    const forbidden = new Set(["EncryptionKeyring", "Buffer", "Object", "Array"]);
    for (const provider of [EncryptionService]) {
      for (const dependency of declaredDependencies(provider)) {
        const name = (dependency as { name?: string } | null)?.name;
        expect(forbidden.has(name ?? ""), `${provider.name} requests ${name}`).toBe(false);
      }
    }
  });
});
