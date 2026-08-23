/**
 * Provider-neutral execution idempotency identity for one durable Call.
 *
 * The identity is intentionally stable across dispatch attempts/retries and intentionally
 * contains no transport/provider name. The persisted format matches the dispatcher schema
 * introduced in migration 0013, so existing jobs remain compatible.
 */
export function callExecutionIdempotencyKey(callId: string): string {
  return `acalys-call-${callId}`;
}
