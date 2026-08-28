import { createHash } from "node:crypto";

/**
 * Crockford base32, lowercase -- the same alphabet the ULID ids elsewhere in Acalys use, so a
 * derived identity is indistinguishable in shape from a minted one and passes the same
 * `^[0-9a-hjkmnp-tv-z]{26}$` validation.
 */
const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";
const ID_LENGTH = 26;

/**
 * Deterministic identity, derived rather than minted.
 *
 * An artifact row must be identifiable BEFORE the side effect it describes, and must remain
 * identifiable by a process that crashed and restarted with nothing but the Call in hand. A
 * random id cannot do that: the restarted worker would mint a second one and duplicate the
 * thing it was supposed to recognise -- a second physical recording, or a second copy of an
 * utterance that was only said once.
 *
 * Domain separation and the explicit field order are load-bearing. Concatenating identifiers
 * without a separator would let two different tuples derive the same identity.
 */
export function deriveArtifactId(prefix: string, domain: string, parts: readonly string[]): string {
  for (const part of parts) {
    if (typeof part !== "string" || part.length === 0 || part.length > 256 || part.includes(" ")) {
      throw new Error("Artifact identity components must be non-empty strings under 256 characters.");
    }
  }
  const digest = createHash("sha256").update(`${domain} ${parts.join(" ")}`, "utf8").digest();
  let id = "";
  // 26 characters at 5 bits each, read one byte per character from a 256-bit digest. Taking
  // the low 5 bits of independent bytes keeps every character uniformly distributed.
  for (let index = 0; index < ID_LENGTH; index += 1) {
    id += CROCKFORD[digest[index]! % 32];
  }
  return `${prefix}_${id}`;
}
