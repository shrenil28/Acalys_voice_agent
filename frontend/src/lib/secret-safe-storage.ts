"use client";

/**
 * The rule this file exists to enforce:
 *
 *   No secret-bearing production configuration may use browser storage as authoritative or
 *   persistent state.
 *
 * An earlier implementation persisted Server Configuration credentials -- `clientSecret` in
 * plaintext -- through the settings store into `localStorage`. Anyone who used that dialog
 * still has those values in their browser: readable by any script on the origin, present in a
 * profile backup, and surviving indefinitely because nothing removed them.
 *
 * Two things are therefore needed, and only one of them was present before:
 *
 *   1. residue already in a browser must be removed, at the READ boundary, before any
 *      consumer can deserialize it into application memory;
 *   2. nothing secret-bearing may be written again, enforced at the WRITE boundary by policy
 *      rather than by knowing today's object shape.
 *
 * ## Why the read boundary and not an effect
 *
 * Cleaning up in a `useEffect` runs after React has mounted and after the store has already
 * hydrated, so the plaintext has been reconstructed into memory -- and into anything that
 * read it during startup -- before the cleanup fires. Sanitizing synchronously inside the
 * read path means an unsanitized value is never returned to a caller at all.
 *
 * ## Residue is destroyed, never migrated
 *
 * Uploading these to the server would turn an insecure browser cache into authoritative
 * state without the user asking, and would treat values of unknown provenance -- possibly
 * hand-edited, possibly stale, possibly from a shared machine -- as trustworthy secret
 * material. Whatever the user still wants, they re-enter through the flow that encrypts it.
 */

/**
 * Key names that denote secret MATERIAL, compared after normalising to lowercase letters and
 * digits so `client_secret`, `clientSecret` and `CLIENT-SECRET` are one rule.
 *
 * Matching is by suffix as well as exact name, so `webhookSigningSecret` and `xApiKey` are
 * covered without listing every possible prefix.
 */
const SECRET_NAME_SUFFIXES = [
  "secret",
  "password",
  "passphrase",
  "apikey",
  "privatekey",
  "accesstoken",
  "refreshtoken",
  "authtoken",
  "bearertoken",
  "sessiontoken",
  "signingkey",
  "authorization",
] as const;

/** Exact names that are secret material on their own. */
const SECRET_NAMES = new Set([
  "secret",
  "token",
  "password",
  "passphrase",
  "apikey",
  "privatekey",
  "authorization",
  "credentials",
]);

/**
 * Names that contain a secret-looking word but hold no secret.
 *
 * Without these, sanitising would quietly delete legitimate configuration: `tokenUrl` is an
 * OAuth endpoint, and `credentialId` is a reference to a credential held server-side, which
 * is exactly the safe way to point at one.
 */
const SAFE_NAMES = new Set([
  "tokenurl",
  "credentialid",
  "credentialids",
  "tokenendpoint",
  "hastoken",
  "hasclientsecret",
  "secretrotatedat",
]);

/**
 * Header names whose VALUE is credential material.
 *
 * Headers are stored as `{ key, value }` records, so a policy that inspects property names
 * only sees `key` and `value` and lets `{ key: "Authorization", value: "Bearer ..." }`
 * straight through. The sensitive part is the name a user typed INTO a value, which is why
 * this is matched separately from the property-name policy.
 */
const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "proxyauthorization",
  "cookie",
  "setcookie",
  "xapikey",
  "apikey",
  "xauthtoken",
  "xaccesstoken",
  "xamzsecuritytoken",
  "xcsrftoken",
  "xsrftoken",
]);

/**
 * Everything a header record may contain.
 *
 * A record carrying anything else is some other domain object that happens to have a name and
 * a value, and blanking its value would destroy real configuration.
 */
const HEADER_RECORD_FIELDS = new Set(["id", "key", "name", "header", "value", "enabled"]);

/** Suffixes that make a header name credential-bearing whatever its prefix. */
const SENSITIVE_HEADER_SUFFIXES = ["token", "secret", "apikey", "password", "credential", "auth"] as const;

