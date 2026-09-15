import type {
  CallTransportProvider,
  TransportCancelResult,
  TransportDispatchInput,
  TransportDispatchResult,
  TransportIdempotencyCapability,
  TransportOutboundPhoneCapability,
  TransportStatusResult,
} from "../call-transport-provider.js";

export type StubDispatchScript = TransportDispatchResult | (() => TransportDispatchResult);
export type StubStatusScript = TransportStatusResult[] | (() => TransportStatusResult);
export type StubCancelScript = TransportCancelResult | (() => TransportCancelResult);

// Deterministic, fully in-process CallTransportProvider for tests and for running the
// orchestrator standalone in development. Dev/test only -- see
// CallDispatchOrchestratorService.start(), which refuses to run against this adapter in
// production.
export class StubCallTransportProvider implements CallTransportProvider {
  readonly capabilities: { idempotentDispatch: TransportIdempotencyCapability; outboundPhone: TransportOutboundPhoneCapability };
  readonly cancelCalls: Array<{ providerIdempotencyKey: string; providerDispatchId: string | null }> = [];
  readonly dispatchedKeys = new Set<string>();

  private readonly dispatchScripts = new Map<string, StubDispatchScript>();
  private readonly statusScripts = new Map<string, StubStatusScript>();
  private readonly statusCallCounts = new Map<string, number>();
  private readonly cancelScripts = new Map<string, StubCancelScript>();

  constructor(options: { idempotentDispatch?: TransportIdempotencyCapability; outboundPhone?: TransportOutboundPhoneCapability } = {}) {
    // A test double pretends to dial so outbound mechanics stay testable; production refuses this adapter.
    this.capabilities = {
      idempotentDispatch: options.idempotentDispatch ?? "guaranteed",
      outboundPhone: options.outboundPhone ?? "supported",
    };
  }

  scriptDispatch(key: string, script: StubDispatchScript): void {
    this.dispatchScripts.set(key, script);
  }

  scriptStatus(key: string, script: StubStatusScript): void {
    this.statusScripts.set(key, script);
    this.statusCallCounts.set(key, 0);
  }

  scriptCancel(key: string, script: StubCancelScript): void {
    this.cancelScripts.set(key, script);
  }

  async dispatch(input: TransportDispatchInput): Promise<TransportDispatchResult> {
    this.dispatchedKeys.add(input.providerIdempotencyKey);
    const script = this.dispatchScripts.get(input.providerIdempotencyKey);
    if (script) return typeof script === "function" ? script() : script;
    return { outcome: "dispatched", providerDispatchId: `stub-dispatch-${input.providerIdempotencyKey}` };
  }

  async getStatus(input: { providerIdempotencyKey: string; providerDispatchId: string | null }): Promise<TransportStatusResult> {
    const script = this.statusScripts.get(input.providerIdempotencyKey);
    if (!script) return { status: "completed", endedReason: "stub_default_completed" };
    if (typeof script === "function") return script();
    const count = this.statusCallCounts.get(input.providerIdempotencyKey) ?? 0;
    const result = script[Math.min(count, script.length - 1)]!;
    this.statusCallCounts.set(input.providerIdempotencyKey, count + 1);
    return result;
  }

  async cancel(input: { providerIdempotencyKey: string; providerDispatchId: string | null }): Promise<TransportCancelResult> {
    this.cancelCalls.push(input);
    const script = this.cancelScripts.get(input.providerIdempotencyKey);
    if (script) return typeof script === "function" ? script() : script;
    return { outcome: "cancelled" };
  }
}
