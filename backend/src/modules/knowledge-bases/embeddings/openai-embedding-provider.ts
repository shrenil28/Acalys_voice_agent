import {
  EmbeddingError,
  EmbeddingProvider,
  normalizeVector,
  type EmbeddingBatchResult,
  type EmbeddingCredential,
  type EmbeddingVector,
} from "./embedding-provider.js";
import { isPublicHttpsUrl } from "../../../common/security/outbound-http.js";

/**
 * OpenAI-compatible embeddings over the `/embeddings` endpoint.
 *
 * The endpoint is operator configuration, never customer input -- there is no per-Knowledge
 * Base "bring your own URL", which is what keeps this from being an SSRF primitive. It is
 * still held to the same outbound rules as every other Acalys egress: public HTTPS only,
 * bounded timeout, bounded response, no redirects, and the API key confined to the request
 * headers so it cannot reach a log, an error message or a stored diagnostic.
 *
 * The key is NOT a constructor option. This object is a singleton shared by every organization
 * on the deployment, so a key held here would be the deployment's own for all of them -- which
 * is precisely how every customer's embeddings came to bill Acalys' account.
 */
export class OpenAiEmbeddingProvider extends EmbeddingProvider {
  readonly provider = "openai";
  readonly billingProviderKey = "openai";

  constructor(
    readonly model: string,
    readonly dimensions: number,
    readonly maxBatch: number,
    private readonly options: {
      readonly baseUrl: string;
      readonly timeoutMs: number;
      readonly maxResponseBytes: number;
    },
  ) {
    super();
    const endpoint = `${options.baseUrl.replace(/\/$/, "")}/embeddings`;
    if (!isPublicHttpsUrl(endpoint)) {
      // Fail at construction, not per request: a misconfigured endpoint should stop the
      // process from claiming an embedding capability it cannot safely provide.
      throw new EmbeddingError("embedding_endpoint_rejected",
        "The embedding endpoint must be a public HTTPS URL without credentials or a fragment.", false);
    }
  }

  async embed(
    inputs: readonly string[],
    credential: EmbeddingCredential,
  ): Promise<EmbeddingBatchResult> {
    // No inputs means no request was made, so nothing was charged -- zero here is a fact,
    // not an absence of information.
    if (inputs.length === 0) return { vectors: [], modelKey: this.modelKey, billedTokens: 0 };
    if (inputs.length > this.maxBatch) {
      throw new EmbeddingError("embedding_batch_too_large",
        `Batch of ${inputs.length} exceeds the ${this.maxBatch} input limit.`, false);
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs);
    let response: Response;
    try {
      response = await fetch(`${this.options.baseUrl.replace(/\/$/, "")}/embeddings`, {
        method: "POST",
        headers: {
          // Read at the moment of the request and never retained on this object, which is
          // shared across every organization on the deployment.
          authorization: `Bearer ${credential.secret()}`,
          "content-type": "application/json",
        },
        // A redirect could send the Authorization header to a host that was never
        // validated, so redirects are refused rather than followed and re-checked.
        redirect: "error",
        signal: controller.signal,
        body: JSON.stringify({ model: this.model, input: inputs, dimensions: this.dimensions }),
      });
    } catch (error) {
      throw new EmbeddingError("embedding_request_failed",
        (error as Error)?.name === "AbortError" ? "The embedding request timed out." : "The embedding request failed.",
        true);
    } finally {
      clearTimeout(timeout);
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      // 408/409/429 and 5xx are conditions that may not recur; everything else is a
      // statement about this request that retrying will only repeat.
      const retryable = response.status === 408 || response.status === 409
        || response.status === 429 || response.status >= 500;
      // The provider's body is deliberately not read into the message: it can echo the
      // submitted text, which is customer document content.
      throw new EmbeddingError("embedding_provider_error",
        `The embedding provider returned status ${response.status}.`, retryable);
    }

    const payload = await this.readBounded(response);
    const data = (payload as { data?: unknown }).data;
    if (!Array.isArray(data)) {
      throw new EmbeddingError("embedding_response_malformed", "The embedding response had no data array.", true);
    }

    const vectors: EmbeddingVector[] = [];
    for (const entry of data) {
      const raw = (entry as { embedding?: unknown }).embedding;
      if (!Array.isArray(raw)) {
        throw new EmbeddingError("embedding_response_malformed", "An embedding entry carried no vector.", true);
      }
      // Normalized on arrival so retrieval's cosine similarity is a plain dot product and
      // every stored vector -- whatever produced it -- is unit length.
      vectors.push(normalizeVector(Float32Array.from(raw as number[])));
    }
    this.verify(inputs, vectors);
    return { vectors, modelKey: this.modelKey, billedTokens: readTokenUsage(payload) };
  }

  private async readBounded(response: Response): Promise<unknown> {
    const reader = response.body?.getReader();
    if (!reader) throw new EmbeddingError("embedding_response_malformed", "The embedding response had no body.", true);
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > this.options.maxResponseBytes) {
        await reader.cancel().catch(() => {});
        throw new EmbeddingError("embedding_response_too_large",
          "The embedding response exceeded the configured size limit.", false);
      }
      parts.push(value);
    }
    try {
      return JSON.parse(Buffer.concat(parts.map((part) => Buffer.from(part)), total).toString("utf8"));
    } catch {
      throw new EmbeddingError("embedding_response_malformed", "The embedding response was not valid JSON.", true);
    }
  }
}

/**
 * The token count the provider charged for, when it reports one.
 *
 * Read defensively and never inferred. A count that is missing, negative or not a finite
 * number becomes `null` rather than a guess, because a fabricated quantity here is a wrong
 * number on a customer's usage record that nothing downstream could detect as wrong.
 */
function readTokenUsage(payload: unknown): number | null {
  const usage = (payload as { usage?: unknown }).usage;
  if (typeof usage !== "object" || usage === null) return null;
  const total = (usage as { total_tokens?: unknown }).total_tokens;
  if (typeof total !== "number" || !Number.isFinite(total) || total < 0) return null;
  return total;
}
