import type { OrgRole, Principal } from "../http/request-context.js";

const ROLE_PERMISSIONS: Record<OrgRole, readonly string[]> = {
  owner: ["*"],
  admin: ["phone_number:read", "phone_number:write", "assistant:read", "assistant:write", "folder:read", "folder:write", "tool:read", "tool:write", "catalog:read", "credential:read", "credential:write", "org:read", "org:write", "member:read", "member:write", "api_key:read", "api_key:write", "call:read", "call:write", "campaign:read", "campaign:write", "squad:read", "squad:write", "file:read", "file:write", "structured_output:read", "structured_output:write"],
  editor: ["phone_number:read", "assistant:read", "assistant:write", "folder:read", "folder:write", "tool:read", "tool:write", "catalog:read", "call:read", "call:write", "campaign:read", "campaign:write", "squad:read", "squad:write", "file:read", "file:write", "structured_output:read", "structured_output:write"],
  viewer: ["phone_number:read", "assistant:read", "folder:read", "tool:read", "catalog:read", "call:read", "campaign:read", "squad:read", "file:read", "structured_output:read"],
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
