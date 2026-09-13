import { describe, expect, it } from "vitest";
import { PHASE1_OPENAPI } from "../../src/openapi/phase1-openapi.js";

const REQUIRED_PATHS = [
  "/livez",
  "/readyz",
  "/dashboard/v1/auth/signup",
  "/dashboard/v1/auth/login",
  "/dashboard/v1/auth/logout",
  "/dashboard/v1/auth/logout-all",
  "/dashboard/v1/auth/session",
  "/dashboard/v1/auth/sessions",
  "/dashboard/v1/auth/sessions/{sessionId}",
  "/dashboard/v1/auth/create-organization",
  "/dashboard/v1/auth/switch-organization",
  "/dashboard/v1/api-keys",
  "/dashboard/v1/api-keys/{id}",
  "/dashboard/v1/credentials",
  "/dashboard/v1/credentials/{id}",
  "/dashboard/v1/credentials/{id}/rotate",
  "/dashboard/v1/catalog/providers",
  "/dashboard/v1/catalog/models",
  "/dashboard/v1/tools",
  "/dashboard/v1/tools/{id}",
  "/dashboard/v1/tools/{id}/publish",
  "/dashboard/v1/tools/{toolId}/versions",
  "/dashboard/v1/tools/{toolId}/versions/{versionId}",
  "/dashboard/v1/tools/{toolId}/versions/{versionId}/restore",
  "/dashboard/v1/assistant-folders",
  "/dashboard/v1/assistant-folders/order",
  "/dashboard/v1/assistant-folders/{id}",
  "/dashboard/v1/assistants",
  "/dashboard/v1/assistants/{id}",
  "/dashboard/v1/assistants/{id}/model",
  "/dashboard/v1/assistants/{id}/voice",
  "/dashboard/v1/assistants/{id}/transcriber",
  "/dashboard/v1/assistants/{id}/analysis",
  "/dashboard/v1/assistants/{id}/advanced",
  "/dashboard/v1/assistants/{id}/advanced/server-url-secret",
  "/dashboard/v1/assistants/order",
  "/dashboard/v1/assistants/{id}/duplicate",
  "/dashboard/v1/assistants/{id}/move",
  "/dashboard/v1/assistants/{id}/publish",
  "/dashboard/v1/assistants/{id}/draft",
  "/dashboard/v1/assistants/{assistantId}/tool-bindings",
  "/dashboard/v1/assistants/{assistantId}/versions",
  "/dashboard/v1/assistants/{assistantId}/versions/{versionId}",
  "/dashboard/v1/assistants/{assistantId}/versions/{versionId}/publish",
  "/dashboard/v1/assistants/{assistantId}/versions/{versionId}/restore",
  "/assistant",
  "/assistant/{id}",
  "/call",
  "/call/{id}",
  "/call/{id}/web-session",
  "/dashboard/v1/calls",
  "/dashboard/v1/calls/{id}",
  "/dashboard/v1/calls/{id}/web-session",
] as const;