/**
 * Keys that are never legitimate stored configuration and are dangerous to copy.
 *
 * This boundary parses JSON that came from browser storage, which anything running on the
 * origin can write. Assigning a parsed `__proto__` key onto a fresh object does not create an
 * own property -- it REPLACES that object's prototype with attacker-supplied data. Dropping
 * these outright is the only reading that is safe, and none of them can be real settings.
 */
const POLLUTING_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Whether a header NAME means its value is credential material. */
export function isSensitiveHeaderName(headerName: string): boolean {
  const normalized = normalizeKey(headerName);
  if (normalized === "") return false;
  if (SENSITIVE_HEADER_NAMES.has(normalized)) return true;
  return SENSITIVE_HEADER_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

/** Whether a property name denotes secret material, by policy rather than by known shape. */
export function isSecretBearingKey(key: string): boolean {
  const normalized = normalizeKey(key);
  if (SAFE_NAMES.has(normalized)) return false;
  if (SECRET_NAMES.has(normalized)) return true;
  return SECRET_NAME_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

export type SanitizeResult = {
  /** The value with secret-bearing properties removed, at any depth. */
  value: unknown;
  /** Dotted paths of secret material removed. Never the values themselves. */
  removed: string[];
  /**
   * Dotted paths of unsafe keys dropped that are NOT secrets -- prototype-polluting names.
   *
   * Kept separate from `removed` so diagnostics stay honest about what was a secret, but
   * still counted when deciding whether stored data has to be rewritten. Reporting nothing
   * for them made `sanitizeStoredEntry` answer "keep", so the read path went on parsing the
   * ORIGINAL string and the polluting key survived everything this guard exists to stop.
   */
  droppedUnsafeKeys: string[];
};

/**
 * Remove secret-bearing properties anywhere in a structure.
 *
 * Recursive, because a guard that only inspects the top level regresses the moment someone
 * stores `{ auth: { credentials: { token } } }` -- the nesting changes nothing about the fact
 * that a secret would be sitting in browser storage.
 */
export function stripSecretBearing(input: unknown, path = ""): SanitizeResult {
  if (Array.isArray(input)) {
    const removed: string[] = [];
    const droppedUnsafeKeys: string[] = [];
    const value = input.map((entry, index) => {
      const result = stripSecretBearing(entry, `${path}[${index}]`);
      removed.push(...result.removed);
      droppedUnsafeKeys.push(...result.droppedUnsafeKeys);
      return result.value;
    });
    return { value, removed, droppedUnsafeKeys };
  }

  if (input === null || typeof input !== "object") {
    return { value: input, removed: [], droppedUnsafeKeys: [] };
  }

  const record = input as Record<string, unknown>;

  // A header record carries its sensitivity in the NAME the user typed, not in the property
  // names, so `{ key: "Authorization", value: "Bearer ..." }` defeats a key-name policy
  // entirely. The header itself is legitimate configuration and only what it carries is
  // secret, so `value` is blanked rather than the record dropped.
  //
  // This is a special case for ONE field, not a short circuit for the record: returning early
  // here would spread the rest through unsanitized, so a sibling field holding secret
  // material would survive precisely because it sat next to a recognised header.
  // `key` and `header` name a header and nothing else, so a record using either is one
  // whatever else it carries -- a polluted record still holds a real bearer token, and
  // refusing to blank it because it has extra fields would be a hole.
  //
  // `name` is ambiguous: plenty of domain objects have a name and a value. Matching on it
  // alone would blank the DESTINATION of a notifier a user happened to call "auth", silently
  // breaking delivery in the name of security. So `name` counts only when the record carries
  // nothing but header fields.
  // EVERY applicable name field is checked, not the first one found. Taking the first meant
  // `{ key: "Content-Type", header: "Authorization", value: "Bearer ..." }` was judged on
  // `key`, found nothing sensitive, and persisted the token -- the guard failing open because
  // a benign field happened to come first.
  const unambiguousNames = ["key", "header"]
    .map((field) => record[field])
    .filter((candidate): candidate is string => typeof candidate === "string");
  // Polluting keys are excluded before judging the shape, because they are dropped anyway and
  // their presence must not change how the rest of the record is classified. Counting them
  // meant adding `__proto__` to a record made `shapedLikeHeader` false, the `name` spelling
  // stopped counting, and `{ name: "Authorization", value: "Bearer ..." }` was preserved --
  // one guard disabling the other, and a way to defeat the header rule on purpose.
  const shapedLikeHeader = Object.keys(record)
    .filter((field) => !POLLUTING_KEYS.has(field))
    .every((field) => HEADER_RECORD_FIELDS.has(field));
  const named = typeof record["name"] === "string" ? (record["name"] as string) : undefined;
  const applicableNames =
    shapedLikeHeader && named !== undefined ? [...unambiguousNames, named] : unambiguousNames;
  const isSensitiveHeaderRecord =
    "value" in record && applicableNames.some((candidate) => isSensitiveHeaderName(candidate));

  const removed: string[] = [];
  const droppedUnsafeKeys: string[] = [];
  const value: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    const here = path ? `${path}.${key}` : key;
    if (POLLUTING_KEYS.has(key)) {
      // Not a secret, so not reported as one -- but still recorded, because stored data
      // containing it has to be rewritten rather than left as it is.
      droppedUnsafeKeys.push(here);
      continue;
    }
    if (isSensitiveHeaderRecord && key === "value") {
      // Reported as removed only when there was something to remove. A blanked header is
      // still recognised as sensitive on the next pass, so reporting it unconditionally
      // would make sanitizing non-idempotent: `sanitizeStoredEntry` decides keep-vs-rewrite
      // from this list, and an already-clean entry would be rewritten on every page load.
      if (entry !== "") removed.push(here);
      value[key] = "";
      continue;
    }
    if (isSecretBearingKey(key)) {
      removed.push(here);
      continue;
    }
    const result = stripSecretBearing(entry, here);
    removed.push(...result.removed);
    droppedUnsafeKeys.push(...result.droppedUnsafeKeys);
    value[key] = result.value;
  }
  return { value, removed, droppedUnsafeKeys };
}

/** What the read boundary should do with a stored entry. */
export type StoredEntryAction =
  | { kind: "keep" }
  | { kind: "rewrite"; raw: string }
  | { kind: "remove" };

/**
 * Decide what to do with one raw storage entry.
 *
 * The three outcomes are deliberately distinct. An earlier version conflated "nothing to
 * sanitize" with "delete the entry", so a user who had never created a credential lost every
 * unrelated preference they had -- clearing a security problem by destroying data it never
 * touched.
 */
export function sanitizeStoredEntry(raw: string): StoredEntryAction {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // An entry that cannot be parsed cannot be selectively cleaned, and may still contain a
    // secret. Removing it is the safe direction for a value that cannot be inspected.
    return { kind: "remove" };
  }

  const { value, removed, droppedUnsafeKeys } = stripSecretBearing(parsed);
  // Either kind of change means the stored form is not what should be read back.
  if (removed.length === 0 && droppedUnsafeKeys.length === 0) return { kind: "keep" };

  // Only once sanitizing has emptied the entry is removing it the right answer.
  const isEmptyObject =
    value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value as Record<string, unknown>).length === 0;
  if (isEmptyObject) return { kind: "remove" };

  return { kind: "rewrite", raw: JSON.stringify(value) };
}

