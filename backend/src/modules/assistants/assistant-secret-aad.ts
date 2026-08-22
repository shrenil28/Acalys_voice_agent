/**
 * AAD namespaces are part of the ciphertext identity contract. Keep these stable: changing
 * them without a data migration would make already-encrypted secrets undecryptable.
 */
export function assistantSecretAad(orgId: string, assistantId: string): string {
  return `acalys:assistant:${orgId}:${assistantId}:server-url-secret`;
}

export function assistantDraftSecretAad(orgId: string, assistantId: string, draftId: string): string {
  return `acalys:assistant-draft:${orgId}:${assistantId}:${draftId}:server-url-secret`;
}
