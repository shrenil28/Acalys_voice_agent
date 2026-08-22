import { readFileSync, writeFileSync } from "node:fs";

function replaceOnce(file, from, to) {
  const source = readFileSync(file, "utf8");
  if (source.includes(to)) return;
  const occurrences = source.split(from).length - 1;
  if (occurrences !== 1) throw new Error(`${file}: expected one patch anchor, found ${occurrences}`);
  writeFileSync(file, source.replace(from, to));
}

const openapi = "backend/src/openapi/phase1-openapi.ts";
const createPath = `    "/dashboard/v1/auth/create-organization": {
      post: {
        tags: ["Dashboard Auth"],
        summary: "Create an organization and atomically rotate the browser session into it",
        description: "Creates the organization and authenticated user owner membership in the same PostgreSQL transaction as successor-session creation, current-session revocation and audit persistence. The successor receives a new HttpOnly __Host- session cookie but inherits the current session's exact absolute authentication expiry; organization creation never refreshes or extends that deadline. A revoked, absolute-expired, idle-expired, disabled-account, or ownership-invalid session fails closed and leaves no partial tenant state.",
        security: dashboardSecurity,
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/CreateOrganizationRequest" } } } },
        responses: {
          "200": {
            description: "Organization created and session rotated. Set-Cookie replaces the old browser credential; the JSON response never contains raw session-token material.",
            headers: { "Set-Cookie": { description: "Rotated HttpOnly, Secure, SameSite=Lax __Host- dashboard session cookie in production.", schema: { type: "string" } } },
            content: { "application/json": { schema: { $ref: "#/components/schemas/AuthResponse" } } },
          },
          "401": errorResponse("Session missing, revoked, absolute-expired, idle-expired, account-disabled, or no longer owned by the authenticated user/organization membership"),
          "422": errorResponse("Invalid organization name or caller-supplied unknown identity fields"),
        },
      },
    },
    "/dashboard/v1/auth/switch-organization": {`;
replaceOnce(openapi, `    "/dashboard/v1/auth/switch-organization": {`, createPath);
replaceOnce(
  openapi,
  `      SwitchOrganizationRequest: { type: "object", additionalProperties: false, required: ["organizationId"], properties: { organizationId: { type: "string", minLength: 1, maxLength: 160 } } },`,
  `      CreateOrganizationRequest: { type: "object", additionalProperties: false, required: ["name"], properties: { name: { type: "string", minLength: 1, maxLength: 120, description: "Name for the new organization. User and organization ownership are always derived from the authenticated session; client-supplied identity fields are rejected." } } },\n      SwitchOrganizationRequest: { type: "object", additionalProperties: false, required: ["organizationId"], properties: { organizationId: { type: "string", minLength: 1, maxLength: 160 } } },`,
);

const contract = "backend/tests/contract/openapi.spec.ts";
replaceOnce(
  contract,
  `  "/dashboard/v1/auth/switch-organization",`,
  `  "/dashboard/v1/auth/create-organization",\n  "/dashboard/v1/auth/switch-organization",`,
);
replaceOnce(
  contract,
  `  it("documents retryable authentication throttling without changing the generic error envelope", () => {`,
  `  it("fully contracts atomic organization creation and non-extending session rotation", () => {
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

  it("documents retryable authentication throttling without changing the generic error envelope", () => {`,
);

const e2e = "frontend/tests/e2e/auth-session.spec.ts";
replaceOnce(e2e, `const BASE_URL = process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3000";`, `const BASE_URL = process.env.PLAYWRIGHT_BASE_URL ?? "https://localhost:3443";`);
let source = readFileSync(e2e, "utf8");
source = source.replaceAll(`      baseURL: BASE_URL,\n      extraHTTPHeaders:`, `      baseURL: BASE_URL,\n      ignoreHTTPSErrors: true,\n      extraHTTPHeaders:`);
source = source.replace(`  const context = await browser.newContext();`, `  const context = await browser.newContext({ ignoreHTTPSErrors: true });`);
const leakAnchor = `    expect(cookie.httpOnly).toBe(true);\n    expect(await page.evaluate(() => document.cookie)).not.toContain(cookie.name);`;
const leakReplacement = `${leakAnchor}\n    expect(readFileSync(BACKEND_LOG, "utf8")).not.toContain(cookie.value);`;
if (!source.includes(leakReplacement)) {
  if (!source.includes(leakAnchor)) throw new Error(`${e2e}: missing token-log assertion anchor`);
  source = source.replace(leakAnchor, leakReplacement);
}
writeFileSync(e2e, source);