/**
 * Every storage key that can hold secret-bearing configuration.
 *
 * Listed explicitly: clearing storage wholesale would destroy unrelated browser state that
 * has nothing to do with this defect. A store that persists user-supplied HTTP headers
 * belongs here, because a header name the user chooses decides whether its value is a secret.
 */
export const SANITIZED_STORAGE_KEYS = [
  "acalys.settings.v1",
  // Notifier delivery headers are user-supplied names and values, so an Authorization header
  // put a bearer token in plaintext here exactly as it did in settings.
  "acalys.notifiers.v1",
  // An Assistant carries `advanced.serverUrlSecret`. Nothing populates it today -- the editor
  // sends secrets through a write-only endpoint -- but the field is persisted, so the store is
  // one UI wiring away from leaking it.
  "acalys.assistants.v1",
] as const;

/**
 * Remove secret residue from browser storage.
 *
 * Called at module scope from the client provider every page mounts, so it runs when the
 * bundle is evaluated -- before React renders, before any store hydrates, and without
 * depending on the user opening a particular page. Sanitizing inside the settings read path
 * is necessary but not sufficient on its own: a page with no settings consumer never reads,
 * so nothing would trigger it there.
 *
 * Safe to call repeatedly, and safe when storage is unavailable -- a private window or a
 * browser blocking site data throws on access, and a cleanup that cannot run must not break
 * the page it runs on.
 */
