import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

/**
 * Browser storage is a secret exclusion zone.
 *
 * This exists because the rule was broken twice in this codebase, in different places and for
 * different reasons:
 *
 *   - the API Keys page minted tokens with crypto.randomUUID() into localStorage;
 *   - Server Configuration credentials were persisted through the settings store with
 *     clientSecret as a plain string.
 *
 * Both looked reasonable in review, and neither was caught by a behaviour test: a component
 * test asserts what a user sees, and storage is invisible to it. A structural rule is what
 * keeps this from recurring a third time.
 *
 * The check is about the SHAPE of persisted data rather than a list of known files, because a
 * new feature inventing its own store is exactly the case that must not slip through.
 */

const root = process.cwd();
const SOURCE_ROOT = path.join(root, "src");
const read = (file) => fs.readFileSync(file, "utf8");

/**
 * Strip comments before matching.
 *
 * These modules necessarily DISCUSS secrets -- explaining why they hold none, or naming the
 * key they purge. Matching prose would flag the documentation of the rule as a violation of
 * it, and the only way to pass would be to delete the explanation. The rule is about code.
 */
const code = (file) =>
  read(file)
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");

/** Field names that indicate secret material, whoever is storing it. */
const SECRET_FIELD =
  /\b(clientSecret|signingSecret|apiKey|apiSecret|accessToken|refreshToken|privateKey|bearerToken|secretKey|plaintextSecret)\b/;

/**
 * `token`, `secret` and `password` appear in innocent contexts (reloadToken, secretRotatedAt),
 * so they are only flagged as an object KEY being assigned a value -- which is what
 * persisting one actually looks like.
 */
