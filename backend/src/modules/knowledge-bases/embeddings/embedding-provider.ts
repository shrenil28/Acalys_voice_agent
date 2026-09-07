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
};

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
  abstract readonly model: string;
  abstract readonly dimensions: number;
  /** Largest number of inputs one `embed` call may carry. */
  abstract readonly maxBatch: number;

  get modelKey(): string {
    return `${this.provider}:${this.model}:${this.dimensions}`;
  }

  /**
   * Embeds a batch. Implementations MUST return exactly one vector per input, in order --
   * a provider that reorders or drops results would silently attach one chunk's vector to
   * another chunk's text, so the base class verifies it below rather than trusting it.
   */
  abstract embed(inputs: readonly string[]): Promise<EmbeddingBatchResult>;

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