export function purgeSecretResidueFromBrowserStorage(): void {
  if (typeof window === "undefined") return;
  // The property access itself throws in a private window or with site data blocked, so it
  // has to be inside the guard rather than in the loop header.
  for (const acquire of [() => window.localStorage, () => window.sessionStorage]) {
    for (const key of SANITIZED_STORAGE_KEYS) {
      try {
        const storage = acquire();
        const raw = storage.getItem(key);
        if (raw === null) continue;
        const action = sanitizeStoredEntry(raw);
        if (action.kind === "remove") storage.removeItem(key);
        else if (action.kind === "rewrite") storage.setItem(key, action.raw);
      } catch {
        // Nothing here is recoverable by retrying, and failing loudly would break a page
        // over a best-effort cleanup.
      }
    }
  }
}

/* ------------------------------------------------------------------------- */
/* Allowlist: the design that ends the class                                  */
/* ------------------------------------------------------------------------- */

/**
 * Everything above is a DENYLIST. It enumerates dangerous shapes, which means every shape it
 * does not enumerate is a hole, and it fails OPEN on anything unforeseen. Eight rounds of
 * review found eight structurally different shapes it did not recognise -- an early return
 * that skipped siblings, a shape check that rejected polluted records, first-match field
 * ordering, prototype copying, a store the audit missed, dropped keys not forcing a rewrite,
 * and two guards disabling each other. That is not a run of bad luck; it is what a denylist
 * does.
 *
 * This is the inversion. A store declares the fields it may persist, and everything else is
 * dropped. An unforeseen field fails CLOSED, so there is no next variant to discover.
 *
 * The denylist is kept behind it as a second pass rather than deleted: an allowlisted field
 * can still contain secret material -- a header record is allowed to persist, and its value
 * is still scrubbed by name. Allowlist decides WHAT may persist; denylist scrubs WHAT IS LEFT.
 *
 * The trade is real and worth stating: a field added to a store without being added here is
 * silently not persisted. That is the correct direction for storage that must not hold
 * secrets, and it is loud in development rather than silent.
 */
export type PersistShape =
  | { kind: "value" }
  | { kind: "object"; fields: Record<string, PersistShape> }
  | { kind: "array"; of: PersistShape }
  | { kind: "union"; of: readonly PersistShape[] }
  | { kind: "excluded"; reason: string };

/** A leaf the store may persist as-is: string, number, boolean, null. */
export const persisted: PersistShape = { kind: "value" };
export const persistedObject = (fields: Record<string, PersistShape>): PersistShape => ({
  kind: "object",
  fields,
});
export const persistedArray = (of: PersistShape): PersistShape => ({ kind: "array", of });
/**
 * A field that is one of several shapes, such as `"off"` or a plan object. The first shape that
 * takes the value whole wins; a value no shape takes whole is kept only as far as one shape
 * declares, and what it leaves out is reported like any other undeclared field.
 */
export const persistedUnion = (...of: PersistShape[]): PersistShape => ({ kind: "union", of });