const SECRET_KEY_ASSIGNMENT = /(^|[{,\s])(token|secret|password)\s*:/m;

function sourceFiles(dir, found = []) {
  for (const entry of fs.readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (fs.statSync(full).isDirectory()) sourceFiles(full, found);
    else if (/\.tsx?$/.test(full)) found.push(full);
  }
  return found;
}

test("no module mentions browser storage and a secret field name together", () => {
  // The previous leak began as a type: CustomCredential carried clientSecret, and the storage
  // call was written to match it. Deleting the type made the leak unrepresentable; this keeps
  // it that way.
  const offenders = sourceFiles(SOURCE_ROOT)
    .filter((file) => {
      const source = code(file);
      return /\b(localStorage|sessionStorage)\b/.test(source) && SECRET_FIELD.test(source);
    })
    .map((file) => path.relative(SOURCE_ROOT, file));
  assert.deepEqual(offenders, [], `secret field names alongside browser storage: ${offenders.join(", ")}`);
});

test("nothing shaped like a secret is written to browser storage", () => {
  const offenders = sourceFiles(SOURCE_ROOT)
    .filter((file) => /\b(localStorage|sessionStorage)\s*\.\s*setItem/.test(code(file)))
    // The sanitizer exists precisely to REMOVE persisted secrets, so it necessarily names the
    // field patterns it strips; it writes back a value with those deleted.
    .filter((file) => !file.endsWith("secret-safe-storage.ts"))
    .filter((file) => {
      const source = code(file);
      return SECRET_FIELD.test(source) || SECRET_KEY_ASSIGNMENT.test(source);
    })
    .map((file) => path.relative(SOURCE_ROOT, file));
  assert.deepEqual(offenders, [], `secret-shaped writes to browser storage: ${offenders.join(", ")}`);
});

test("the settings store holds no credentials", () => {
  // That store persists to localStorage, so credentials anywhere in its state is the exact
  // prior defect.
  const source = code(path.join(SOURCE_ROOT, "features/settings/use-settings.ts"));
  // `credentialId` is a reference and is fine to persist -- it identifies a credential
  // without being one. What must not exist is the collection or the secret-bearing type.
  assert.doesNotMatch(source, /\bcredentials\s*:/);
  assert.doesNotMatch(source, /CustomCredential/);
});

test("credential secrets left by the previous implementation are purged at app bootstrap", () => {
  // Not writing new secrets is only half the fix: anyone who used the old dialog already has
  // one sitting in their browser.
  const purge = code(path.join(SOURCE_ROOT, "lib/secret-safe-storage.ts"));
  assert.match(purge, /removeItem|setItem/);

  // At module scope in the provider every page mounts, so it runs before React renders and
  // before any store hydrates. An effect in a page-specific hook runs too late -- the
  // plaintext is already in memory -- and never runs at all for a user who does not open
  // that page. A browser test caught exactly that.
  const provider = code(path.join(SOURCE_ROOT, "features/auth/AuthProvider.tsx"));
  assert.match(provider, /purgeSecretResidueFromBrowserStorage\(\);/);
  assert.doesNotMatch(provider, /useEffect\(\s*\(\)\s*=>\s*\{?\s*purgeSecretResidueFromBrowserStorage/);
});

test("recovered storage secrets are destroyed rather than uploaded", () => {
  // Migrating them would turn an insecure browser cache into authoritative server state
  // without the user asking, treating values of unknown provenance as trustworthy.
  const purge = code(path.join(SOURCE_ROOT, "lib/secret-safe-storage.ts"));
  assert.doesNotMatch(purge, /\bfetch\b/);
  assert.doesNotMatch(purge, /@\/lib\/api/);
});

test("there is exactly one browser-storage sanitization boundary", () => {
  // The composition bug this pins: a superseded purge helper survived alongside the new
  // sanitizer and stayed wired into a Settings-only hook. The new one rewrote an entry to
  // "preferences, no credentials"; the old one read that as "nothing to strip, delete it"
  // and destroyed the preferences. Two plausible cleanups, wrong together.
  //
  // Security cleanup belongs at the bootstrap/storage boundary and nowhere else.
  const files = sourceFiles(SOURCE_ROOT);

  const owners = files
    .filter((file) => /purgeSecretResidueFromBrowserStorage\s*\(/.test(code(file)))
    .map((file) => path.relative(SOURCE_ROOT, file))
    .sort();
  assert.deepEqual(owners, ["features/auth/AuthProvider.tsx", "lib/secret-safe-storage.ts"]);

  const legacy = files
    .filter((file) => /legacy-credential-storage|purgeLegacyCredentialStorage/.test(code(file)))
    .map((file) => path.relative(SOURCE_ROOT, file));
  assert.deepEqual(legacy, [], `superseded purge implementation present: ${legacy.join(", ")}`);

  // Removing a storage entry is legitimate only as part of routing through the shared
  // sanitizer -- a store drops an entry the policy emptied. Removing without it is a second
  // cleanup implementation, which is exactly how the composition bug arose.
  //
  // Stated as a rule rather than a list of allowed filenames: an allowlist has to be edited
  // every time a store is onboarded, and editing it to make a failure go away is how the
  // rule would quietly stop meaning anything.
  const strayCleanups = files
    .filter((file) => !file.endsWith("secret-safe-storage.ts"))
    .filter((file) => /(localStorage|sessionStorage)\s*\.\s*removeItem/.test(code(file)))
    .filter((file) => !/stripSecretBearing|sanitizeStoredEntry/.test(code(file)))
    .map((file) => path.relative(SOURCE_ROOT, file));
  assert.deepEqual(strayCleanups, [], `storage cleanup outside the boundary: ${strayCleanups.join(", ")}`);
});

test("every store holding user-supplied headers goes through the boundary", () => {
  // A header name the user chooses decides whether its value is a secret, so any store that
  // persists header records can leak one. The settings store was fixed first; the notifier
  // store had the identical defect and its own read/write path, which the settings boundary
  // does not reach. This asserts the coverage rather than trusting that someone checked.
  const boundary = code(path.join(SOURCE_ROOT, "lib/secret-safe-storage.ts"));
  const headerStores = sourceFiles(SOURCE_ROOT)
    .filter((file) => /(localStorage|sessionStorage)\s*\.\s*setItem/.test(code(file)))
    .filter((file) => /NotifierHeader|HttpHeader|headers\s*[?:]/.test(code(file)))
    .map((file) => path.relative(SOURCE_ROOT, file));

  for (const store of headerStores) {
    const source = code(path.join(SOURCE_ROOT, store));
    assert.match(
      source,
      /stripSecretBearing|sanitizeStoredEntry/,
      `${store} persists header records without going through the sanitization boundary`,
    );
  }
  // And each such key is purged at bootstrap for residue already in a browser.
  assert.match(boundary, /acalys\.settings\.v1/);
  assert.match(boundary, /acalys\.notifiers\.v1/);
});

test("every store persisting a secret-named field crosses the boundary", () => {
  // The header rule was found by review; the Assistant store's `serverUrlSecret` was missed by
  // an audit that grepped for a fixed list of field names. This applies the POLICY instead:
  // any storage-writing module that names a field the sanitizer would strip must route
  // through the sanitizer, and its key must participate in bootstrap sanitation.
  const boundary = code(path.join(SOURCE_ROOT, "lib/secret-safe-storage.ts"));
  const SECRET_NAMED_FIELD =
    /\b\w*(?:[Ss]ecret|[Pp]assword|[Pp]assphrase|[Aa]piKey|[Pp]rivateKey|[Aa]ccessToken|[Rr]efreshToken|[Aa]uthToken|[Bb]earerToken)\b\s*[?:]/;

  const offenders = sourceFiles(SOURCE_ROOT)
    .filter((file) => /(localStorage|sessionStorage)\s*\.\s*setItem/.test(code(file)))
    .filter((file) => !file.endsWith("secret-safe-storage.ts"))
    .filter((file) => SECRET_NAMED_FIELD.test(code(file)))
    .filter((file) => !/stripSecretBearing|sanitizeStoredEntry/.test(code(file)))
    .map((file) => path.relative(SOURCE_ROOT, file));

  assert.deepEqual(
    offenders,
    [],
    `stores persisting secret-named fields without the sanitizer: ${offenders.join(", ")}`,
  );

  // Each sanitized store's key must also be purged at bootstrap, or residue already in a
  // browser is never cleaned even though new writes are guarded.
  for (const key of ["acalys.settings.v1", "acalys.notifiers.v1", "acalys.assistants.v1"]) {
    assert.ok(boundary.includes(key), `${key} is not purged at bootstrap`);
  }
});

test("credentials that exist for one request never touch browser storage", () => {
  // The MFA secret, the recovery codes and the login challenge are each handed over once and cannot be
  // read back from any route. Persisting one would make it readable by every script on this origin --
  // and a shared secret in localStorage is not a second factor, it is a second copy of the password.
  const IN_FLIGHT_CREDENTIAL = /\b(challengeToken|backupCodes|otpauthUri|beginMfaEnrollment)\b/;
  const offenders = sourceFiles(SOURCE_ROOT)
    .filter((file) => IN_FLIGHT_CREDENTIAL.test(code(file)))
    .filter((file) => /\b(localStorage|sessionStorage)\b/.test(code(file)))
    .map((file) => path.relative(SOURCE_ROOT, file));
  assert.deepEqual(offenders, [], `single-use credentials alongside browser storage: ${offenders.join(", ")}`);
});
