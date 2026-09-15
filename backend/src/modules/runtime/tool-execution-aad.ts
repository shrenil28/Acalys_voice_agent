/**
 * The AAD an async Tool execution's stored request is bound to.
 *
 * Bound to the organization, the Call and the execution: a ciphertext lifted into another
 * tenant's row, another Call's row, or another execution of the same Call fails authentication
 * instead of being dispatched there.
 */
export function toolExecutionRequestAad(orgId: string, callId: string, executionId: string): string {
  return `acalys:tool-execution:${orgId}:${callId}:${executionId}:request`;
}
