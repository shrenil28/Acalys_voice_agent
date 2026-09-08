import { createHash } from "node:crypto";

/**
 * The embedding boundary.
 *
 * Retrieval never learns which provider produced a vector. What it does learn is the
 * `modelKey` -- `provider:model:dimensions` -- because vectors from different model keys
 * occupy different spaces and comparing across them produces confident nonsense rather than
 * an error. Every stored vector carries its key, and a Knowledge Base freezes its key at
 * creation, so the two can never silently disagree.
 */

export type EmbeddingVector = Float32Array;

export type EmbeddingBatchResult = {
  readonly vectors: readonly EmbeddingVector[];
  readonly modelKey: string;
  /**
   * Tokens the provider says this batch consumed, or `null` when it does not report any.
   *
   * Null is not zero. Zero would enter a usage total as a truthful "this cost nothing", and a
   * provider that simply does not report would then look free -- quietly deflating every
   * quota and every reconciliation against an invoice. The distinction is preserved all the
   * way to the stored row, where a provider that reports nothing records a request count
   * instead of a fabricated token count.
   */
  readonly billedTokens: number | null;
};

/**
 * Whose account an embedding request bills.
 *
 * Deliberately a function rather than a record holding the key, for the same reason
 * `RuntimeProviderSecrets` is: an object is one `console.log` or one spread into a diagnostic
 * away from disclosing a customer's provider key, and nothing here should be sweepable by a
 * generic serializer walking an ingestion job or a query.
 *
 * It is passed per CALL rather than held on the provider. The provider is a singleton built
 * once from deployment configuration, so a key baked into it at boot is necessarily the
 * deployment's own -- which is exactly the defect this shape removes.
 */
export type EmbeddingCredential = {
  /** The secret to authenticate this request with. Never stored, never logged. */
  secret(): string;
  /**
   * Whose account this bills, carried alongside the secret rather than resolved a second time.
   *
   * Usage attribution must name the account the request ACTUALLY used. Asking the resolver
   * again afterwards would re-read configuration that may have changed in between -- a
   * rotation landing mid-file would then attribute work to a credential that did not pay for
   * it, which is precisely the error accounting exists to prevent.
   *
   * Not secret: an account identifier is safe to log, and only `secret()` is not.
   */
  readonly accountKind: "organization" | "platform" | "none";
  readonly credentialId: string | null;
};

/** The deployment's own account, for organizations that have not brought one. */
export function platformEmbeddingCredential(apiKey: string): EmbeddingCredential {
  return { secret: () => apiKey, accountKind: "platform", credentialId: null };
}

/**
 * For a provider that talks to nothing and therefore bills no one.
 *
 * Throws rather than returning `""`. A provider that needs no account must never read this,
 * so a read is a bug -- and an empty string would travel quietly into an Authorization header
 * and surface much later as a provider authentication failure nobody could trace back here.
 */
export function unbilledEmbeddingCredential(): EmbeddingCredential {
  return {
    secret(): string {
      throw new EmbeddingError("embedding_credential_not_required",
        "This embedding provider authenticates against nothing and has no account to read.", false);
    },
    accountKind: "none",
    credentialId: null,
  };
}

/**
 * Failure classification, because the ingestion consumer's retry decision depends on it and
 * an HTTP status alone does not carry it: a 400 from a provider means this input will never
 * embed, while a 429 or a socket reset means this attempt failed and the next may not.
 */
export class EmbeddingError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "EmbeddingError";
  }
}

export abstract class EmbeddingProvider {
  abstract readonly provider: string;
  /**
   * The provider account an embedding request bills, or `null` when it bills nothing.
   *
   * A deployment can be configured with a provider that performs no network call at all. Such
   * a provider has no account, so demanding an organization credential for it would refuse
   * ingestion on a deployment that never needed a key in the first place.
   */
  abstract readonly billingProviderKey: string | null;
  abstract readonly model: string;
  abstract readonly dimensions: number;
  /** Largest number of inputs one `embed` call may carry. */
  abstract readonly maxBatch: number;

