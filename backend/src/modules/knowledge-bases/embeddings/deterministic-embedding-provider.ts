import {
  EmbeddingProvider,
  normalizeVector,
  tokenHash,
  type EmbeddingBatchResult,
  type EmbeddingVector,
} from "./embedding-provider.js";

/**
 * A self-contained hashing embedder.
 *
 * This is a real retrieval implementation, not a stub: it is a normalized hashed bag of
 * word bigrams, so lexically overlapping text genuinely scores higher and the query
 * endpoint returns meaningful results with no provider configured. What it does NOT have is
 * semantic understanding -- "car" and "automobile" are unrelated to it -- which is why
 * production selects a model provider and why its model key is distinct, so its vectors can
 * never be compared against a model's.
 *
 * It exists so development, the test suite and an air-gapped evaluation all exercise the
 * same retrieval path that production does, rather than a mock of it.
 */
export class DeterministicEmbeddingProvider extends EmbeddingProvider {
  readonly provider = "deterministic";
  // Hashes locally. There is no request, so there is no account and nothing to bill.
  readonly billingProviderKey = null;
  readonly maxBatch = 512;

  constructor(readonly model: string, readonly dimensions: number) {
    super();
  }

  // Takes a credential it never reads: it talks to nothing, so there is no account to bill.
  // Accepting it keeps one embedding contract rather than two shapes callers must branch on.
  async embed(inputs: readonly string[]): Promise<EmbeddingBatchResult> {
    const vectors = inputs.map((input) => this.embedOne(input));
    this.verify(inputs, vectors);
    // Reports no tokens: it charges nothing and inventing a count would put a
    // fabricated quantity on a usage record.
    return { vectors, modelKey: this.modelKey, billedTokens: null };
  }

  private embedOne(input: string): EmbeddingVector {
    const vector = new Float32Array(this.dimensions);
    const tokens = tokenize(input);

    for (const [index, token] of tokens.entries()) {
      this.accumulate(vector, token, 1);
      // Bigrams give word order some weight, so "invoice due" and "due invoice" are not
      // identical vectors. Weighted below unigrams because they are sparser and noisier.
      const next = tokens[index + 1];
      if (next) this.accumulate(vector, `${token} ${next}`, 0.5);
    }
    return normalizeVector(vector);
  }

  /**
   * Two hashes per term, into two independent positions with opposite signs.
   *
   * A single hash makes collisions purely additive, so two unrelated terms landing on the
   * same dimension always inflate their similarity. The signed pair makes collisions
   * cancel on average instead of accumulating -- the standard hashing-trick correction.
   */
  private accumulate(vector: Float32Array, term: string, weight: number): void {
    const first = tokenHash(term, 1) % this.dimensions;
    const second = tokenHash(term, 2) % this.dimensions;
    vector[first] = (vector[first] ?? 0) + weight;
    vector[second] = (vector[second] ?? 0) - weight;
  }
}

/**
 * Lowercase, split on non-alphanumerics, drop single characters.
 *
 * Unicode-aware (`\p{L}\p{N}`) rather than `\w`, so a knowledge base in a non-Latin script
 * tokenizes into words instead of collapsing to nothing.
 */
export function tokenize(input: string): string[] {
  return input
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 1);
}
