import { api } from "@/lib/api/client";

// Paths are relative to the same-origin gateway, which prepends /dashboard/v1.
// Including that prefix produces a doubled path and a runtime 404.

/**
 * An organization credential as the server returns it.
 *
 * There is no client secret. The server encrypts it at rest and never echoes it; the only
 * thing a reader learns is `hasClientSecret`, which is always true for a stored credential,
 * and when it was last rotated.
 */
export type OrganizationCredential = {
  id: string;
  name: string;
  tokenUrl: string;
  clientId: string;
  scope: string;
  hasClientSecret: true;
  secretRotatedAt: string;
  createdAt: string;
  updatedAt: string;
};

export async function listCredentials(signal?: AbortSignal): Promise<OrganizationCredential[]> {
  return api.get<OrganizationCredential[]>("/credentials", signal ? { signal } : {});
}
