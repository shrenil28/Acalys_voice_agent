import type { CallCustomer } from "./call.schemas.js";

export type CallStatus = "scheduled" | "queued" | "ringing" | "in-progress" | "forwarding" | "ended";

/**
 * Who answered, as observed.
 *
 * Absence (no classification at all) and `unknown` are different claims: nothing looked, versus
 * something looked and could not tell. Consumers that collapse them lose the distinction that
 * decides whether a campaign should have counted a pick-up.
 */
export type CallAnswerKind = "human" | "machine" | "unknown";
export type CallType = "webCall" | "outboundPhoneCall" | "inboundPhoneCall";

export type PhoneCallTelephonySnapshot = {
  readonly snapshotVersion: 1;
  readonly provider: string;
  readonly callerNumber: string | null;
  readonly sipBindingId: string | null;
} & (
  | {
      readonly credentialSource: "provider_account";
      readonly providerAccountId: string;
      readonly providerSecretVersion: number;
    }
  | {
      readonly credentialSource: "legacy_phone_number";
      readonly providerAccountId: null;
      readonly providerSecretVersion: null;
    }
);

export type SubscriptionLimits = {
  concurrencyBlocked: boolean;
  concurrencyLimit: number;
  remainingConcurrentCalls: number;
};

export type CallEntity = {
  id: string;
  orgId: string;
  type: CallType;
  status: CallStatus;
  /** Materialized executable Assistant. For saved Squad Calls this is the Squad entry Assistant. */
  assistantId: string;
  /** Authoritative saved Squad identity when the Call was created with squadId. */
  squadId?: string;
  assistantVersion?: string;
  resolvedAssistantVersionId?: string;
  resolvedAssistantVersion?: string;
  phoneNumberId?: string;
  customer?: CallCustomer;
  assistantOverrides: Record<string, unknown>;
  /**
   * What this Call produced. `variableValues` is the runtime's; the structured-output maps are
   * projected from the authoritative run records rather than stored a second time here.
   */
  artifact?: {
    variableValues?: Record<string, unknown>;
    structuredOutputs?: Record<string, { name: string; result: unknown }>;
    skippedStructuredOutputs?: Record<string, { name: string; unmetCondition: unknown; reason: string }>;
    failedStructuredOutputs?: Record<string, { name: string; failureCode: string; message: string }>;
    pendingStructuredOutputs?: Record<string, { name: string; state: string }>;
    structuredOutputsLastUpdatedAt?: string;
  };
  schedulePlan?: { earliestAt: string; latestAt?: string };
  cost: number;
  duration: number | null;
  endedReason?: string;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  updatedAt: string;
  subscriptionLimits?: SubscriptionLimits;
};

export type DashboardCallEntity = CallEntity & {
  assistantName: string;
  assistantDeleted: boolean;
  squadName: string | null;
  squadDeleted: boolean;
  phoneNumber: string | null;
  phoneNumberName: string | null;
  phoneNumberDeleted: boolean;
};

export type CallFilterOption = {
  id: string;
  label: string;
  deleted?: boolean;
};
