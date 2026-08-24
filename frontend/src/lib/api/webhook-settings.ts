import { api } from "@/lib/api/client";

/** A customer-subscribable platform event, as served by the backend catalog. */
export type WebhookEventTypeDefinition = {
  type: string;
  /** Grouping for display. Read this rather than parsing the dotted type string. */
  domain: string;
  label: string;
  description: string;
  deprecated?: { since: string; replacedBy?: string };
};

export type WebhookSettings = {
  defaultServerUrl: string;
  hasSigningSecret: boolean;
  /** Explicit allowlist. Empty means all customer-visible events. */
  subscribedEventTypes: string[];
  /** Stated by the server so the client never infers that an empty list means "all". */
  subscriptionMode: "all" | "allowlist";
  /** The full catalog, so this client never hardcodes event types. */
  availableEventTypes: WebhookEventTypeDefinition[];
};

// The same-origin gateway prepends /dashboard/v1, so client paths must NOT include it.
const PATH = "/organization/webhook-settings";

export async function fetchWebhookSettings(signal?: AbortSignal): Promise<WebhookSettings> {
  return api.get<WebhookSettings>(PATH, signal ? { signal } : {});
}

/**
 * Update the destination, the subscription, or both. An omitted field is left unchanged
 * server-side, so callers must not send a field they do not intend to modify.
 */
export async function updateWebhookSettings(input: {
  defaultServerUrl?: string;
  subscribedEventTypes?: string[];
}): Promise<WebhookSettings> {
  return api.patch<WebhookSettings>(PATH, input);
}

/** Group the catalog for display without hardcoding either the domains or their members. */
export function groupEventTypesByDomain(
  events: readonly WebhookEventTypeDefinition[],
): Array<{ domain: string; events: WebhookEventTypeDefinition[] }> {
  const groups = new Map<string, WebhookEventTypeDefinition[]>();
  for (const event of events) {
    const existing = groups.get(event.domain);
    if (existing) existing.push(event);
    else groups.set(event.domain, [event]);
  }
  // Preserve the server's canonical ordering rather than re-sorting alphabetically.
  return [...groups.entries()].map(([domain, domainEvents]) => ({ domain, events: domainEvents }));
}

const DOMAIN_LABELS: Record<string, string> = {
  assistants: "Assistants",
  assistant_folders: "Folders",
  tools: "Tools",
  credentials: "Credentials",
  calls: "Calls",
};

/** Fall back to the raw domain so a newly added server-side domain still renders. */
export function domainLabel(domain: string): string {
  return DOMAIN_LABELS[domain] ?? domain;
}