describe("phase-one OpenAPI contract", () => {
  it("documents every exposed phase-one route", () => {
    for (const path of REQUIRED_PATHS) expect(PHASE1_OPENAPI.paths?.[path], path).toBeDefined();
  });

  it("documents session rotation, idle expiry and account-level revocation without exposing tokens", () => {
    const session = PHASE1_OPENAPI.components?.schemas?.SessionInfo as any;
    const identity = PHASE1_OPENAPI.components?.schemas?.SessionIdentity as any;
    const authResponse = PHASE1_OPENAPI.components?.schemas?.AuthResponse as any;
    const switchOp = PHASE1_OPENAPI.paths?.["/dashboard/v1/auth/switch-organization"]?.post as any;
    const revokeOp = PHASE1_OPENAPI.paths?.["/dashboard/v1/auth/sessions/{sessionId}"]?.delete as any;
    expect(session?.required).toEqual(expect.arrayContaining(["permissions", "organizations", "session"]));
    expect(identity?.required).toEqual(["id", "expiresAt", "idleExpiresAt"]);
    expect(authResponse?.$ref).toBe("#/components/schemas/SessionInfo");
    expect(session?.properties?.sessionToken).toBeUndefined();
    expect(switchOp?.description).toContain("revoked and a new token is issued atomically");
    expect(revokeOp?.security).toEqual([{ DashboardSession: [] }]);
  });

  it("fully contracts atomic organization creation and non-extending session rotation", () => {
    const operation = PHASE1_OPENAPI.paths?.["/dashboard/v1/auth/create-organization"]?.post as any;
    const input = PHASE1_OPENAPI.components?.schemas?.CreateOrganizationRequest as any;
    expect(operation?.security).toEqual([{ DashboardSession: [] }]);
    expect(operation?.requestBody?.content?.["application/json"]?.schema?.$ref).toBe("#/components/schemas/CreateOrganizationRequest");
    expect(operation?.responses?.["200"]?.content?.["application/json"]?.schema?.$ref).toBe("#/components/schemas/AuthResponse");
    expect(operation?.responses?.["200"]?.headers?.["Set-Cookie"]?.description).toContain("HttpOnly");
    expect(operation?.responses?.["401"]).toBeDefined();
    expect(operation?.responses?.["422"]).toBeDefined();
    expect(operation?.description).toContain("exact absolute authentication expiry");
    expect(operation?.description).toContain("never refreshes or extends");
    expect(input?.additionalProperties).toBe(false);
    expect(input?.required).toEqual(["name"]);
    expect(input?.properties?.name).toMatchObject({ type: "string", minLength: 1, maxLength: 120 });
    expect(input?.properties?.orgId).toBeUndefined();
    expect(input?.properties?.userId).toBeUndefined();
  });

  it("documents retryable authentication throttling without changing the generic error envelope", () => {
    const error = PHASE1_OPENAPI.components?.schemas?.ApiError as any;
    const login = PHASE1_OPENAPI.paths?.["/dashboard/v1/auth/login"]?.post as any;
    expect(error?.properties?.error?.properties?.retryable?.type).toBe("boolean");
    expect(login?.responses?.["429"]?.headers?.["Retry-After"]?.schema).toMatchObject({ type: "integer", minimum: 1 });
    expect(login?.responses?.["503"]).toBeDefined();
    expect(login?.description).toContain("Invalid-account and invalid-password responses are intentionally indistinguishable");

    const revoke = PHASE1_OPENAPI.paths?.["/dashboard/v1/auth/sessions/{sessionId}"]?.delete as any;
    const switchOrganization = PHASE1_OPENAPI.paths?.["/dashboard/v1/auth/switch-organization"]?.post as any;
    expect(revoke?.responses?.["401"]).toBeDefined();
    expect(switchOrganization?.responses?.["401"]).toBeDefined();
    expect(switchOrganization?.responses?.["422"]).toBeDefined();
  });

  it("keeps browser-session and public API-key security schemes separate", () => {
    expect(PHASE1_OPENAPI.components?.securitySchemes?.DashboardSession).toMatchObject({
      type: "apiKey",
      in: "cookie",
    });
    expect(PHASE1_OPENAPI.components?.securitySchemes?.ApiKeyBearer).toMatchObject({
      type: "http",
      scheme: "bearer",
    });
    expect(PHASE1_OPENAPI.paths?.["/dashboard/v1/assistants"]?.get?.security).toEqual([{ DashboardSession: [] }]);
    expect(PHASE1_OPENAPI.paths?.["/assistant"]?.get?.security).toEqual([{ ApiKeyBearer: [] }]);
  });

  it("never documents serverUrlSecret as readable output", () => {
    const assistant = PHASE1_OPENAPI.components?.schemas?.Assistant as any;
    const advanced = PHASE1_OPENAPI.components?.schemas?.AdvancedConfig as any;
    const patch = PHASE1_OPENAPI.components?.schemas?.AdvancedConfigPatch as any;
    expect(assistant).toBeDefined();
    expect(advanced?.properties?.serverUrlSecret?.readOnly).toBe(true);
    expect(advanced?.properties?.serverUrlSecret?.example ?? "").toBe("");
    expect(patch?.properties?.serverUrlSecret?.writeOnly).toBe(true);
  });


  it("resolves every $ref it declares", () => {
    // A dangling $ref type-checks and renders, but generated clients and validators cannot
    // resolve the contract -- the route documents a body nobody can read. Found once by
    // review after CI was green, so it is enforced here rather than watched for.
    const document = PHASE1_OPENAPI as any;
    const refs = new Set<string>();
    const walk = (node: unknown) => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== "object") return;
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        if (key === "$ref" && typeof value === "string") refs.add(value);
        else walk(value);
      }
    };
    walk(document);
    expect(refs.size).toBeGreaterThan(0);

    const missing = [...refs].filter((ref) => {
      const path = ref.replace(/^#\//, "").split("/");
      let cursor: any = document;
      for (const segment of path) {
        if (cursor == null || typeof cursor !== "object") return true;
        cursor = cursor[segment];
      }
      return cursor === undefined;
    });
    expect(missing).toEqual([]);
  });

  // The branch's version supersedes main's clientSecret-only check: it covers every kind's
  // secret label plus the rotation input, so it is the one kept.
  it("never documents any credential secret as readable output, for any kind", () => {
    const credential = PHASE1_OPENAPI.components?.schemas?.Credential as any;
    // Not just clientSecret: every kind's secret label, plus the rotation input. A read
    // schema that documented any of them would be advertising a secret round-trip.
    for (const secretField of ["clientSecret", "signingSecret", "token", "secret"]) {
      expect(credential?.properties?.[secretField]).toBeUndefined();
    }
    expect(credential?.properties?.hasClientSecret?.const).toBe(true);

    const schemas = PHASE1_OPENAPI.components?.schemas as any;
    const writeOnlySecretOf: Record<string, string> = {
      CreateOAuth2CredentialRequest: "clientSecret",
      CreateHmacCredentialRequest: "signingSecret",
      CreateBearerCredentialRequest: "token",
      RotateCredentialRequest: "secret",
    };
    for (const [schemaName, field] of Object.entries(writeOnlySecretOf)) {
      expect(schemas?.[schemaName]?.properties?.[field]?.writeOnly).toBe(true);
    }
  });

  it("documents the four credential kinds the API actually accepts, discriminated on kind", () => {
    const create = PHASE1_OPENAPI.components?.schemas?.CreateCredentialRequest as any;
    // A single loose object would document a contract the runtime rejects: the union is
    // what the service validates, so the union is what the contract must say.
    expect(create?.oneOf?.map((entry: any) => entry.$ref)).toEqual([
      "#/components/schemas/CreateOAuth2CredentialRequest",
      "#/components/schemas/CreateHmacCredentialRequest",
      "#/components/schemas/CreateBearerCredentialRequest",
      "#/components/schemas/CreateProviderCredentialRequest",
    ]);
    const schemas = PHASE1_OPENAPI.components?.schemas as any;
    // Omitting kind means oauth2, so only the OAuth2 variant may leave it optional.
    expect(schemas?.CreateOAuth2CredentialRequest?.required).not.toContain("kind");
    expect(schemas?.CreateHmacCredentialRequest?.required).toContain("kind");
    expect(schemas?.CreateBearerCredentialRequest?.required).toContain("kind");
    // The OAuth2-only fields must not be accepted on the other kinds.
    expect(schemas?.CreateProviderCredentialRequest?.required).toContain("kind");
    for (const schemaName of ["CreateHmacCredentialRequest", "CreateBearerCredentialRequest", "CreateProviderCredentialRequest"]) {
      expect(schemas?.[schemaName]?.additionalProperties).toBe(false);
      for (const oauthField of ["tokenUrl", "clientId", "clientSecret", "scope"]) {
        expect(schemas?.[schemaName]?.properties?.[oauthField]).toBeUndefined();
      }
    }
    // The provider variant must not be able to claim a family, a verification result or a
    // capability: all three are decided by the server, and a request that could state them
    // would be stating its own authorization.
    for (const serverOwned of ["family", "verificationStatus", "verifiedAt", "capabilities", "secretVersion"]) {
      expect(schemas?.CreateProviderCredentialRequest?.properties?.[serverOwned]).toBeUndefined();
    }
    // And the server-auth variants must not be able to name a provider.
    for (const schemaName of ["CreateOAuth2CredentialRequest", "CreateHmacCredentialRequest", "CreateBearerCredentialRequest"]) {
      expect(schemas?.[schemaName]?.properties?.providerKey).toBeUndefined();
    }
  });

  it("documents OAuth2-only credential configuration as nullable rather than always present", () => {
    const credential = PHASE1_OPENAPI.components?.schemas?.Credential as any;
    // An hmac or bearer credential has no token endpoint and no client id. Documenting
    // these as plain strings would promise a value the API returns as null.
    for (const field of ["tokenUrl", "clientId", "scope"]) {
      expect(credential?.properties?.[field]?.type).toEqual(["string", "null"]);
      expect(credential?.required).toContain(field);
    }
    expect(credential?.properties?.kind?.enum).toEqual(["oauth2", "hmac", "bearer", "api_key"]);
    expect(credential?.properties?.family?.enum).toEqual(["server_auth", "provider"]);
  });

  it("documents provider-only credential fields as nullable, because server-auth has no such concept", () => {
    const credential = PHASE1_OPENAPI.components?.schemas?.Credential as any;
    // Reporting a default-shaped value for a server-auth credential -- "unverified", false --
    // would invite a client to display a verification state that does not exist for it.
    for (const field of ["providerConfig", "isDefault", "verificationStatus", "verifiedAt", "verificationCheckedAt", "verificationFailureCode"]) {
      expect(credential?.required, field).toContain(field);
      expect(credential?.properties?.[field]?.type, field).toContain("null");
    }
    expect(credential?.properties?.verificationStatus?.enum)
      .toEqual(["unverified", "verified", "failed", null]);
    // secretVersion is the one provider-shaped field that is NOT nullable: every credential
    // has one, because every credential's secret can be rotated.
    expect(credential?.properties?.secretVersion?.type).toBe("integer");
    expect(credential?.required).toContain("secretVersion");
  });

  it("never documents a provider secret as readable", () => {
    const schemas = PHASE1_OPENAPI.components?.schemas as any;
    expect(schemas?.CreateProviderCredentialRequest?.properties?.apiKey?.writeOnly).toBe(true);
    // Nothing on the response schema may carry the key back out under any name.
    const credential = schemas?.Credential;
    for (const secretish of ["apiKey", "clientSecret", "secret", "token", "signingSecret"]) {
      expect(credential?.properties?.[secretish], secretish).toBeUndefined();
    }
  });

  it("documents credential capabilities as derived read-only output, never as an input", () => {
    const credential = PHASE1_OPENAPI.components?.schemas?.Credential as any;
    expect(credential?.properties?.capabilities?.items?.enum).toEqual([
      "runtime_server_auth",
      "tool_auth",
      "provider_model",
      "provider_voice",
      "provider_transcriber",
    ]);
    // A create request able to declare its own capabilities would be declaring its own
    // authorization, so no create variant may carry the field.
    const schemas = PHASE1_OPENAPI.components?.schemas as any;
    for (const schemaName of [
      "CreateOAuth2CredentialRequest",
      "CreateHmacCredentialRequest",
      "CreateBearerCredentialRequest",
      "RotateCredentialRequest",
    ]) {
      for (const derived of ["capabilities", "family", "providerKey"]) {
        expect(schemas?.[schemaName]?.properties?.[derived]).toBeUndefined();
      }
    }
  });

  it("documents credential rotation as a secret-only replacement that keeps the credential id", () => {
    const rotate = PHASE1_OPENAPI.paths?.["/dashboard/v1/credentials/{id}/rotate"]?.post as any;
    expect(rotate).toBeDefined();
    expect(rotate?.requestBody?.content?.["application/json"]?.schema?.$ref)
      .toBe("#/components/schemas/RotateCredentialRequest");
    // Rotation must not be documented as returning anything but the safe projection.
    expect(rotate?.responses?.["200"]?.content?.["application/json"]?.schema?.$ref)
      .toBe("#/components/schemas/Credential");
    expect(rotate?.responses?.["200"]?.headers?.["Cache-Control"]).toBeDefined();
    // Another tenant's id must be documented as not-found, not forbidden: a 403 would
    // confirm the id exists somewhere.
    expect(rotate?.responses?.["404"]).toBeDefined();
    expect(rotate?.responses?.["403"]).toBeDefined();
    // Only the secret may be replaced; a rotation that could also rename or re-kind the
    // credential would make "rotate" ambiguous about what it replaced.
    const body = PHASE1_OPENAPI.components?.schemas?.RotateCredentialRequest as any;
    expect(Object.keys(body?.properties ?? {})).toEqual(["secret"]);
    expect(body?.additionalProperties).toBe(false);
  });

  it("documents the credential capability filter, including that an unknown value is rejected", () => {
    const list = PHASE1_OPENAPI.paths?.["/dashboard/v1/credentials"]?.get as any;
    const capability = (list?.parameters ?? []).find((parameter: any) => parameter.name === "capability");
    expect(capability?.in).toBe("query");
    expect(capability?.required ?? false).toBe(false);
    expect(capability?.schema?.enum).toEqual([
      "runtime_server_auth",
      "tool_auth",
      "provider_model",
      "provider_voice",
      "provider_transcriber",
    ]);
    // Documented as rejected rather than ignored: ignoring it would return everything to a
    // caller that explicitly asked to be restricted.
    expect(list?.responses?.["422"]).toBeDefined();
  });

  it("documents optimistic concurrency when clearing a stored server secret", () => {
    const operation = PHASE1_OPENAPI.paths?.["/dashboard/v1/assistants/{id}/advanced/server-url-secret"]?.delete;
    const refs = (operation?.parameters ?? []).map((parameter: any) => parameter.$ref);
    expect(refs).toContain("#/components/parameters/IfMatch");
  });

  it("documents per-user Assistant publish/restore isolation rather than a shared mutable draft", () => {
    const publish = PHASE1_OPENAPI.paths?.["/dashboard/v1/assistants/{id}/publish"]?.post as any;
    const discard = PHASE1_OPENAPI.paths?.["/dashboard/v1/assistants/{id}/draft"]?.delete as any;
    const capture = PHASE1_OPENAPI.paths?.["/dashboard/v1/assistants/{assistantId}/versions"]?.post as any;
    const publishCheckpoint = PHASE1_OPENAPI.paths?.["/dashboard/v1/assistants/{assistantId}/versions/{versionId}/publish"]?.post as any;
    const restore = PHASE1_OPENAPI.paths?.["/dashboard/v1/assistants/{assistantId}/versions/{versionId}/restore"]?.post as any;
    expect(publish?.summary).toContain("caller's per-user Assistant draft");
    expect(publish?.description).toContain("Other users' drafts remain isolated");
    expect(publish?.requestBody?.content?.["application/json"]?.schema?.$ref).toBe("#/components/schemas/PublishAssistantDraftRequest");
    expect(discard?.description).toContain("every teammate draft remain untouched");
    expect(discard?.parameters?.map((parameter: any) => parameter.$ref)).toContain("#/components/parameters/IfMatch");
    expect(capture?.description).toContain("Other users' drafts are never visible or captured");
    expect(publishCheckpoint?.description).toContain("shared/public Assistant configuration");
    expect(publishCheckpoint?.description).toContain("Per-user drafts are preserved");
    expect(restore?.description).toContain("preserves every other editor's draft");
    expect(restore?.description).toContain("encrypted server secret");
  });

  it("documents normal Publish review preconditions separately from intentional Quick Publish", () => {
    const publish = PHASE1_OPENAPI.paths?.["/dashboard/v1/assistants/{id}/publish"]?.post as any;
    const review = PHASE1_OPENAPI.paths?.["/dashboard/v1/assistants/{id}/draft/diff"]?.get as any;
    const publishInput = PHASE1_OPENAPI.components?.schemas?.PublishAssistantDraftRequest as any;
    const draftDiff = PHASE1_OPENAPI.components?.schemas?.AssistantDraftDiff as any;
    expect(publishInput?.additionalProperties).toBe(false);
    expect(publishInput?.required).toBeUndefined();
    expect(publishInput?.properties?.name?.maxLength).toBe(120);
    expect(publishInput?.properties?.description?.maxLength).toBe(4000);
    expect(publishInput?.properties?.reviewToken?.maxLength).toBe(1024);
    expect(publishInput?.properties?.reviewToken?.description).toContain("Quick Publish");
    expect(review?.responses?.["200"]?.content?.["application/json"]?.schema?.$ref).toBe("#/components/schemas/AssistantDraftDiff");
    expect(review?.responses?.["200"]?.headers?.ETag).toBeDefined();
    expect(review?.responses?.["200"]?.headers?.["Cache-Control"]?.schema?.example).toBe("private, no-store");
    expect(draftDiff?.required).toEqual(expect.arrayContaining(["baseVersion", "effectiveRevision", "hasDraft", "reviewToken", "changes", "warnings"]));
    expect(draftDiff?.properties?.baseVersion?.anyOf).toEqual(expect.arrayContaining([expect.objectContaining({ type: "null" })]));
    expect(review?.description).toContain("pending server-secret intent");
    expect(publish?.description).toContain("exact reviewed draft/current-version baseline");
    expect(publish?.responses?.["412"]?.description).toContain("review became stale");
  });

  it("documents Vapi-style Assistant View Changes and JSON Export as secret-free version-history operations", () => {
    const diff = PHASE1_OPENAPI.paths?.["/dashboard/v1/assistants/{assistantId}/versions/{versionId}/diff"]?.get as any;
    const exported = PHASE1_OPENAPI.paths?.["/dashboard/v1/assistants/{assistantId}/versions/{versionId}/export"]?.get as any;
    const change = PHASE1_OPENAPI.components?.schemas?.AssistantVersionChange as any;
    expect(diff?.summary).toContain("preceding version");
    expect(diff?.responses?.["409"]).toBeDefined();
    expect(diff?.responses?.["200"]?.content?.["application/json"]?.schema?.$ref).toBe("#/components/schemas/AssistantVersionDiff");
    expect(change?.properties?.path?.description).toContain("RFC 6901");
    expect(exported?.description).toContain("secret-free");
    expect(exported?.responses?.["200"]?.content?.["application/json"]?.schema?.$ref).toBe("#/components/schemas/AssistantVersionSnapshot");
    expect(exported?.responses?.["200"]?.headers?.["Cache-Control"]?.schema?.example).toBe("private, no-store");
  });

  it("documents Redis as part of readiness", () => {
    expect((PHASE1_OPENAPI.paths?.["/readyz"]?.get?.responses?.["200"] as any)?.description).toContain("Redis");
  });

  it("documents Tools as draft-edit then explicit-publish, with backend-owned fields excluded from PATCH", () => {
    const patch = PHASE1_OPENAPI.components?.schemas?.PatchToolRequest as any;
    const create = PHASE1_OPENAPI.components?.schemas?.CreateToolRequest as any;
    const tool = PHASE1_OPENAPI.components?.schemas?.Tool as any;
    expect(create?.additionalProperties).toBe(false);
    expect(create?.required).toEqual(["name", "apiType"]);
    expect(patch?.additionalProperties).toBe(false);
    expect(patch?.minProperties).toBe(1);
    for (const serverOwned of ["id", "apiType", "version", "draft", "createdAt"]) {
      expect(patch?.properties?.[serverOwned], serverOwned).toBeUndefined();
    }
    expect(tool?.properties?.fn?.$ref).toBe("#/components/schemas/ToolFunctionConfig");
    expect(PHASE1_OPENAPI.paths?.["/dashboard/v1/tools/{id}/publish"]?.post).toBeDefined();
  });

  it("documents tool header plaintext only at the authorized API boundary and credential ids rather than credential secrets", () => {
    const header = PHASE1_OPENAPI.components?.schemas?.ToolHttpHeader as any;
    const fn = PHASE1_OPENAPI.components?.schemas?.ToolFunctionConfig as any;
    expect(header?.properties?.value).toBeDefined();
    expect(header?.description).toContain("encrypted at rest");
    expect(fn?.properties?.credential?.description).toContain("Never a secret");
  });

  it("documents tool versions as immutable secret-free snapshots with restore-to-draft semantics", () => {
    const snapshot = PHASE1_OPENAPI.components?.schemas?.ToolVersionSnapshot as any;
    const headerSnapshot = PHASE1_OPENAPI.components?.schemas?.ToolVersionHeaderSnapshot as any;
    const versionFn = PHASE1_OPENAPI.components?.schemas?.ToolVersionFunctionConfig as any;
    const restore = PHASE1_OPENAPI.paths?.["/dashboard/v1/tools/{toolId}/versions/{versionId}/restore"]?.post as any;
    const publish = PHASE1_OPENAPI.paths?.["/dashboard/v1/tools/{id}/publish"]?.post as any;
    expect(snapshot?.properties?.headers?.items?.$ref).toBe("#/components/schemas/ToolVersionHeaderSnapshot");
    expect(headerSnapshot?.properties?.value).toBeUndefined();
    expect(headerSnapshot?.properties?.encryptedValueHash?.readOnly).toBe(true);
    expect(versionFn?.properties?.credential?.enum).toEqual(["none"]);
    expect(versionFn?.properties?.headers?.maxItems).toBe(0);
    expect(restore?.description).toContain("does not change the current published version");
    expect(publish?.requestBody?.content?.["application/json"]?.schema?.$ref).toBe("#/components/schemas/PublishToolVersionRequest");
  });

  it("documents credential deletion conflicts when an active tool still references the secret", () => {
    expect(PHASE1_OPENAPI.paths?.["/dashboard/v1/credentials/{id}"]?.delete?.responses?.["409"]).toBeDefined();
  });

  it("documents Vapi-style reusable Tool pinning and Assistant snapshot v2 semantics", () => {
    const path = PHASE1_OPENAPI.paths?.["/dashboard/v1/assistants/{assistantId}/tool-bindings"] as any;
    const binding = PHASE1_OPENAPI.components?.schemas?.AssistantToolBinding as any;
    const input = PHASE1_OPENAPI.components?.schemas?.AssistantToolBindingInput as any;
    const snapshot = PHASE1_OPENAPI.components?.schemas?.AssistantVersionSnapshot as any;
    const snapshotV2 = PHASE1_OPENAPI.components?.schemas?.AssistantVersionSnapshotV2 as any;

    expect(path?.get?.description).toContain("Latest");
    expect(path?.put?.description).toContain("does not affect live calls until the Assistant is published");
    expect(path?.put?.parameters?.map((parameter: any) => parameter.$ref)).toContain("#/components/parameters/IfMatch");
    expect(input?.properties?.versionMode?.enum).toEqual(["latest", "pinned"]);
    expect(binding?.required).toContain("resolvedVersionId");
    expect(snapshot?.oneOf).toEqual([
      { $ref: "#/components/schemas/AssistantVersionSnapshotV1" },
      { $ref: "#/components/schemas/AssistantVersionSnapshotV2" },
    ]);
    expect(snapshotV2?.allOf?.[1]?.properties?.reusableTools?.items?.$ref).toBe("#/components/schemas/AssistantReusableToolSnapshot");
  });

  it("documents Vapi-compatible public Assistant reusable Tool references without leaking dashboard storage fields", () => {
    const publicAssistant = PHASE1_OPENAPI.components?.schemas?.PublicAssistant as any;
    const publicModel = PHASE1_OPENAPI.components?.schemas?.PublicModelConfig as any;
    const publicModelPatch = PHASE1_OPENAPI.components?.schemas?.PublicModelConfigPatch as any;
    const toolRef = PHASE1_OPENAPI.components?.schemas?.PublicAssistantToolRef as any;
    const create = PHASE1_OPENAPI.paths?.["/assistant"]?.post as any;
    const patch = PHASE1_OPENAPI.paths?.["/assistant/{id}"]?.patch as any;

    expect(publicAssistant?.properties?.model?.$ref).toBe("#/components/schemas/PublicModelConfig");
    expect(publicAssistant?.required).toContain("latestVersion");
    expect(publicAssistant?.properties?.latestVersion).toMatchObject({ type: "string", nullable: true, readOnly: true });
    expect(publicModel?.properties?.toolIds).toBeDefined();
    expect(publicModel?.properties?.toolRefs?.items?.$ref).toBe("#/components/schemas/PublicAssistantToolRef");
    expect(publicModelPatch?.properties?.toolIds).toBeDefined();
    expect(publicModelPatch?.properties?.toolRefs).toBeDefined();
    expect(toolRef?.required).toEqual(["toolId"]);
    expect(toolRef?.properties?.version?.description).toContain("Omit to follow Latest");
    expect(create?.requestBody?.content?.["application/json"]?.schema?.$ref).toBe("#/components/schemas/PublicCreateAssistantRequest");
    expect(create?.responses?.["201"]?.content?.["application/json"]?.schema?.$ref).toBe("#/components/schemas/PublicAssistant");
    expect(patch?.requestBody?.content?.["application/json"]?.schema?.$ref).toBe("#/components/schemas/PublicPatchAssistantRequest");
    expect(patch?.description).toContain("Omitting both preserves");

    const dashboardAssistant = PHASE1_OPENAPI.components?.schemas?.Assistant as any;
    const dashboardModel = PHASE1_OPENAPI.components?.schemas?.ModelConfig as any;
    expect(dashboardAssistant?.properties?.model?.$ref).toBe("#/components/schemas/ModelConfig");
    expect(dashboardModel?.properties?.toolRefs).toBeUndefined();
  });

  it("documents the durable Call creation/versioning and public-vs-dashboard query contract", () => {
    const create = PHASE1_OPENAPI.paths?.["/call"]?.post as any;
    const publicList = PHASE1_OPENAPI.paths?.["/call"]?.get as any;
    const dashboardList = PHASE1_OPENAPI.paths?.["/dashboard/v1/calls"]?.get as any;
    const filterOptions = PHASE1_OPENAPI.paths?.["/dashboard/v1/logs/calls/filter-options"]?.get as any;
    const dashboardDetail = PHASE1_OPENAPI.paths?.["/dashboard/v1/calls/{id}"]?.get as any;
    const request = PHASE1_OPENAPI.components?.schemas?.CreateCallRequest as any;
    const call = PHASE1_OPENAPI.components?.schemas?.Call as any;
    const dashboardCall = PHASE1_OPENAPI.components?.schemas?.DashboardCall as any;

    expect(create?.security).toEqual([{ ApiKeyBearer: [] }]);
    expect(create?.parameters?.map((parameter: any) => parameter.$ref)).toContain("#/components/parameters/IdempotencyKey");
    expect(create?.description).toContain("assistantVersion");
    expect(create?.description).toContain("execution eligibility");
    expect(create?.responses?.["409"]).toBeDefined();
    expect(create?.responses?.["429"]).toBeDefined();
    expect(request?.description).toContain("Exactly one Call target");

    const publicParameterNames = publicList?.parameters?.map((parameter: any) => parameter.name);
    expect(publicList?.description).toContain("Assistant allowlists");
    expect(publicParameterNames).toContain("createdAtGe");
    expect(publicParameterNames).toContain("updatedAtLe");
    expect(publicParameterNames).not.toContain("cursor");
    expect(publicParameterNames).not.toContain("statuses");
    expect(publicParameterNames).not.toContain("sortBy");
    expect(publicList?.responses?.["200"]?.headers).toBeUndefined();
    expect(publicList?.responses?.["429"]).toBeDefined();
    expect(publicList?.parameters?.find((parameter: any) => parameter.name === "limit")?.schema?.maximum).toBe(1000);

    const dashboardParameterNames = dashboardList?.parameters?.map((parameter: any) => parameter.name);
    for (const name of ["assistantIds", "squadIds", "phoneNumberIds", "statuses", "types", "customerPhone", "endedReasons", "startedAtGe", "durationMin", "costMax", "sortBy", "sortDir", "cursor", "limit"]) {
      expect(dashboardParameterNames, name).toContain(name);
    }
    expect(dashboardList?.responses?.["200"]?.headers?.["X-Next-Cursor"]).toBeTruthy();
    expect(dashboardList?.responses?.["200"]?.headers?.["X-Total-Count"]).toBeTruthy();
    expect(dashboardList?.responses?.["429"]).toBeDefined();
    expect(filterOptions?.parameters?.find((parameter: any) => parameter.name === "kind")?.schema?.enum).toEqual(["assistant", "squad", "phoneNumber", "endedReason"]);
    expect(filterOptions?.responses?.["429"]).toBeDefined();
    expect(dashboardDetail?.responses?.["200"]?.content?.["application/json"]?.schema?.$ref).toBe("#/components/schemas/DashboardCall");
    expect(dashboardDetail?.responses?.["429"]).toBeDefined();

    expect(request?.properties?.assistantVersion?.pattern).toBe("^v[1-9][0-9]*$");
    expect(request?.properties?.transport?.properties?.type?.const).toBe("web");
    expect(call?.properties?.status?.enum).toEqual(["scheduled", "queued", "ringing", "in-progress", "forwarding", "ended"]);
    expect(call?.properties?.type?.enum).toEqual(["webCall", "outboundPhoneCall", "inboundPhoneCall"]);
    expect(call?.required).toContain("startedAt");
    expect(call?.properties?.startedAt?.type).toEqual(["string", "null"]);
    expect(call?.properties?.duration?.type).toEqual(["number", "null"]);
    expect(call?.properties?.subscriptionLimits?.$ref).toBe("#/components/schemas/SubscriptionLimits");
    expect(dashboardCall?.allOf?.[1]?.additionalProperties).toBeUndefined();
  });


  it("documents webhook settings including the all-vs-allowlist semantic and 422 contract", () => {
    const get = PHASE1_OPENAPI.paths?.["/dashboard/v1/organization/webhook-settings"]?.get as any;
    const patch = PHASE1_OPENAPI.paths?.["/dashboard/v1/organization/webhook-settings"]?.patch as any;
    expect(get).toBeDefined();
    expect(patch).toBeDefined();
    expect(get.security).toEqual([{ DashboardSession: [] }]);
    expect(patch.security).toEqual([{ DashboardSession: [] }]);
    // Unknown / internal event types must be a documented 422, not an undocumented 500.
    expect(patch.responses?.["422"]).toBeDefined();
    expect(patch.responses?.["403"]).toBeDefined();

    const settings = (PHASE1_OPENAPI.components?.schemas as any)?.WebhookSettings;
    expect(settings.required).toContain("subscriptionMode");
    expect(settings.required).toContain("availableEventTypes");
    expect(settings.properties.subscriptionMode.enum).toEqual(["all", "allowlist"]);
    // The empty-means-all rule is the single most misreadable part of this contract, so it
    // must be stated in the document rather than left for a client to infer.
    expect(settings.properties.subscribedEventTypes.description).toMatch(/empty means all/i);

    const request = (PHASE1_OPENAPI.components?.schemas as any)?.UpdateWebhookSettingsRequest;
    expect(request.minProperties).toBe(1);
    expect(request.additionalProperties).toBe(false);
    expect(request.properties.subscribedEventTypes.maxItems).toBe(200);
  });

  it("describes the event catalog without letting clients hardcode or see internal events", () => {
    const definition = (PHASE1_OPENAPI.components?.schemas as any)?.WebhookEventTypeDefinition;
    expect(definition.required).toEqual(["type", "domain", "label", "description"]);
    // A domain field exists precisely so clients never parse the dotted type string.
    expect(definition.properties.domain.enum).toContain("calls");
    expect(definition.description).toMatch(/internal events/i);
    // Deprecation is expressible, because a published event type is public contract.
    expect(definition.properties.deprecated).toBeDefined();
  });

  it("documents replay as an asynchronous, idempotent, non-mutating operation", () => {
    const create = PHASE1_OPENAPI.paths?.["/dashboard/v1/organization/webhook-replays"]?.post as any;
    expect(create).toBeDefined();
    expect(create.security).toEqual([{ DashboardSession: [] }]);
    // 202, never 200: the replay is accepted here and delivered later. Documenting 200
    // would tell clients the webhook already succeeded.
    expect(create.responses?.["202"]).toBeDefined();
    expect(create.responses?.["200"]).toBeUndefined();
    // A foreign identifier must document 404, not 403, so the contract itself does not
    // invite an implementation that confirms another organization's resources exist.
    expect(create.responses?.["404"]).toBeDefined();
    expect(create.responses?.["403"]).toBeDefined();
    expect(create.responses?.["409"]).toBeDefined();
    expect(create.responses?.["422"]).toBeDefined();
    expect(create.parameters?.some((parameter: any) => parameter.name === "Idempotency-Key")).toBe(true);
    // The historical-vs-current split is the whole point of the feature and must be stated.
    expect(create.description).toMatch(/current/i);
    expect(create.description).toMatch(/never modified|immutable/i);
  });

  it("describes replay state and machine-readable outcomes rather than prose", () => {
    const replay = (PHASE1_OPENAPI.components?.schemas as any)?.WebhookReplayRequest;
    expect(replay.properties.state.enum).toEqual(["pending", "processing", "succeeded", "failed", "skipped"]);
    // A skip is not an HTTP failure; the contract has to say so.
    expect(replay.properties.state.description).toMatch(/no HTTP request/i);
    expect(replay.properties.resultCode.description).toMatch(/event_not_subscribed/);
    expect(replay.required).toContain("outboxEventId");
    expect(replay.required).toContain("resultCode");

    const request = (PHASE1_OPENAPI.components?.schemas as any)?.CreateWebhookReplayRequest;
    expect(request.additionalProperties).toBe(false);
    expect(request.minProperties).toBe(1);
    expect(request.properties.outboxEventId).toBeDefined();
    expect(request.properties.sourceDeliveryId).toBeDefined();
  });

  it("exposes replay provenance on the replay listing and one-by-id route", () => {
    expect(PHASE1_OPENAPI.paths?.["/dashboard/v1/organization/webhook-replays"]?.get).toBeDefined();
    const one = PHASE1_OPENAPI.paths?.["/dashboard/v1/organization/webhook-replays/{replayId}"]?.get as any;
    expect(one).toBeDefined();
    expect(one.parameters?.[0]?.name).toBe("replayId");
    expect(one.responses?.["404"]).toBeDefined();
  });

  it("documents the Assistant platform webhook override as distinct from the Vapi runtime Server URL", () => {
    const schemas = PHASE1_OPENAPI.components?.schemas as any;
    for (const name of ["CreateAssistantRequest", "PatchAssistantRequest", "PublicCreateAssistantRequest", "PublicPatchAssistantRequest"]) {
      const field = schemas[name].properties.platformWebhookUrl;
      expect(field, `${name} must document platformWebhookUrl`).toBeDefined();
      expect(field.maxLength).toBe(2048);
      // The whole point of the separate field: it must never be confused with the reserved
      // Vapi runtime Server URL, and it must not be described as versioned/drafted config.
      expect(field.description).toMatch(/runtimeServer/);
      expect(field.description).toMatch(/not drafted or versioned|not versioned/i);
      expect(field.description).toMatch(/organization default/i);
    }

    // The runtime destination moved out of `advanced` into the Runtime Server model, so the
    // spec must no longer advertise it there -- the API rejects it now. The two destinations
    // stay on separate schemas so neither can be mistaken for the other.
    expect(schemas.AdvancedConfigPatch.properties.serverUrl).toBeUndefined();
    expect(schemas.AdvancedConfigPatch.properties.platformWebhookUrl).toBeUndefined();
    expect(schemas.AdvancedConfigPatch.properties.runtimeServer).toBeUndefined();
  });
});
