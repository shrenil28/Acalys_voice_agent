import { Inject, Injectable } from "@nestjs/common";
import { ApiError } from "../../common/errors/api-error.js";
import { SMS_NOT_IMPLEMENTED, type SmsCapabilityContext, type SmsProviderCapabilities } from "./sms-capabilities.js";
import { SMS_ERROR, type MessagingProvider } from "./sms-domain.js";
import type { SmsProviderAdapter } from "./sms-provider-adapter.js";

/** The DI token under which every production SMS adapter is provided, as one array. */
export const SMS_PROVIDER_ADAPTERS = Symbol("SMS_PROVIDER_ADAPTERS");

export class SmsProviderNotImplementedError extends ApiError {
  constructor(provider: string) {
    super(409, SMS_ERROR.providerNotImplemented, "SMS is not implemented for this provider.", { provider });
  }
}

/**
 * The one place that maps a provider key to its adapter (phase 1).
 *
 * Generic code asks the registry; it never constructs or names an adapter. A provider with no
 * adapter is a typed refusal (`SMS_PROVIDER_NOT_IMPLEMENTED`), and its capabilities are
 * `SMS_NOT_IMPLEMENTED`, so nothing anywhere can treat an unregistered provider as working.
 */
@Injectable()
export class SmsProviderRegistry {
  private readonly adapters = new Map<MessagingProvider, SmsProviderAdapter>();

  constructor(@Inject(SMS_PROVIDER_ADAPTERS) adapters: readonly SmsProviderAdapter[]) {
    for (const adapter of adapters) this.register(adapter);
  }

  has(provider: MessagingProvider): boolean {
    return this.adapters.has(provider);
  }

  get(provider: MessagingProvider): SmsProviderAdapter {
    const adapter = this.adapters.get(provider);
    if (!adapter) throw new SmsProviderNotImplementedError(provider);
    return adapter;
  }

  list(): readonly SmsProviderAdapter[] {
    return [...this.adapters.values()];
  }

  /** The capabilities for a context; an unregistered provider has none. */
  capabilities(context: SmsCapabilityContext): SmsProviderCapabilities {
    return this.adapters.get(context.provider)?.getCapabilities(context) ?? SMS_NOT_IMPLEMENTED;
  }

  /**
   * Add an adapter. Production adapters arrive through the constructor; this exists so a test can
   * add a fake provider to a running application. Registering a provider twice is a programming
   * error, never an override.
   */
  register(adapter: SmsProviderAdapter): void {
    if (this.adapters.has(adapter.provider)) throw new Error(`SMS provider "${adapter.provider}" is already registered.`);
    this.adapters.set(adapter.provider, adapter);
  }
}
