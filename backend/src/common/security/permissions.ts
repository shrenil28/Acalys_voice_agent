import type { OrgRole, Principal } from "../http/request-context.js";

const ROLE_PERMISSIONS: Record<OrgRole, readonly string[]> = {
  owner: ["*"],
  admin: ["assistant:read", "assistant:write", "folder:read", "folder:write", "tool:read", "tool:write", "catalog:read", "credential:read", "credential:write", "org:read", "org:write", "member:read", "member:write", "api_key:read", "api_key:write", "call:read", "call:write", "squad:read", "squad:write"],
  editor: ["assistant:read", "assistant:write", "folder:read", "folder:write", "tool:read", "tool:write", "catalog:read", "call:read", "call:write", "squad:read", "squad:write"],
  viewer: ["assistant:read", "folder:read", "tool:read", "catalog:read", "call:read", "squad:read"],
  billing: ["org:read", "billing:read", "billing:write"],
};

export function permissionsForRole(role: OrgRole): readonly string[] {
  return ROLE_PERMISSIONS[role];
}

export function principalHasPermission(principal: Principal, permission: string): boolean {
  if (principal.authType === "apiKey") {
    return principal.scopes.includes("*") || principal.scopes.includes(permission);
  }
  if (!principal.role) return false;
  const granted = ROLE_PERMISSIONS[principal.role];
  return granted.includes("*") || granted.includes(permission);
}