/**
 * A field the store HOLDS but must never persist, named with the reason.
 *
 * Distinct from simply leaving a field out. An undeclared field is reported, because it is
 * usually drift -- a field someone added to the type and forgot to declare. A field that is kept
 * out ON PURPOSE (credential material, a large server-owned blob) would otherwise be reported
 * on every write, and a warning that fires on every write is one nobody reads -- which is how
 * the real drift warnings stop being seen. Excluding it here records the decision in the shape
 * itself, drops it silently, and lets the structure guard check the exclusion is still real.
 */
export const excluded = (reason: string): PersistShape => ({ kind: "excluded", reason });

export type PickResult = {
  value: unknown;
  /** Dotted paths dropped because the shape does not declare them. */
  undeclared: string[];
};

/**
 * Keep only what the shape declares.
 *
 * Objects and arrays are walked; anything not named is dropped and reported. A declared
 * `value` leaf keeps primitives only -- an object arriving where a scalar was declared is a
 * shape nobody planned for, and persisting it is how unforeseen structures get in.
 */
export function pickPersistable(input: unknown, shape: PersistShape, path = ""): PickResult {
  // Deliberately kept out: dropped, and NOT reported -- it is a decision, not drift.
  if (shape.kind === "excluded") return { value: undefined, undeclared: [] };

  if (shape.kind === "value") {
    const isPrimitive =
      input === null || ["string", "number", "boolean"].includes(typeof input);
    return isPrimitive ? { value: input, undeclared: [] } : { value: undefined, undeclared: [path] };
  }

  if (shape.kind === "union") {
    let partial: PickResult | undefined;
    for (const option of shape.of) {
      const result = pickPersistable(input, option, path);
      if (result.value !== undefined && result.undeclared.length === 0) return result;
      if (result.value !== undefined && partial === undefined) partial = result;
    }
    return partial ?? { value: undefined, undeclared: [path] };
  }

  if (shape.kind === "array") {
    if (!Array.isArray(input)) return { value: undefined, undeclared: [path] };
    const undeclared: string[] = [];
    const value = input.map((entry, index) => {
      const result = pickPersistable(entry, shape.of, `${path}[${index}]`);
      undeclared.push(...result.undeclared);
      return result.value;
    });
    return { value, undeclared };
  }

  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { value: undefined, undeclared: [path] };
  }

  const record = input as Record<string, unknown>;
  const undeclared: string[] = [];
  const value: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    const here = path ? `${path}.${key}` : key;
    const fieldShape = Object.prototype.hasOwnProperty.call(shape.fields, key)
      ? shape.fields[key]
      : undefined;
    if (fieldShape === undefined) {
      // Includes prototype-polluting keys, by construction: they are never declared, so they
      // are never copied. The denylist no longer has to be the thing that catches them.
      undeclared.push(here);
      continue;
    }
    if (entry === undefined) {
      // A DECLARED optional field that simply has no value. Dropping it is right -- there is
      // nothing to store -- but reporting it as undeclared would be false, and a warning that
      // fires for every absent optional field is one nobody reads, which is how a real
      // undeclared-field warning gets ignored.
      continue;
    }
    const result = pickPersistable(entry, fieldShape, here);
    undeclared.push(...result.undeclared);
    if (result.value !== undefined) value[key] = result.value;
  }
  return { value, undeclared };
}

/**
 * The full boundary: allowlist first, then scrub what survives.
 *
 * Both layers matter. The allowlist stops shapes nobody anticipated from being stored at all;
 * the denylist scrubs credential material out of shapes that ARE anticipated, such as a
 * header record whose value the user filled with a bearer token.
 */
export function sanitizeForStorage(
  input: unknown,
  shape: PersistShape,
): { value: unknown; removed: string[]; undeclared: string[] } {
  const picked = pickPersistable(input, shape);
  const scrubbed = stripSecretBearing(picked.value);
  return {
    value: scrubbed.value,
    removed: scrubbed.removed,
    undeclared: picked.undeclared,
  };
}
