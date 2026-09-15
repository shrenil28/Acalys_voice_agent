import { ApiError } from "../../common/errors/api-error.js";
import type {
  CallTransportProvider, TransportCancelResult, TransportDispatchInput, TransportDispatchResult, TransportStatusResult,
} from "../calls/call-transport-provider.js";
import { RuntimeProvisioningService } from "./runtime-provisioning.service.js";

export class LiveKitWebCallTransportProvider implements CallTransportProvider {
  // Provisions a runtime room only; nothing here creates an outbound SIP participant, so it cannot dial.
  readonly capabilities = { idempotentDispatch: "guaranteed" as const, outboundPhone: "unsupported" as const };

  constructor(private readonly runtime: RuntimeProvisioningService) {}

  async dispatch(input: TransportDispatchInput): Promise<TransportDispatchResult> {
    try {
      const session = await this.runtime.provision(input);
      return { outcome: "dispatched", providerDispatchId: session.id };
    } catch (error) {
      if (error instanceof ApiError) {
        return { outcome: "failed", retryable: error.retryable, code: error.code, message: error.message };
      }
      return { outcome: "failed", retryable: true, code: "runtime_provision_failed", message: "Runtime provisioning failed." };
    }
  }

  getStatus(input: { providerIdempotencyKey: string; providerDispatchId: string | null }): Promise<TransportStatusResult> {
    return this.runtime.status(input.providerIdempotencyKey, input.providerDispatchId);
  }

  async cancel(input: { providerIdempotencyKey: string; providerDispatchId: string | null }): Promise<TransportCancelResult> {
    const outcome = await this.runtime.cleanup(input.providerIdempotencyKey, input.providerDispatchId);
    return { outcome };
  }
}
