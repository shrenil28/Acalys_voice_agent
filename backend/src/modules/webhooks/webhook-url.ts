/** Return a non-secret endpoint descriptor suitable for audit/history. */
export function webhookUrlDescriptor(value: string): string {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "invalid-webhook-url";
  }
}
