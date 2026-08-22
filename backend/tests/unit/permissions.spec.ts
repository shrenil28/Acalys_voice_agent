import { describe, expect, it } from "vitest";
import { principalHasPermission } from "../../src/common/security/permissions.js";
import type { Principal } from "../../src/common/http/request-context.js";

const session = (role: Principal["role"]): Principal => ({ authType: "session", actorId: "usr_1", userId: "usr_1", orgId: "org_1", role, scopes: [] });

describe("RBAC", () => {
  it("owner can administer assistants and API keys", () => {
    expect(principalHasPermission(session("owner"), "assistant:write")).toBe(true);
    expect(principalHasPermission(session("owner"), "api_key:write")).toBe(true);
    expect(principalHasPermission(session("owner"), "credential:write")).toBe(true);
  });

  it("editor can edit assistants/folders but not API keys", () => {
    expect(principalHasPermission(session("editor"), "assistant:write")).toBe(true);
    expect(principalHasPermission(session("editor"), "folder:write")).toBe(true);
    expect(principalHasPermission(session("editor"), "api_key:write")).toBe(false);
    expect(principalHasPermission(session("editor"), "catalog:read")).toBe(true);
    expect(principalHasPermission(session("editor"), "credential:read")).toBe(false);
    expect(principalHasPermission(session("editor"), "tool:write")).toBe(true);
  });

  it("viewer is read-only and billing cannot read assistants", () => {
    expect(principalHasPermission(session("viewer"), "assistant:read")).toBe(true);
    expect(principalHasPermission(session("viewer"), "assistant:write")).toBe(false);
    expect(principalHasPermission(session("viewer"), "tool:read")).toBe(true);
    expect(principalHasPermission(session("viewer"), "tool:write")).toBe(false);
    expect(principalHasPermission(session("billing"), "assistant:read")).toBe(false);
  });

  it("API keys use explicit scopes", () => {
    const key: Principal = { authType: "apiKey", actorId: "key_1", apiKeyId: "key_1", orgId: "org_1", scopes: ["assistant:read"] };
    expect(principalHasPermission(key, "assistant:read")).toBe(true);
    expect(principalHasPermission(key, "assistant:write")).toBe(false);
  });
});