  get modelKey(): string {
    return `${this.provider}:${this.model}:${this.dimensions}`;
  }

  /**
   * Embeds a batch, billing `credential`. Implementations MUST return exactly one vector per
   * input, in order -- a provider that reorders or drops results would silently attach one
   * chunk's vector to another chunk's text, so the base class verifies it below rather than
   * trusting it.
   *
   * The MODEL is not part of the credential and never varies with it. Vectors are stored under
   * a `modelKey`, and a query must search the space its chunks were written into, so making the
   * model per-organization would orphan every vector already stored the moment an organization
   * brought its own account. Changing who PAYS is safe; changing the space is not.
   */
  abstract embed(
    inputs: readonly string[],
    credential: EmbeddingCredential,
  ): Promise<EmbeddingBatchResult>;

  /** Shared post-condition every implementation is checked against. */
  protected verify(inputs: readonly string[], vectors: readonly EmbeddingVector[]): void {
    if (vectors.length !== inputs.length) {
      throw new EmbeddingError("embedding_count_mismatch",
        `Provider returned ${vectors.length} vectors for ${inputs.length} inputs.`, false);
    }
    for (const vector of vectors) {
      if (vector.length !== this.dimensions) {
        throw new EmbeddingError("embedding_dimension_mismatch",
          `Provider returned a ${vector.length}-dimension vector for a ${this.dimensions}-dimension model.`, false);
      }
      // A NaN would poison every later comparison silently: it compares false against
      // everything, so an affected chunk would simply stop being retrievable.
      for (const value of vector) {
        if (!Number.isFinite(value)) {
          throw new EmbeddingError("embedding_not_finite", "Provider returned a non-finite vector component.", false);
        }
      }
    }
  }
}

/** Little-endian Float32, matching the `octet_length = dimensions * 4` database CHECK. */
export function encodeEmbedding(vector: EmbeddingVector): Buffer {
  const buffer = Buffer.allocUnsafe(vector.length * 4);
  for (const [index, value] of vector.entries()) buffer.writeFloatLE(value, index * 4);
  return buffer;
}

export function decodeEmbedding(buffer: Buffer, dimensions: number): EmbeddingVector {
  if (buffer.byteLength !== dimensions * 4) {
    throw new EmbeddingError("embedding_width_mismatch", "Stored vector width does not match its dimensionality.", false);
  }
  const vector = new Float32Array(dimensions);
  for (let index = 0; index < dimensions; index += 1) vector[index] = buffer.readFloatLE(index * 4);
  return vector;
}

/**
 * Cosine similarity of two unit-length vectors, which is their dot product.
 *
 * Every vector this system stores is normalized at production time, so the divide is not
 * repeated per comparison -- at retrieval this runs once per candidate chunk, and the
 * normalization runs once per chunk ever.
 */
export function dotProduct(left: EmbeddingVector, right: EmbeddingVector): number {
  if (left.length !== right.length) {
    throw new EmbeddingError("embedding_dimension_mismatch", "Cannot compare vectors of different dimensionality.", false);
  }
  let total = 0;
  for (let index = 0; index < left.length; index += 1) total += left[index]! * right[index]!;
  return total;
}

export function normalizeVector(vector: EmbeddingVector): EmbeddingVector {
  let sum = 0;
  for (const value of vector) sum += value * value;
  const magnitude = Math.sqrt(sum);
  // A zero vector has no direction; leaving it as zeros makes it score 0 against every
  // query, which is the correct answer for a chunk with no signal.
  if (magnitude === 0) return vector;
  const out = new Float32Array(vector.length);
  for (let index = 0; index < vector.length; index += 1) out[index] = vector[index]! / magnitude;
  return out;
}

/** Stable 32-bit hash used by the deterministic provider. Not cryptographic, not security. */
export function tokenHash(token: string, seed: number): number {
  const digest = createHash("sha256").update(`${seed}:${token}`).digest();
  return digest.readUInt32BE(0);
}
