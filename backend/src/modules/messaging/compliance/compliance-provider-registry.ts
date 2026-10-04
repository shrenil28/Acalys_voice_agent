import { Inject, Injectable } from "@nestjs/common";
import { ApiError } from "../../../common/errors/api-error.js";
import { MESSAGING_COMPLIANCE_PROVIDERS, type MessagingComplianceProvider } from "./compliance-provider.js";

export class ComplianceProviderNotImplementedError extends ApiError {
  constructor(provider: string) {
    super(409, "SMS_COMPLIANCE_PROVIDER_NOT_IMPLEMENTED", "Acalys cannot manage messaging registrations with this provider yet.", { provider });
  }
}

/**
 * The one place that maps a provider key to its compliance integration (SMS phase 3A). A
 * provider with none can still have registrations recorded (and an operator can verify them);
 * it cannot have them discovered, submitted or reconciled.
 */
@Injectable()
export class MessagingComplianceProviderRegistry {
  private readonly providers = new Map<string, MessagingComplianceProvider>();

  constructor(@Inject(MESSAGING_COMPLIANCE_PROVIDERS) providers: readonly MessagingComplianceProvider[]) {
    for (const provider of providers) this.register(provider);
  }

  has(provider: string): boolean {
    return this.providers.has(provider);
  }

  get(provider: string): MessagingComplianceProvider {
    const found = this.providers.get(provider);
    if (!found) throw new ComplianceProviderNotImplementedError(provider);
    return found;
  }

  list(): readonly MessagingComplianceProvider[] {
    return [...this.providers.values()];
  }

  /** For tests: add a fake provider to a running application. Registering twice is a programming error. */
  register(provider: MessagingComplianceProvider): void {
    if (this.providers.has(provider.provider)) throw new Error(`Compliance provider "${provider.provider}" is already registered.`);
    this.providers.set(provider.provider, provider);
  }
}
