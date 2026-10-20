import { PHONE_NUMBER_PATHS, PHONE_NUMBER_SCHEMAS } from "./phone-number.openapi.js";
import { INDIA_MESSAGING_PATHS, INDIA_MESSAGING_SCHEMAS } from "./india-messaging.openapi.js";
import { US_MESSAGING_PATHS, US_MESSAGING_SCHEMAS } from "./us-messaging.openapi.js";
import { MESSAGING_COMPLIANCE_PATHS, MESSAGING_COMPLIANCE_SCHEMAS, MESSAGING_PATHS, MESSAGING_SCHEMAS } from "./messaging.openapi.js";
import { FILES_KB_PATHS, FILES_KB_SCHEMAS } from "./files-kb.openapi.js";
import type { OpenAPIObject } from "@nestjs/swagger";
import { TOOL_PATHS, TOOL_SCHEMAS } from "./tool.openapi.js";
import { CALL_PATHS, CALL_SCHEMAS } from "./call.openapi.js";
import { CAMPAIGN_PATHS, CAMPAIGN_SCHEMAS } from "./campaign.openapi.js";
import { STRUCTURED_OUTPUT_PATHS, STRUCTURED_OUTPUT_SCHEMAS } from "./structured-output.openapi.js";
import { SQUAD_PATHS, SQUAD_SCHEMAS } from "./squad.openapi.js";
import {
  TELEPHONY_PROVIDER_ACCOUNT_PATHS,
  TELEPHONY_PROVIDER_ACCOUNT_SCHEMAS,
} from "./telephony-provider-account.openapi.js";

const errorResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
});

const rateLimitedResponse = (description: string) => ({
  ...errorResponse(description),
  headers: {
    "Retry-After": {
      description: "Minimum number of seconds before another attempt should be made.",
      schema: { type: "integer", minimum: 1, example: 600 },
    },
  },
});

const assistantResponse = (description = "Assistant") => ({
  description,
  headers: { ETag: { description: "Strong entity revision tag used with If-Match.", schema: { type: "string", example: '"7"' } } },
  content: { "application/json": { schema: { $ref: "#/components/schemas/Assistant" } } },
});

const publicAssistantResponse = (description = "Assistant") => ({
  description,
  headers: { ETag: { description: "Strong entity revision tag used with If-Match.", schema: { type: "string", example: '"7"' } } },
  content: { "application/json": { schema: { $ref: "#/components/schemas/PublicAssistant" } } },
});

const dashboardSecurity = [{ DashboardSession: [] }];
const apiKeySecurity = [{ ApiKeyBearer: [] }];

export const PHASE1_OPENAPI: OpenAPIObject = {
  openapi: "3.1.0",
  info: {
    title: "Acalys API",
    version: "0.1.0",
    description: "Phase 1 production control-plane contract. Dashboard routes use an HttpOnly organization-scoped session cookie. Public Vapi-compatible assistant routes use scoped Bearer API keys.",
  },
  servers: [{ url: "http://localhost:4100", description: "Local development" }],
  tags: [
    { name: "Health" },
    { name: "Dashboard Auth" },
    { name: "API Keys" },
    { name: "Credentials" },
    { name: "Phone Numbers" },
    { name: "Telephony Provider Accounts" },
    { name: "Provider Catalogue" },
    { name: "Tools" },
    { name: "Tool Versions" },
    { name: "Assistant Folders" },
    { name: "Dashboard Assistants" },
    { name: "Assistant Versions" },
    { name: "Assistant Tool Bindings" },
    { name: "Public Assistants" },
    { name: "Public Squads" },
    { name: "Campaigns" },
    { name: "Dashboard Campaigns" },
    { name: "Calls" },
    { name: "Dashboard Calls" },
    { name: "Runtime Variables" },
  ],
  paths: {
    "/livez": { get: { tags: ["Health"], summary: "Liveness probe", responses: { "200": { description: "Process is alive" } } } },
    "/readyz": { get: { tags: ["Health"], summary: "Readiness probe", responses: { "200": { description: "PostgreSQL and Redis are reachable" }, "503": errorResponse("Dependency unavailable") } } },
    "/capabilities": { get: { tags: ["Health"], summary: "Runtime capability report", description: "What this deployment can actually do, as distinct from what it has code for. Capability names and blocker codes only -- never configuration values, endpoints or secrets.", responses: { "200": { description: "Capability report", content: { "application/json": { schema: { $ref: "#/components/schemas/RuntimeCapabilityReport" } } } } } } },

    "/dashboard/v1/organization/webhook-settings": {
      get: {
        tags: ["Organization Webhook Settings"], summary: "Read webhook destination and platform-event subscription",
        security: [{ DashboardSession: [] }],
        responses: {
          "200": { description: "Current settings", content: { "application/json": { schema: { $ref: "#/components/schemas/WebhookSettings" } } } },
          "403": errorResponse("Missing org:read"),
        },
      },
      patch: {
        tags: ["Organization Webhook Settings"],
        summary: "Update webhook destination and/or platform-event subscription",
        description: "Both fields are optional and independently updatable; an omitted field is left unchanged. At least one must be supplied. An empty subscribedEventTypes array means ALL customer-visible events, never none.",
        security: [{ DashboardSession: [] }],
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/UpdateWebhookSettingsRequest" } } } },
        responses: {
          "200": { description: "Updated settings", content: { "application/json": { schema: { $ref: "#/components/schemas/WebhookSettings" } } } },
          "403": errorResponse("Missing org:write"),
          "422": errorResponse("Validation failed. Returned when subscribedEventTypes names an unknown event type, an internal (non-customer-visible) event type, or when neither field is supplied. details.invalidEventTypes lists every offending entry."),
        },
      },
    },

    "/dashboard/v1/organization/webhook-replays": {
      post: {
        tags: ["Organization Webhook Settings"],
        summary: "Replay a historical webhook event",
        description:
          "Creates a NEW delivery execution of the same immutable event. The original event and all historical delivery records are never modified. The historical payload and event identity are re-sent exactly as recorded, but destination, subscription, event-catalog visibility and SSRF checks are re-evaluated against CURRENT configuration at execution time -- which is what makes the 'fix the configuration, then replay' workflow work. Accepts an Idempotency-Key so a lost response or double submission cannot create two replays.",
        security: [{ DashboardSession: [] }],
        parameters: [{
          name: "Idempotency-Key", in: "header", required: false,
          schema: { type: "string", minLength: 1, maxLength: 255 },
          description: "Collapses accidental duplicates. The same key with a different request body is a 409.",
        }],
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/CreateWebhookReplayRequest" } } } },
        responses: {
          "202": {
            description: "Replay durably accepted and queued. Delivery has NOT happened yet -- poll the replay resource for its outcome.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/WebhookReplayRequest" } } },
          },
          "403": errorResponse("Missing org:write"),
          "404": errorResponse("The event or delivery does not exist in this organization. Returned rather than 403 so the response cannot confirm a foreign resource exists."),
          "409": errorResponse("The Idempotency-Key was already used with a different request, or a concurrent request holds it."),
          "422": errorResponse("Validation failed, or the event can never be delivered. details.reasonCode is event_not_deliverable for an internal event type, or event_not_registered when this Acalys version does not recognize it."),
        },
      },
      get: {
        tags: ["Organization Webhook Settings"], summary: "List replay requests",
        security: [{ DashboardSession: [] }],
        parameters: [
          { name: "cursor", in: "query", required: false, schema: { type: "string", maxLength: 4096 } },
          { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 100, default: 20 } },
        ],
        responses: {
          "200": {
            description: "Replay requests, newest first. Keyset paginated via x-next-cursor / x-has-more.",
            content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/WebhookReplayRequest" } } } },
          },
          "400": errorResponse("Invalid pagination cursor"),
          "403": errorResponse("Missing org:read"),
        },
      },
    },
    "/dashboard/v1/organization/webhook-replays/{replayId}": {
      get: {
        tags: ["Organization Webhook Settings"], summary: "Read one replay request",
        security: [{ DashboardSession: [] }],
        parameters: [{ name: "replayId", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          "200": { description: "The replay request", content: { "application/json": { schema: { $ref: "#/components/schemas/WebhookReplayRequest" } } } },
          "403": errorResponse("Missing org:read"),
          "404": errorResponse("Not found in this organization"),
        },
      },
    },

    "/dashboard/v1/auth/signup": {
      post: {
        tags: ["Dashboard Auth"], summary: "Create owner, organization, membership and session atomically",
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/SignupRequest" } } } },
        responses: { "201": { description: "Created", content: { "application/json": { schema: { $ref: "#/components/schemas/AuthResponse" } } } }, "409": errorResponse("Email already exists"), "422": errorResponse("Validation failed"), "429": errorResponse("Signup rate limit exceeded") },
      },
    },
    "/dashboard/v1/auth/login": {
      post: {
        tags: ["Dashboard Auth"], summary: "Create dashboard session",
        description: "Protected by both per-client and distributed per-account throttles. Invalid-account and invalid-password responses are intentionally indistinguishable. Account throttling is keyed by a one-way digest of normalized email and fails closed if its coordination store is unavailable.",
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/LoginRequest" } } } },
        responses: { "200": { description: "Authenticated, OR stopped at the second factor. When the account holds one, the body is { mfaRequired: true, challengeToken, expiresAt } and NO session cookie is set: the password alone is not a session. Complete it at /dashboard/v1/auth/mfa/verify.", content: { "application/json": { schema: { oneOf: [{ $ref: "#/components/schemas/AuthResponse" }, { type: "object", additionalProperties: false, required: ["mfaRequired", "challengeToken", "expiresAt"], properties: { mfaRequired: ({ type: "boolean", const: true } as any), challengeToken: { type: "string", writeOnly: true }, expiresAt: { type: "string", format: "date-time" } } }] } } } }, "401": errorResponse("Invalid credentials"), "403": errorResponse("Account has no active organization membership"), "429": rateLimitedResponse("Login rate limit exceeded"), "503": errorResponse("Authentication throttle dependency unavailable") },
      },
    },
    "/dashboard/v1/auth/logout": {
      post: { tags: ["Dashboard Auth"], summary: "Revoke current session", responses: { "200": { description: "Logged out", content: { "application/json": { schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } } } } } } },
    },
    "/dashboard/v1/auth/logout-all": {
      post: { tags: ["Dashboard Auth"], summary: "Revoke every active browser session for the current user", security: dashboardSecurity, responses: { "200": { description: "Sessions revoked", content: { "application/json": { schema: { type: "object", required: ["ok", "revokedCount"], properties: { ok: { type: "boolean" }, revokedCount: { type: "integer", minimum: 0 } } } } } }, "401": errorResponse("Session missing or expired") } },
    },
    "/dashboard/v1/auth/session": {
      get: { tags: ["Dashboard Auth"], summary: "Get the current authenticated dashboard context", description: "Returns the live membership role, permission projection, accessible organizations and absolute/idle session expiry. Private drafts and API keys are not involved in dashboard authentication.", security: dashboardSecurity, responses: { "200": { description: "Current session", content: { "application/json": { schema: { $ref: "#/components/schemas/SessionInfo" } } } }, "401": errorResponse("Session missing, revoked, idle-expired or absolute-expired") } },
    },
    "/dashboard/v1/auth/sessions": {
      get: { tags: ["Dashboard Auth"], summary: "List the current user's active browser sessions", security: dashboardSecurity, responses: { "200": { description: "Active sessions", content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/BrowserSession" } } } } }, "401": errorResponse("Session missing or expired") } },
    },
    "/dashboard/v1/auth/sessions/{sessionId}": {
      delete: { tags: ["Dashboard Auth"], summary: "Revoke one of the current user's browser sessions", security: dashboardSecurity, parameters: [{ name: "sessionId", in: "path", required: true, schema: { type: "string", pattern: "^sess_[0-9a-hjkmnp-tv-z]{26}$" } }], responses: { "200": { description: "Session revoked", content: { "application/json": { schema: { type: "object", required: ["ok", "current"], properties: { ok: { type: "boolean" }, current: { type: "boolean" } } } } } }, "401": errorResponse("Session missing or expired"), "404": errorResponse("Session not found for current user"), "422": errorResponse("Invalid session id") } },
    },
    "/dashboard/v1/auth/verify-email": {
      post: {
        tags: ["Dashboard Auth"],
        summary: "Verify an email address with the token from its message",
        description: "Single use, expires in 24 hours, and bound to the address it was issued for. Unknown, expired, already spent and address-changed tokens all answer identically, so the route cannot be used to learn whether a token ever existed. Verifying an address that is already verified succeeds.",
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["token"], properties: { token: { type: "string", minLength: 32, maxLength: 256 } } } } } },
        responses: {
          "200": { description: "Address verified", content: { "application/json": { schema: { type: "object", required: ["ok", "alreadyVerified"], properties: { ok: { type: "boolean" }, alreadyVerified: { type: "boolean" } } } } } },
          "422": errorResponse("Verification link invalid or expired"),
        },
      },
    },
    "/dashboard/v1/auth/verify-email/resend": {
      post: {
        tags: ["Dashboard Auth"],
        summary: "Send another verification link to the address on the account",
        description: "Issuing a new link stops the previous one working, so at most one live link exists per account. An already verified account is answered the same way and no message is queued. Budgeted per hour.",
        security: dashboardSecurity,
        responses: {
          "202": { description: "Accepted", content: { "application/json": { schema: { type: "object", required: ["ok", "alreadyVerified"], properties: { ok: { type: "boolean" }, alreadyVerified: { type: "boolean" } } } } } },
          "401": errorResponse("Session missing or expired"),
          "403": errorResponse("Not a dashboard account"),
          "429": rateLimitedResponse("Verification resend budget exhausted"),
        },
      },
    },
    "/dashboard/v1/auth/mfa": {
      get: {
        tags: ["Dashboard Auth"], summary: "Whether this account holds a second factor",
        description: "Also reports whether the current organization requires one, so the dashboard can ask before a change is refused.",
        security: dashboardSecurity,
        responses: { "200": { description: "Status", content: { "application/json": { schema: { type: "object", additionalProperties: false, required: ["enrolled", "verifiedAt", "backupCodesRemaining", "organizationRequiresMfa"], properties: { enrolled: { type: "boolean" }, verifiedAt: ({ type: ["string", "null"], format: "date-time" } as any), backupCodesRemaining: { type: "integer", minimum: 0 }, organizationRequiresMfa: { type: "boolean" } } } } } }, "401": errorResponse("Session missing or expired") },
      },
    },
    "/dashboard/v1/auth/mfa/enroll": {
      post: {
        tags: ["Dashboard Auth"], summary: "Begin setting up a second factor",
        description: "Returns the shared secret ONCE, with the otpauth URI an authenticator app reads. The secret is stored encrypted and no route ever returns it again; a lost phone is recovered with a backup code. Enrolment is not finished until a code is confirmed.",
        security: dashboardSecurity,
        responses: { "200": { description: "Secret issued", content: { "application/json": { schema: { type: "object", additionalProperties: false, required: ["secret", "otpauthUri"], properties: { secret: { type: "string", writeOnly: true, description: "Base32, shown once." }, otpauthUri: { type: "string", writeOnly: true, description: "Contains the secret; render as a QR code and do not log." } } } } } }, "401": errorResponse("Session missing or expired"), "409": errorResponse("A second factor is already set up") },
      },
    },
    "/dashboard/v1/auth/mfa/enroll/confirm": {
      post: {
        tags: ["Dashboard Auth"], summary: "Finish setting up a second factor",
        description: "Proves the authenticator holds the same secret, and returns recovery codes ONCE. Without this step an account could be protected by a secret nobody scanned, and the next login would lock its owner out.",
        security: dashboardSecurity,
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["code"], properties: { code: { type: "string", minLength: 6, maxLength: 32 } } } } } },
        responses: { "200": { description: "Enrolled", content: { "application/json": { schema: { type: "object", additionalProperties: false, required: ["backupCodes"], properties: { backupCodes: { type: "array", items: { type: "string" }, writeOnly: true, description: "Shown once. Only digests are stored." } } } } } }, "401": errorResponse("Session missing or expired"), "409": errorResponse("Enrolment not started, or already finished"), "422": errorResponse("Code invalid") },
      },
    },
    "/dashboard/v1/auth/mfa/disable": {
      post: {
        tags: ["Dashboard Auth"], summary: "Remove the second factor",
        description: "Requires a current code or a recovery code: a signed-in session alone is not proof, or an unattended browser could strip the protection the account was given. A recovery code is the path for a lost phone.",
        security: dashboardSecurity,
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["code"], properties: { code: { type: "string", minLength: 6, maxLength: 32 } } } } } },
        responses: { "200": { description: "Removed", content: { "application/json": { schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } } } } }, "401": errorResponse("Session missing or expired"), "409": errorResponse("No second factor is set up"), "422": errorResponse("Code invalid") },
      },
    },
    "/dashboard/v1/auth/mfa/verify": {
      post: {
        tags: ["Dashboard Auth"], summary: "Finish a login that stopped at the second factor",
        description: "The challenge from `login` proves the password was accepted; the code proves possession. Only then does a session exist, so there is never a half-authenticated session. Attempts are counted on the challenge itself, and unknown, expired, exhausted and wrong-code answers are identical.",
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["challengeToken", "code"], properties: { challengeToken: { type: "string", minLength: 32, maxLength: 256 }, code: { type: "string", minLength: 6, maxLength: 32, description: "A time code, or a recovery code." } } } } } },
        responses: { "200": { description: "Signed in", headers: { "Set-Cookie": { description: "Session cookie, as an ordinary login sets.", schema: { type: "string" } } }, content: { "application/json": { schema: { $ref: "#/components/schemas/AuthResponse" } } } }, "401": errorResponse("Account disabled between the password and the code"), "422": errorResponse("Challenge or code invalid"), "429": rateLimitedResponse("Verification budget exhausted") },
      },
    },
    "/dashboard/v1/organization/security": {
      get: {
        tags: ["Organization Members"], summary: "Read this organization's security requirements", security: dashboardSecurity,
        responses: { "200": { description: "Requirements", content: { "application/json": { schema: { type: "object", additionalProperties: false, required: ["requireMfa"], properties: { requireMfa: { type: "boolean" } } } } } }, "401": errorResponse("Session missing or expired"), "403": errorResponse("Missing member:read") },
      },
      patch: {
        tags: ["Organization Members"], summary: "Require, or stop requiring, a second factor",
        description: "Owner-only, like ownership itself: it decides what everyone else must do to keep working. Turning it on signs nobody out — existing sessions keep reading and are refused with MFA_ENROLLMENT_REQUIRED only when they try to change something, so people are asked to enrol rather than locked out.",
        security: dashboardSecurity,
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", additionalProperties: false, required: ["requireMfa"], properties: { requireMfa: { type: "boolean" } } } } } },
        responses: { "200": { description: "Updated", content: { "application/json": { schema: { type: "object", additionalProperties: false, required: ["requireMfa"], properties: { requireMfa: { type: "boolean" } } } } } }, "401": errorResponse("Session missing or expired"), "403": errorResponse("Missing member:write, or not an owner"), "404": errorResponse("Organization not found") },
      },
    },
    "/dashboard/v1/organization/members": {
      get: {
        tags: ["Organization Members"], summary: "List the people in this organization", security: dashboardSecurity,
        responses: { "200": { description: "Members", content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/OrganizationMember" } } } } }, "401": errorResponse("Session missing or expired"), "403": errorResponse("Missing member:read") },
      },
    },
    "/dashboard/v1/organization/members/{userId}": {
      patch: {
        tags: ["Organization Members"], summary: "Change a member's role",
        description: "Only an owner may grant or withdraw ownership; an admin manages every other role. An organization must keep at least one owner, so the last one cannot be demoted.",
        security: dashboardSecurity,
        parameters: [{ name: "userId", in: "path", required: true, schema: { type: "string" } }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["role"], properties: { role: { $ref: "#/components/schemas/OrgRole" } } } } } },
        responses: { "200": { description: "Role changed", content: { "application/json": { schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } } } } }, "401": errorResponse("Session missing or expired"), "403": errorResponse("Missing member:write, or ownership requires an owner"), "404": errorResponse("Not a member of this organization"), "409": errorResponse("An organization must keep at least one owner") },
      },
      delete: {
        tags: ["Organization Members"], summary: "Remove a member from this organization",
        description: "The sessions that member holds IN this organization end with the membership, enforced by the database: auth_sessions references organization_memberships on (org_id, user_id) with ON DELETE CASCADE. Access ends immediately rather than when the cookie expires, and their other organizations are untouched. The last owner cannot be removed.",
        security: dashboardSecurity,
        parameters: [{ name: "userId", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { description: "Removed", content: { "application/json": { schema: { type: "object", required: ["ok", "endedSessions"], properties: { ok: { type: "boolean" }, endedSessions: { type: "integer", minimum: 0 } } } } } }, "401": errorResponse("Session missing or expired"), "403": errorResponse("Missing member:write, or removing an owner requires an owner"), "404": errorResponse("Not a member of this organization"), "409": errorResponse("An organization must keep at least one owner") },
      },
    },
    "/dashboard/v1/organization/invitations": {
      get: {
        tags: ["Organization Members"], summary: "List invitations for this organization", security: dashboardSecurity,
        responses: { "200": { description: "Invitations", content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/OrganizationInvitation" } } } } }, "401": errorResponse("Session missing or expired"), "403": errorResponse("Missing member:read") },
      },
      post: {
        tags: ["Organization Members"], summary: "Invite an address to this organization",
        description: "Re-inviting an address supersedes the live invitation rather than adding a second, so one inbox never holds two redeemable links. Only an owner may invite an owner. Someone who is already a member is refused.",
        security: dashboardSecurity,
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["email", "role"], properties: { email: { type: "string", format: "email", maxLength: 320 }, role: { $ref: "#/components/schemas/OrgRole" } } } } } },
        responses: { "202": { description: "Invitation queued", content: { "application/json": { schema: { type: "object", required: ["id"], properties: { id: { type: "string" } } } } } }, "401": errorResponse("Session missing or expired"), "403": errorResponse("Missing member:write, or inviting an owner requires an owner"), "409": errorResponse("Already a member"), "422": errorResponse("Validation failed"), "429": rateLimitedResponse("Invitation budget exhausted") },
      },
    },
    "/dashboard/v1/organization/invitations/{invitationId}": {
      delete: {
        tags: ["Organization Members"], summary: "Withdraw a pending invitation", security: dashboardSecurity,
        parameters: [{ name: "invitationId", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { description: "Withdrawn", content: { "application/json": { schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } } } } }, "401": errorResponse("Session missing or expired"), "403": errorResponse("Missing member:write"), "404": errorResponse("No such invitation in this organization"), "409": errorResponse("Already answered or withdrawn") },
      },
    },
    "/dashboard/v1/organization/invitations/{invitationId}/resend": {
      post: {
        tags: ["Organization Members"], summary: "Send a pending invitation again",
        description: "Issues a new token and stops the previous one working, so a lost message does not mean a lost invitation and two links never coexist.",
        security: dashboardSecurity,
        parameters: [{ name: "invitationId", in: "path", required: true, schema: { type: "string" } }],
        responses: { "202": { description: "Invitation queued", content: { "application/json": { schema: { type: "object", required: ["id"], properties: { id: { type: "string" } } } } } }, "401": errorResponse("Session missing or expired"), "403": errorResponse("Missing member:write"), "404": errorResponse("No such invitation in this organization"), "409": errorResponse("Already answered or withdrawn"), "429": rateLimitedResponse("Invitation budget exhausted") },
      },
    },
    "/dashboard/v1/invitations/accept": {
      post: {
        tags: ["Organization Members"], summary: "Accept an invitation",
        description: "Requires a session, and nothing more: the invitee is not a member yet, which is the point. Authorization is holding the token AND the address it was sent to, so forwarding the message hands over nothing. Unknown, expired, withdrawn, declined and already-accepted invitations answer identically. Joining does not move the caller's current organization; switching is its own route.",
        security: dashboardSecurity,
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["token"], properties: { token: { type: "string", minLength: 32, maxLength: 256 } } } } } },
        responses: { "200": { description: "Joined", content: { "application/json": { schema: { type: "object", required: ["ok", "organization", "role"], properties: { ok: { type: "boolean" }, organization: { $ref: "#/components/schemas/Organization" }, role: { $ref: "#/components/schemas/OrgRole" } } } } } }, "401": errorResponse("Session missing or expired"), "422": errorResponse("Invitation no longer valid, or issued for a different address") },
      },
    },
    "/dashboard/v1/invitations/decline": {
      post: {
        tags: ["Organization Members"], summary: "Decline an invitation",
        description: "Same authorization as accepting, and the same uniform refusal for anything no longer valid.",
        security: dashboardSecurity,
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["token"], properties: { token: { type: "string", minLength: 32, maxLength: 256 } } } } } },
        responses: { "200": { description: "Declined", content: { "application/json": { schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } } } } }, "401": errorResponse("Session missing or expired"), "422": errorResponse("Invitation no longer valid, or issued for a different address") },
      },
    },
    "/dashboard/v1/auth/password-reset/request": {
      post: {
        tags: ["Dashboard Auth"],
        summary: "Send a password reset link",
        description: "Always accepted, whether or not the address has an account: the response is the only signal a caller gets, so it cannot be used to discover registered addresses. Issuing a link stops any previous one working. A disabled account is never mailed. Budgeted per hour.",
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["email"], properties: { email: { type: "string", format: "email", maxLength: 320 } } } } } },
        responses: {
          "202": { description: "Accepted", content: { "application/json": { schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } } } } },
          "422": errorResponse("Validation failed"),
          "429": rateLimitedResponse("Password reset request budget exhausted"),
        },
      },
    },
    "/dashboard/v1/auth/password-reset/confirm": {
      post: {
        tags: ["Dashboard Auth"],
        summary: "Complete a password reset with the token from its message",
        description: "Single use, expires in one hour, and bound to the address it was sent to, so a link mailed before an address change cannot open the account. Unknown, expired, already used and address-changed tokens answer identically. Completing a reset revokes EVERY session for that account and clears this browser's cookie, and confirms the address, since using an emailed link proves the same control that verification proves.",
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["token", "password"], properties: { token: { type: "string", minLength: 32, maxLength: 256 }, password: { type: "string", minLength: 12, maxLength: 256, writeOnly: true } } } } } },
        responses: {
          "200": { description: "Password replaced and every session revoked", content: { "application/json": { schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } } } } },
          "422": errorResponse("Reset link invalid or expired, or the password does not meet the policy"),
          "429": rateLimitedResponse("Password reset confirmation budget exhausted"),
        },
      },
    },
    "/dashboard/v1/auth/password/change": {
      post: {
        tags: ["Dashboard Auth"],
        summary: "Change the password of the signed-in account",
        description: "Requires the current password: a session alone is a weaker proof than knowing the password, and an unattended browser must not be enough to lock the owner out. Every OTHER session is revoked, so changing the password is how an owner takes a shared or stolen account back. Allowed before the address is confirmed, because it is account security rather than product activity.",
        security: dashboardSecurity,
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["currentPassword", "newPassword"], properties: { currentPassword: { type: "string", writeOnly: true }, newPassword: { type: "string", minLength: 12, maxLength: 256, writeOnly: true } } } } } },
        responses: {
          "200": { description: "Password changed and other sessions revoked", content: { "application/json": { schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } } } } },
          "401": errorResponse("Session missing or expired"),
          "403": errorResponse("Not a dashboard account"),
          "422": errorResponse("Current password incorrect, or the new password does not meet the policy"),
        },
      },
    },
    "/dashboard/v1/auth/create-organization": {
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
    "/dashboard/v1/auth/switch-organization": {
      post: { tags: ["Dashboard Auth"], summary: "Rotate the current session into another organization membership", description: "The existing browser session is revoked and a new token is issued atomically. Session org_id is never mutated in place.", security: dashboardSecurity, requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/SwitchOrganizationRequest" } } } }, responses: { "200": { description: "Organization switched", content: { "application/json": { schema: { $ref: "#/components/schemas/AuthResponse" } } } }, "401": errorResponse("Session missing or expired"), "403": errorResponse("Not a member of requested organization"), "409": errorResponse("Organization is already active"), "422": errorResponse("Invalid organization id") } },
    },

    "/dashboard/v1/api-keys": {
      get: { tags: ["API Keys"], summary: "List organization API keys; secrets are never returned", security: dashboardSecurity, responses: { "200": { description: "API keys", content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/ApiKey" } } } } }, "403": errorResponse("Insufficient role") } },
      post: { tags: ["API Keys"], summary: "Create API key; raw token is returned exactly once", security: dashboardSecurity, requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/CreateApiKeyRequest" } } } }, responses: { "201": { description: "Created", content: { "application/json": { schema: { allOf: [{ $ref: "#/components/schemas/ApiKey" }, { type: "object", required: ["token"], properties: { token: { type: "string", example: "ak_live_abc_secret" } } }] } } } }, "422": errorResponse("Invalid scope/allowlist") } },
    },
    "/dashboard/v1/api-keys/{id}": {
      patch: { tags: ["API Keys"], summary: "Update API-key policy without rotating its secret", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }], requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/PatchApiKeyRequest" } } } }, responses: { "200": { description: "Updated", content: { "application/json": { schema: { $ref: "#/components/schemas/ApiKey" } } } }, "404": errorResponse("API key not found") } },
      delete: { tags: ["API Keys"], summary: "Revoke API key", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }], responses: { "204": { description: "Revoked" }, "404": errorResponse("API key not found") } },
    },

    "/dashboard/v1/credentials": {
      get: { tags: ["Credentials"], summary: "List active organization credentials without secret material", description: "No credential secret is ever returned. Optionally restricted to credentials able to satisfy a capability, so a picker asks the server what may authenticate something rather than fetching everything and deciding in the browser -- browser filtering would be advisory, since the server is what enforces the attachment. Eligibility is answered from indexed plain columns; nothing is decrypted to list or filter.", security: dashboardSecurity, parameters: [{ name: "capability", in: "query", required: false, schema: { type: "string", enum: ["runtime_server_auth", "tool_auth", "provider_model", "provider_voice", "provider_transcriber"] }, description: "Return only credentials carrying this capability. An unknown value is rejected with 422 rather than ignored: silently returning the full list would hand a caller everything precisely when it asked to be restricted." }], responses: { "200": { description: "Credentials", content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Credential" } } } } }, "403": errorResponse("Insufficient role"), "422": errorResponse("Unknown credential capability") } },
      post: { tags: ["Credentials"], summary: "Create an encrypted server-auth credential; secret material never round-trips", description: "Creates a server_auth credential for the reserved custom-http provider in one of three kinds: oauth2, hmac or bearer. Secret material is encrypted at rest with AES-256-GCM and is never readable through any API afterwards. family, providerKey and capabilities are assigned by Acalys and are not accepted from the caller.", security: dashboardSecurity, requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/CreateCredentialRequest" } } } }, responses: { "201": { description: "Created", content: { "application/json": { schema: { $ref: "#/components/schemas/Credential" } } } }, "409": errorResponse("Active credential name already exists"), "422": errorResponse("Invalid credential") } },
    },
    "/dashboard/v1/credentials/{id}": {
      delete: { tags: ["Credentials"], summary: "Soft-delete an organization credential", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }], responses: { "204": { description: "Deleted" }, "404": errorResponse("Credential not found in caller organization"), "409": errorResponse("Credential is still referenced by an active tool") } },
    },
    "/dashboard/v1/credentials/{id}/rotate": {
      post: { tags: ["Credentials"], summary: "Replace a credential's secret material", description: "Replaces the secret only; identity, kind and OAuth2 endpoint configuration are unchanged. The row is locked for the duration, so two concurrent rotations serialize rather than interleaving into a state whose ciphertext, IV and tag come from different encryptions -- which would be undecryptable rather than merely stale. Attachments continue to reference the same credential id, so nothing needs re-pointing after a rotation. Another organization's credential id returns 404 rather than 403, so the response cannot be used to probe which credential ids exist elsewhere.", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }], requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/RotateCredentialRequest" } } } }, responses: { "200": { description: "Rotated", headers: { "Cache-Control": { description: "Always no-store.", schema: { type: "string" } } }, content: { "application/json": { schema: { $ref: "#/components/schemas/Credential" } } } }, "403": errorResponse("Insufficient role"), "404": errorResponse("Credential not found in caller organization"), "422": errorResponse("Invalid rotation request") } },
    },
    "/dashboard/v1/credentials/{id}/verify": {
      post: { tags: ["Credentials"], summary: "Re-check a provider credential against its provider", description: "Makes an authenticated, read-only request to the provider's own API with the stored key and records the result. Requires credential:write rather than credential:read: it sends the customer's key over the network and mutates stored verification state, so it reads like a read and is not one. Only PROVIDER credentials can be verified -- a server-auth credential authenticates to the customer's own server, which Acalys must not probe uninvited (409). An authoritative rejection here marks the credential failed rather than deleting it, since the customer may be about to fix it at the provider. If the secret is rotated while the probe is in flight the result is discarded with 409 rather than attaching the old key's verdict to the new key.", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }], responses: { "200": { description: "Verification recorded. The status may be verified, failed, or unverified with a failure code when the provider could not be reached.", headers: { "Cache-Control": { description: "Always no-store.", schema: { type: "string" } } }, content: { "application/json": { schema: { $ref: "#/components/schemas/Credential" } } } }, "403": errorResponse("Insufficient role"), "404": errorResponse("Credential not found in caller organization"), "409": errorResponse("Credential is not a provider credential, or its secret changed during verification"), "503": errorResponse("Provider verification is not configured on this deployment") } },
    },
    "/dashboard/v1/credentials/{id}/default": {
      post: { tags: ["Credentials"], summary: "Make this the default credential for its provider", description: "The credential a Call uses when nothing names one explicitly. At most one per organization per provider holds it, enforced by a partial unique index rather than by service code, so the question 'which key does this Call use?' can never have two answers. Demotion of the incumbent and promotion of this one happen in one transaction, so no window exists in which the provider has no default. Idempotent. Only provider credentials have a default: a server-auth credential is chosen by explicit reference, never implicitly (409).", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }], responses: { "200": { description: "Default set", content: { "application/json": { schema: { $ref: "#/components/schemas/Credential" } } } }, "403": errorResponse("Insufficient role"), "404": errorResponse("Credential not found in caller organization"), "409": errorResponse("Credential is not a provider credential") } },
    },
    "/dashboard/v1/catalog/providers": {
      get: { tags: ["Provider Catalogue"], summary: "List enabled stable provider families", description: "This endpoint lists stable provider families and capabilities only. The models, languages and voices each provider offers are served by /dashboard/v1/catalog/models.", security: dashboardSecurity, parameters: [{ name: "kind", in: "query", schema: { type: "string", enum: ["transcriber", "model", "voice", "phone", "cloud", "observability"] } }], responses: { "200": { description: "Provider catalogue", content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/ProviderCatalogEntry" } } } } }, "422": errorResponse("Invalid provider kind") } },
    },
    "/dashboard/v1/catalog/models": {
      get: {
        tags: ["Provider Catalogue"],
        summary: "List the models, languages and voices each provider offers",
        description: "One entry per enabled model, transcriber or voice provider, in provider-catalogue order. Lists are code-owned, so every organization sees the same catalogue; a provider an operator disables in the provider catalogue disappears here too, without a deploy. `acceptsUnlisted` says whether a value outside the list is accepted (a fine-tuned model, a cloned voice). A provider with no authoritative lists is served with `source: none` and a reason rather than with invented lists.",
        security: dashboardSecurity,
        parameters: [
          { name: "kind", in: "query", required: false, schema: { type: "string", enum: ["model", "transcriber", "voice"] } },
          { name: "provider", in: "query", required: false, schema: { type: "string", minLength: 1, maxLength: 64, pattern: "^[a-z0-9][a-z0-9-]*$" }, description: "A provider key. An unknown but well-formed key returns an empty list." },
        ],
        responses: {
          "200": { description: "Model catalogue", content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/ModelCatalogEntry" } } } } },
          "401": errorResponse("No session"),
          "403": errorResponse("Missing catalog:read"),
          "422": errorResponse("Unknown kind, malformed provider, or an unknown query parameter"),
        },
      },
    },

    "/dashboard/v1/variables/catalog": {
      get: {
        tags: ["Runtime Variables"],
        summary: "List built-in runtime variable metadata",
        description: "The authoritative catalogue of platform-supplied Liquid variables the runtime resolves from real call data. It is metadata only -- paths, labels and classification -- and never carries a live call's variable values. The dashboard prompt editor reads this so its suggestions cannot drift from what the runtime actually supplies.",
        security: dashboardSecurity,
        responses: {
          "200": { description: "Built-in variable catalogue", content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/RuntimeVariableCatalogEntry" } } } } },
          "403": errorResponse("Missing assistant:read"),
        },
      },
    },

    "/dashboard/v1/assistant-folders": {
      get: { tags: ["Assistant Folders"], summary: "List organization folders with assistant counts", security: dashboardSecurity, responses: { "200": { description: "Folders", content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/AssistantFolder" } } } } } } },
      post: { tags: ["Assistant Folders"], summary: "Create folder", security: dashboardSecurity, requestBody: { required: true, content: { "application/json": { schema: { type: "object", additionalProperties: false, required: ["name"], properties: { name: { type: "string", minLength: 1, maxLength: 80 } } } } } }, responses: { "201": { description: "Created", content: { "application/json": { schema: { $ref: "#/components/schemas/AssistantFolder" } } } }, "409": errorResponse("Case-insensitive active folder name already exists") } },
    },
    "/dashboard/v1/assistant-folders/order": {
      put: { tags: ["Assistant Folders"], summary: "Replace active folder order", security: dashboardSecurity, requestBody: { required: true, content: { "application/json": { schema: { type: "object", additionalProperties: false, required: ["folderIds"], properties: { folderIds: { type: "array", uniqueItems: true, items: { type: "string" } } } } } } }, responses: { "200": { description: "Order saved" }, "422": errorResponse("List must contain every active folder exactly once") } },
    },
    "/dashboard/v1/assistant-folders/{id}": {
      patch: { tags: ["Assistant Folders"], summary: "Rename folder", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", additionalProperties: false, required: ["name"], properties: { name: { type: "string", minLength: 1, maxLength: 80 } } } } } }, responses: { "200": { description: "Renamed", content: { "application/json": { schema: { $ref: "#/components/schemas/AssistantFolder" } } } }, "409": errorResponse("Name already exists") } },
      delete: { tags: ["Assistant Folders"], summary: "Delete folder and atomically move its assistants to root", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }], responses: { "204": { description: "Folder deleted; assistants preserved" }, "404": errorResponse("Folder not found") } },
    },

    "/dashboard/v1/assistants": {
      get: {
        tags: ["Dashboard Assistants"], summary: "List organization assistants", security: dashboardSecurity,
        parameters: [{ $ref: "#/components/parameters/Limit" }, { $ref: "#/components/parameters/Cursor" }, { name: "search", in: "query", schema: { type: "string", maxLength: 200 } }, { name: "folderId", in: "query", description: "Folder id or literal root", schema: { type: "string" } }],
        responses: { "200": { description: "Assistants", headers: { "X-Next-Cursor": { schema: { type: "string" } }, "X-Has-More": { schema: { type: "string", enum: ["true", "false"] } }, "X-Total-Count": { description: "Total matching assistants before cursor pagination", schema: { type: "integer", minimum: 0 } } }, content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Assistant" } } } } }, "401": errorResponse("Not authenticated") },
      },
      post: {
        tags: ["Dashboard Assistants"], summary: "Create assistant using server-owned defaults and identifiers", security: dashboardSecurity,
        parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }], requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/CreateAssistantRequest" } } } },
        responses: { "201": assistantResponse("Created"), "409": errorResponse("Idempotency conflict"), "422": errorResponse("Validation failed") },
      },
    },
    "/dashboard/v1/assistants/import/vapi/preview": {
      post: {
        tags: ["Dashboard Assistants"], summary: "Preview converting a Vapi Assistant", security: dashboardSecurity,
        description: "Always succeeds for any source: returns the Acalys Assistant the source converts to, a report entry for every field (converted, defaulted, omitted, secret not imported, unresolved reference, unknown field, invalid value), and the blocking and acknowledgeable paths. Secret values are never returned.",
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/VapiImportPreviewRequest" } } } },
        responses: { "200": { description: "Conversion preview", content: { "application/json": { schema: { $ref: "#/components/schemas/VapiImportPreview" } } } }, "401": errorResponse("Not authenticated") },
      },
    },
    "/dashboard/v1/assistants/import/vapi": {
      post: {
        tags: ["Dashboard Assistants"], summary: "Import a Vapi Assistant", security: dashboardSecurity,
        description: "Converts the source again server-side. Refused with IMPORT_BLOCKED while any field blocks, and with IMPORT_ACKNOWLEDGEMENT_REQUIRED unless acknowledgedOmissions is exactly the set of acknowledgeable paths. Creates the Assistant through the ordinary create path; secrets are never imported.",
        parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/VapiImportApplyRequest" } } } },
        responses: {
          "201": { description: "Imported", headers: { ETag: { schema: { type: "string" } }, Location: { schema: { type: "string" } } }, content: { "application/json": { schema: { $ref: "#/components/schemas/VapiImportApplied" } } } },
          "409": errorResponse("Idempotency conflict"),
          "422": errorResponse("IMPORT_BLOCKED, IMPORT_ACKNOWLEDGEMENT_REQUIRED, or the converted Assistant failed validation"),
        },
      },
    },
    "/dashboard/v1/assistants/{id}": {
      get: { tags: ["Dashboard Assistants"], summary: "Get assistant", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }], responses: { "200": assistantResponse(), "404": errorResponse("Not found in caller organization") } },
      patch: { tags: ["Dashboard Assistants"], summary: "Partial assistant update with nested merge semantics", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }, { $ref: "#/components/parameters/IfMatch" }], requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/PatchAssistantRequest" } } } }, responses: { "200": assistantResponse("Updated"), "412": errorResponse("Revision mismatch"), "422": errorResponse("Merged state invalid") } },
      delete: { tags: ["Dashboard Assistants"], summary: "Soft-delete assistant", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }, { $ref: "#/components/parameters/IfMatch" }], responses: { "204": { description: "Deleted" }, "412": errorResponse("Revision mismatch") } },
    },
    "/dashboard/v1/assistants/{id}/model": { patch: { tags: ["Dashboard Assistants"], summary: "Partial model configuration update", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }, { $ref: "#/components/parameters/IfMatch" }], requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/ModelConfigPatch" } } } }, responses: { "200": assistantResponse("Updated") } } },
    "/dashboard/v1/assistants/{id}/voice": { patch: { tags: ["Dashboard Assistants"], summary: "Partial voice configuration update", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }, { $ref: "#/components/parameters/IfMatch" }], requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/VoiceConfigPatch" } } } }, responses: { "200": assistantResponse("Updated") } } },
    "/dashboard/v1/assistants/{id}/transcriber": { patch: { tags: ["Dashboard Assistants"], summary: "Partial transcriber configuration update", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }, { $ref: "#/components/parameters/IfMatch" }], requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/TranscriberConfigPatch" } } } }, responses: { "200": assistantResponse("Updated") } } },
    "/dashboard/v1/assistants/{id}/analysis": { patch: { tags: ["Dashboard Assistants"], summary: "Partial analysis configuration update", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }, { $ref: "#/components/parameters/IfMatch" }], requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/AnalysisConfigPatch" } } } }, responses: { "200": assistantResponse("Updated") } } },
    "/dashboard/v1/assistants/{id}/advanced": { patch: { tags: ["Dashboard Assistants"], summary: "Partial advanced configuration update. Empty serverUrlSecret preserves the stored secret; a non-empty value replaces it.", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }, { $ref: "#/components/parameters/IfMatch" }], requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/AdvancedConfigPatch" } } } }, responses: { "200": assistantResponse("Updated") } } },
    "/dashboard/v1/assistants/{id}/advanced/server-url-secret": { delete: { tags: ["Dashboard Assistants"], summary: "Explicitly clear encrypted server URL secret", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }, { $ref: "#/components/parameters/IfMatch" }], responses: { "200": assistantResponse("Secret cleared") } } },
    "/dashboard/v1/assistants/order": {
      put: { tags: ["Assistants"], summary: "Reorder every Assistant in one folder", description: "Sets display order for the whole folder in one transaction. The complete ordering is sent rather than a sequence of single moves, so a dropped request cannot leave the list half-reordered. Scoped to a folder because position is only meaningful within one. The set must match the folder's active Assistants exactly: an omitted Assistant would keep a stale position and collide with the new ones. An id from another folder or organization is rejected with the same message as an unknown one, so the response cannot be used to probe which Assistants exist elsewhere.", security: dashboardSecurity, requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/ReorderAssistantsRequest" } } } }, responses: { "200": { description: "Reordered", content: { "application/json": { schema: { type: "object", additionalProperties: false, required: ["ok"], properties: { ok: { type: "boolean" } } } } } }, "403": errorResponse("Insufficient role"), "404": errorResponse("Folder not found in caller organization"), "422": errorResponse("Ordering does not match the folder's active Assistants") } },
    },
    "/dashboard/v1/assistants/{id}/duplicate": { post: { tags: ["Dashboard Assistants"], summary: "Duplicate assistant into the same folder with new resource/tool identifiers", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }, { $ref: "#/components/parameters/IdempotencyKey" }], responses: { "201": assistantResponse("Duplicate created"), "409": errorResponse("Idempotency conflict") } } },
    "/dashboard/v1/assistants/{id}/move": { post: { tags: ["Dashboard Assistants"], summary: "Move/reorder assistant in server-owned folder ordering", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", additionalProperties: false, required: ["folderId"], properties: { folderId: { type: "string", nullable: true }, beforeAssistantId: { type: "string", nullable: true, default: null } } } } } }, responses: { "200": assistantResponse("Moved"), "422": errorResponse("Invalid destination ordering target") } } },
    "/dashboard/v1/assistants/{id}/publish": { post: { tags: ["Assistant Versions"], summary: "Atomically publish only the caller's per-user Assistant draft", description: "If the caller has a draft, Publish snapshots/materializes only that draft, creates the next immutable current version, applies only that draft's pending server-secret intent, and consumes only that caller's draft. Other users' drafts remain isolated. Normal Publish first loads /draft/diff and sends its opaque reviewToken plus the returned ETag so the exact reviewed draft/current-version baseline is enforced at commit time. Omitting reviewToken is intentional Quick Publish. Optional name/description are written atomically to the new immutable version. A Publish that would change nothing is a retry-safe no-op: it returns the already-current version with createdVersion false and consumes the caller draft. That requires the effective bytes to equal the CURRENT published version, no pending server-secret intent, and no pending Runtime Server header-value change -- the last two are applied only by publishing and are not visible in snapshot bytes.", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }, { $ref: "#/components/parameters/IfMatch" }], requestBody: { required: false, content: { "application/json": { schema: { $ref: "#/components/schemas/PublishAssistantDraftRequest" } } } }, responses: { "200": { description: "Caller draft published, or no-op when publishing would not change the current published version.", headers: { ETag: { schema: { type: "string" } } }, content: { "application/json": { schema: { type: "object", required: ["version", "assistant", "createdVersion"], properties: { version: { $ref: "#/components/schemas/AssistantVersionDetail" }, assistant: { $ref: "#/components/schemas/Assistant" }, createdVersion: { type: "boolean" } } } } } }, "412": errorResponse("Caller revision mismatch or normal-Publish review became stale because the draft, pending secret intent, or current published baseline changed"), "422": errorResponse("Invalid publish metadata") } } },
    "/dashboard/v1/assistants/{id}/draft/diff": { get: { tags: ["Assistant Versions"], summary: "Review the caller's Assistant draft against the current published version before normal Publish", description: "Returns a deterministic structural diff and an opaque reviewToken bound to the exact caller draft identity/revision, current published-version pointer, secret-free snapshot hash, and pending server-secret intent. Operational secret bytes are never returned; secret add/replace/remove effects use redacted markers. Send both this token and the response ETag to normal Publish. Quick Publish intentionally skips this review precondition.", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }], responses: { "200": { description: "Current publish review", headers: { ETag: { description: "Exact effective Assistant revision reviewed. Reuse this value as If-Match when publishing.", schema: { type: "string", example: "\"7\"" } }, "Cache-Control": { schema: { type: "string", example: "private, no-store" } } }, content: { "application/json": { schema: { $ref: "#/components/schemas/AssistantDraftDiff" } } } }, "404": errorResponse("Assistant not found in caller organization") } } },
    "/dashboard/v1/assistants/{id}/draft": { delete: { tags: ["Assistant Versions"], summary: "Discard only the caller's unpublished Assistant draft", description: "Deletes only the signed-in user's draft and its draft-only child state/secret intent. The live published Assistant and every teammate draft remain untouched. If the caller has no draft this is a retry-safe no-op.", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }, { $ref: "#/components/parameters/IfMatch" }], responses: { "200": assistantResponse("Caller draft discarded; shared current Assistant returned"), "404": errorResponse("Assistant not found in caller organization"), "412": errorResponse("Caller Assistant draft/materialized revision mismatch") } } },
    "/dashboard/v1/assistants/{assistantId}/tool-bindings": {
      get: {
        tags: ["Assistant Tool Bindings"],
        summary: "List the caller's effective reusable Tool bindings for an Assistant",
        description: "Returns the signed-in user's per-user draft bindings when that draft has frozen/edited Tool selections; otherwise returns the shared published bindings. Latest resolves to the Tool's current published version at read/runtime time. Pinned resolves to the selected immutable Tool version.",
        security: dashboardSecurity,
        parameters: [{ $ref: "#/components/parameters/AssistantId" }],
        responses: {
          "200": {
            description: "Effective reusable Tool bindings",
            headers: { ETag: { description: "Assistant effective revision. Send in If-Match when replacing bindings.", schema: { type: "string", example: "\"7\"" } } },
            content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/AssistantToolBinding" } } } },
          },
          "404": errorResponse("Assistant not found in caller organization"),
        },
      },
      put: {
        tags: ["Assistant Tool Bindings"],
        summary: "Replace the caller's reusable Tool selections in the Assistant draft",
        description: "Autosaves only the signed-in user's Assistant draft. This does not affect live calls until the Assistant is published. A binding may follow Latest or pin one published Tool version. The full ordered set is replaced atomically and dependency rows are locked to make Tool deletion/attachment races deterministic.",
        security: dashboardSecurity,
        parameters: [{ $ref: "#/components/parameters/AssistantId" }, { $ref: "#/components/parameters/IfMatch" }],
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/ReplaceAssistantToolBindingsRequest" } } } },
        responses: {
          "200": {
            description: "Draft Tool selections saved",
            headers: { ETag: { description: "Updated Assistant draft revision.", schema: { type: "string" } } },
            content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/AssistantToolBinding" } } } },
          },
          "404": errorResponse("Assistant or Tool not found in caller organization"),
          "409": errorResponse("Tool is unpublished or pinned Tool version does not belong to the Tool"),
          "412": errorResponse("Assistant effective revision mismatch"),
          "422": errorResponse("Invalid or duplicate Tool binding"),
        },
      },
    },

    "/dashboard/v1/assistants/{assistantId}/versions": {
      get: { tags: ["Assistant Versions"], summary: "List immutable assistant versions", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/AssistantId" }], responses: { "200": { description: "Version history", content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/AssistantVersionSummary" } } } } }, "404": errorResponse("Assistant not found in caller organization") } },
      post: { tags: ["Assistant Versions"], summary: "Capture the caller's effective per-user Assistant state as an immutable checkpoint", description: "When the signed-in user has a draft, the checkpoint contains that user's effective draft only. Other users' drafts are never visible or captured. Operational serverUrlSecret material is excluded from snapshots.", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/AssistantId" }], requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/CreateAssistantVersionRequest" } } } }, responses: { "201": { description: "Immutable version checkpoint captured", content: { "application/json": { schema: { $ref: "#/components/schemas/AssistantVersionDetail" } } } }, "404": errorResponse("Assistant not found") } },
    },
    "/dashboard/v1/assistants/{assistantId}/versions/{versionId}": {
      get: { tags: ["Assistant Versions"], summary: "Get and integrity-check an immutable assistant version", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/AssistantId" }, { $ref: "#/components/parameters/VersionId" }], responses: { "200": { description: "Version detail", content: { "application/json": { schema: { $ref: "#/components/schemas/AssistantVersionDetail" } } } }, "404": errorResponse("Assistant/version not found") } },
      patch: { tags: ["Assistant Versions"], summary: "Edit only human-readable version metadata", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/AssistantId" }, { $ref: "#/components/parameters/VersionId" }], requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/PatchAssistantVersionRequest" } } } }, responses: { "200": { description: "Metadata updated; snapshot remains immutable", content: { "application/json": { schema: { $ref: "#/components/schemas/AssistantVersionDetail" } } } }, "404": errorResponse("Assistant/version not found") } },
    },
    "/dashboard/v1/assistants/{assistantId}/versions/{versionId}/diff": {
      get: { tags: ["Assistant Versions"], summary: "Compare an Assistant version with the immediately preceding version", description: "Returns a deterministic structural diff using RFC 6901 JSON Pointer paths. Storage-only schemaVersion is excluded. When either snapshot is legacy v1, reusable Tool selections are omitted with an explicit warning because v1 did not record that dimension.", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/AssistantId" }, { $ref: "#/components/parameters/VersionId" }], responses: { "200": { description: "Version changes", content: { "application/json": { schema: { $ref: "#/components/schemas/AssistantVersionDiff" } } } }, "404": errorResponse("Assistant/version not found in caller organization"), "409": errorResponse("First version has no predecessor to compare") } },
    },
    "/dashboard/v1/assistants/{assistantId}/versions/{versionId}/export": {
      get: { tags: ["Assistant Versions"], summary: "Export an immutable Assistant version as JSON", description: "Downloads the exact integrity-checked, secret-free Assistant version snapshot. Operational serverUrlSecret material is never stored in or exported from version history.", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/AssistantId" }, { $ref: "#/components/parameters/VersionId" }], responses: { "200": { description: "JSON version download", headers: { "Content-Disposition": { schema: { type: "string" } }, "Cache-Control": { schema: { type: "string", example: "private, no-store" } }, "X-Content-Type-Options": { schema: { type: "string", example: "nosniff" } } }, content: { "application/json": { schema: { $ref: "#/components/schemas/AssistantVersionSnapshot" } } } }, "404": errorResponse("Assistant/version not found in caller organization") } },
    },
    "/dashboard/v1/assistants/{assistantId}/versions/{versionId}/publish": {
      post: { tags: ["Assistant Versions"], summary: "Materialize an existing immutable checkpoint as the shared live Assistant without consuming user drafts", description: "The selected snapshot becomes the shared/public Assistant configuration and published pointer. Per-user drafts are preserved and continue to overlay dashboard reads; operational encrypted secrets and folder placement are not versioned and remain unchanged. Re-publishing the already-current snapshot is a no-op only when the shared materialized bytes already match it.", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/AssistantId" }, { $ref: "#/components/parameters/VersionId" }, { $ref: "#/components/parameters/IfMatch" }], responses: { "200": { description: "Captured version materialized and selected as current; caller draft, if any, remains intact.", headers: { ETag: { schema: { type: "string" } } }, content: { "application/json": { schema: { type: "object", required: ["version", "assistant"], properties: { version: { $ref: "#/components/schemas/AssistantVersionDetail" }, assistant: { $ref: "#/components/schemas/Assistant" } } } } } }, "412": errorResponse("Caller Assistant draft/materialized revision mismatch") } },
    },
    "/dashboard/v1/assistants/{assistantId}/versions/{versionId}/restore": {
      post: { tags: ["Assistant Versions"], summary: "Restore historical Assistant configuration by immediately creating a new immutable current version", description: "Historical restore discards only the caller's per-user draft, preserves every other editor's draft, shared folder placement, and the already-materialized encrypted server secret, then creates the next immutable current version. Restoring Current with no divergence is a no-op; restoring Current while the caller has a divergent draft explicitly discards only that caller's draft.", security: dashboardSecurity, parameters: [{ $ref: "#/components/parameters/AssistantId" }, { $ref: "#/components/parameters/VersionId" }, { $ref: "#/components/parameters/IfMatch" }], responses: { "200": assistantResponse("Historical configuration restored as a new current version; inline tool identities are regenerated and other users' drafts survive."), "412": errorResponse("Caller Assistant draft/materialized revision mismatch") } },
    },

    ...TOOL_PATHS,
    ...CALL_PATHS,
    ...CAMPAIGN_PATHS,
    ...STRUCTURED_OUTPUT_PATHS,
    ...SQUAD_PATHS,
    ...PHONE_NUMBER_PATHS,
    ...MESSAGING_PATHS,
    ...MESSAGING_COMPLIANCE_PATHS,
    ...US_MESSAGING_PATHS,
    ...INDIA_MESSAGING_PATHS,
    ...TELEPHONY_PROVIDER_ACCOUNT_PATHS,
    ...FILES_KB_PATHS,

    /**
     * Carrier ingress. Documented because the application serves it, NOT because a customer
     * calls it: the only legitimate caller is a carrier Acalys configured, and it authenticates
     * with a carrier signature rather than an Acalys session.
     */
    /**
     * Held to the SAME signature standard as the voice webhook, and for a sharper reason: this
     * is the only endpoint that can write `answered`. Unauthenticated, anyone could forge a
     * connected call and walk past the state machine the voice path exists to protect.
     */
    "/carrier/twilio/refer/{phoneNumberId}": {
      post: {
        tags: ["Telephony"],
        summary: "Twilio REFER instruction",
        description:
          "Twilio asks, through the `<Sip referUrl>` Acalys answers inbound calls with, what to do "
          + "with a SIP REFER that the call's media leg sent: a transferCall Tool handing the caller "
          + "to a destination.\n\n"
          + "Authenticated like the other carrier routes, over the exact bytes received, and "
          + "recorded once in the carrier event ledger. A dial instruction is returned only when "
          + "Acalys committed a transfer for this very call, is sending the REFER now, and the "
          + "reported target is exactly that transfer's destination. Otherwise there is no TwiML: "
          + "Twilio declines the REFER and the caller stays on the call.",
        parameters: [{
          name: "phoneNumberId", in: "path", required: true,
          schema: { type: "string" },
          description: "The registration Acalys wrote into the carrier's configuration.",
        }],
        requestBody: {
          required: true,
          content: {
            "application/x-www-form-urlencoded": {
              schema: {
                type: "object",
                properties: {
                  CallSid: { type: "string" },
                  ParentCallSid: { type: "string" },
                  AccountSid: { type: "string" },
                  ReferTransferTarget: { type: "string", description: "The REFER's target, matched against the committed transfer; never trusted on its own." },
                },
                required: ["CallSid", "AccountSid", "ReferTransferTarget"],
              },
            },
          },
        },
        responses: {
          "200": { description: "TwiML that dials the committed transfer's destination.", content: { "text/xml": { schema: { type: "string" } } } },
          "403": { description: "Not proven to come from the owning carrier account, or not a REFER Acalys asked for." },
          "503": { description: "Acalys could not verify or decide." },
        },
      },
    },

    "/carrier/telnyx/events/{applicationId}": {
      post: {
        tags: ["Telephony"],
        summary: "Telnyx Call Control events",
        description:
          "Every event of the Telnyx Call Control application Acalys owns in a customer's account. "
          + "Telnyx sends them all to this one URL.\n\n"
          + "The path names the application, which names exactly one carrier account. The body "
          + "is verified as the exact bytes received: `telnyx-timestamp|body` must carry that "
          + "account's Ed25519 signature (`telnyx-signature-ed25519`), with the timestamp within "
          + "300 seconds of receipt. The event must also name this application. Anything else is "
          + "refused with 403 before anything is written.\n\n"
          + "An incoming `call.initiated` for a number registered on this account is admitted, and "
          + "`answer_requested` is committed with the call's frozen room. Then Telnyx is commanded "
          + "to connect the call to that room, or to reject it. Every command carries a "
          + "`command_id`, so a redelivered event, or the recovery sweep re-sending it, reaches the "
          + "call once. `call.bridged` and `call.hangup` settle the call like Twilio's status "
          + "callbacks. Events are recorded once in the carrier event ledger, keyed by the signed "
          + "event id, with redacted facts only.\n\n"
          + "Answers 200 once authenticated, whatever the command's fate. Telnyx does not retry a "
          + "failed delivery, so recovery is Acalys' own. Genuine events Acalys does not act on "
          + "(legs it placed, progress events) are acknowledged and not recorded.",
        parameters: [{
          name: "applicationId", in: "path", required: true,
          schema: { type: "string", pattern: "^[a-z0-9_]{1,64}$" },
          description: "The application Acalys created in the carrier account and named as its events URL.",
        }, {
          name: "telnyx-signature-ed25519", in: "header", required: true, schema: { type: "string" },
        }, {
          name: "telnyx-timestamp", in: "header", required: true, schema: { type: "string", pattern: "^[0-9]+$" },
        }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  data: {
                    type: "object",
                    properties: {
                      record_type: { type: "string", enum: ["event"] },
                      id: { type: "string", description: "Signed event id; the ledger identity." },
                      event_type: { type: "string", description: "`call.initiated`, `call.bridged`, `call.answered` and `call.hangup` are acted on." },
                      occurred_at: { type: "string", format: "date-time" },
                      payload: { type: "object", additionalProperties: true },
                    },
                    required: ["record_type", "id", "event_type", "payload"],
                  },
                },
                required: ["data"],
              },
            },
          },
        },
        responses: {
          "200": { description: "Authenticated and handled, or authenticated and deliberately ignored." },
          "403": { description: "Not proven to come from the account that owns this application, or not about this application." },
          "503": { description: "Acalys could not verify or record the event." },
        },
      },
    },

    "/carrier/plivo/events/{applicationId}/answer": {
      post: {
        tags: ["Telephony"],
        summary: "Plivo answer URL",
        description:
          "Plivo asks what to do with an inbound call to a number routed to the application Acalys owns. "
          + "The request is verified with Plivo's V3 signature before anything is written: HMAC-SHA256, with the "
          + "account's Auth Token as key, over this route's canonical URL, `?`, every POST parameter sorted by name "
          + "as name+value, then `.` and the nonce. The dialled number must be a registration on the application's "
          + "account.\n\n"
          + "An admitted call commits `answer_requested` and its frozen room first. Plivo XML then dials that room "
          + "as a SIP `<User>` with digest credentials, and the `<Dial>` reports the leg to the dial callback. A "
          + "refusal is `<Hangup reason=\"rejected|busy\"/>`. When Acalys cannot decide, the response is 503 with "
          + "no XML.",
        parameters: [{
          name: "applicationId", in: "path", required: true, schema: { type: "string", pattern: "^[a-z0-9_]{1,64}$" },
          description: "The Plivo application Acalys created in the carrier account and named in its URLs.",
        }, {
          name: "X-Plivo-Signature-V3", in: "header", required: true, schema: { type: "string" },
        }, {
          name: "X-Plivo-Signature-V3-Nonce", in: "header", required: true, schema: { type: "string" },
        }],
        requestBody: { required: true, content: { "application/x-www-form-urlencoded": { schema: { type: "object", additionalProperties: { type: "string" } } } } },
        responses: {
          "200": { description: "Plivo XML: a dial to the call's room, or a refusal.", content: { "application/xml": { schema: { type: "string" } } } },
          "403": { description: "Not proven to come from the account that owns this application." },
          "503": { description: "Acalys could not verify or decide." },
        },
      },
    },

    "/carrier/plivo/events/{applicationId}/hangup": {
      post: {
        tags: ["Telephony"],
        summary: "Plivo hangup URL",
        description:
          "Plivo reports that a call on the application ended. Verified like the answer URL. The call is settled "
          + "by what it billed: a completed call that billed time connected, one that billed nothing never did. "
          + "Recorded once in the carrier event ledger, keyed by a digest of the signed content. Always 200 once "
          + "authenticated.",
        parameters: [{
          name: "applicationId", in: "path", required: true, schema: { type: "string", pattern: "^[a-z0-9_]{1,64}$" },
          description: "The Plivo application Acalys created in the carrier account and named in its URLs.",
        }, {
          name: "X-Plivo-Signature-V3", in: "header", required: true, schema: { type: "string" },
        }, {
          name: "X-Plivo-Signature-V3-Nonce", in: "header", required: true, schema: { type: "string" },
        }],
        requestBody: { required: true, content: { "application/x-www-form-urlencoded": { schema: { type: "object", additionalProperties: { type: "string" } } } } },
        responses: {
          "200": { description: "Authenticated and reconciled, whether or not it changed anything." },
          "403": { description: "Not proven to come from the account that owns this application." },
          "503": { description: "Acalys could not verify or reconcile." },
        },
      },
    },

    "/carrier/plivo/events/{applicationId}/dial": {
      post: {
        tags: ["Telephony"],
        summary: "Plivo dial callback",
        description:
          "Plivo reports progress of the leg Acalys dialled into LiveKit for an inbound call. `DialAction=answer` "
          + "settles the caller's call as answered. A leg that ends without ever being answered settles it as "
          + "never connected. Verified like the answer URL; always 200 once authenticated.",
        parameters: [{
          name: "applicationId", in: "path", required: true, schema: { type: "string", pattern: "^[a-z0-9_]{1,64}$" },
          description: "The Plivo application Acalys created in the carrier account and named in its URLs.",
        }, {
          name: "X-Plivo-Signature-V3", in: "header", required: true, schema: { type: "string" },
        }, {
          name: "X-Plivo-Signature-V3-Nonce", in: "header", required: true, schema: { type: "string" },
        }],
        requestBody: { required: true, content: { "application/x-www-form-urlencoded": { schema: { type: "object", additionalProperties: { type: "string" } } } } },
        responses: {
          "200": { description: "Authenticated and reconciled." },
          "403": { description: "Not proven to come from the account that owns this application." },
          "503": { description: "Acalys could not verify or reconcile." },
        },
      },
    },

    "/carrier/vobiz/events/{applicationId}/answer": {
      post: {
        tags: ["Telephony"],
        summary: "Vobiz answer URL",
        description:
          "Vobiz asks what to do with an inbound call to a number attached to the application Acalys owns. "
          + "Vobiz's V3 signature is HMAC-SHA256, keyed by the account's Auth Token, over this route's canonical URL, "
          + "`.`, and the nonce -- it does not cover the form. So the nonce is single-use (bound to the first request "
          + "that carried it; the same nonce with a different request is refused), and the call the form names must be "
          + "live on the account, inbound, to and from the numbers claimed, per Vobiz's own API, before anything is "
          + "decided. Vobiz sends signatures only once callback credentials are configured in its console; an unsigned "
          + "request is refused.\n\n"
          + "An admitted call commits `answer_requested` and its frozen room first. Vobiz XML then dials that room as a "
          + "SIP `<User>` with no credentials -- LiveKit admits it through a trunk that trusts Vobiz's published "
          + "signalling addresses, and the call is answered only while that trunk is ready. A refusal is "
          + "`<Hangup reason=\"rejected|busy\"/>`. When Acalys cannot confirm or decide, the response is 503 with no XML.",
        parameters: [{
          name: "applicationId", in: "path", required: true, schema: { type: "string", pattern: "^[a-z0-9_]{1,64}$" },
          description: "The Vobiz application Acalys created in the carrier account and named in its URLs.",
        }, {
          name: "X-Vobiz-Signature-V3", in: "header", required: true, schema: { type: "string" },
        }, {
          name: "X-Vobiz-Signature-V3-Nonce", in: "header", required: true, schema: { type: "string" },
        }],
        requestBody: { required: true, content: { "application/x-www-form-urlencoded": { schema: { type: "object", additionalProperties: { type: "string" } } } } },
        responses: {
          "200": { description: "Vobiz XML: a dial to the call's room, or a refusal.", content: { "application/xml": { schema: { type: "string" } } } },
          "403": { description: "Not proven to come from the account that owns this application, or not confirmed by its API." },
          "503": { description: "Acalys could not verify, confirm or decide." },
        },
      },
    },

    "/carrier/vobiz/events/{applicationId}/hangup": {
      post: {
        tags: ["Telephony"],
        summary: "Vobiz hangup URL",
        description:
          "Vobiz reports that a call on the application ended. Verified like the answer URL, and accepted only once "
          + "Vobiz's API no longer reports the call live; until then the response is 503 and Vobiz retries. Duration "
          + "and price are read afterwards from the call's record, never from the form.",
        parameters: [{
          name: "applicationId", in: "path", required: true, schema: { type: "string", pattern: "^[a-z0-9_]{1,64}$" },
          description: "The Vobiz application Acalys created in the carrier account and named in its URLs.",
        }, {
          name: "X-Vobiz-Signature-V3", in: "header", required: true, schema: { type: "string" },
        }, {
          name: "X-Vobiz-Signature-V3-Nonce", in: "header", required: true, schema: { type: "string" },
        }],
        requestBody: { required: true, content: { "application/x-www-form-urlencoded": { schema: { type: "object", additionalProperties: { type: "string" } } } } },
        responses: {
          "200": { description: "Authenticated and reconciled, whether or not it changed anything." },
          "403": { description: "Not proven to come from the account that owns this application." },
          "503": { description: "Acalys could not verify, confirm or reconcile." },
        },
      },
    },

    "/carrier/vobiz/events/{applicationId}/dial": {
      post: {
        tags: ["Telephony"],
        summary: "Vobiz dial callback",
        description:
          "Vobiz reports the leg Acalys dialled into LiveKit for an inbound call. `DialAnswer` or `DialConnected` "
          + "settles the caller's call as answered; a `DialHangup` whose cause means the leg never connected settles it "
          + "as never connected. Verified like the answer URL; always 200 once authenticated.",
        parameters: [{
          name: "applicationId", in: "path", required: true, schema: { type: "string", pattern: "^[a-z0-9_]{1,64}$" },
          description: "The Vobiz application Acalys created in the carrier account and named in its URLs.",
        }, {
          name: "X-Vobiz-Signature-V3", in: "header", required: true, schema: { type: "string" },
        }, {
          name: "X-Vobiz-Signature-V3-Nonce", in: "header", required: true, schema: { type: "string" },
        }],
        requestBody: { required: true, content: { "application/x-www-form-urlencoded": { schema: { type: "object", additionalProperties: { type: "string" } } } } },
        responses: {
          "200": { description: "Authenticated and reconciled." },
          "403": { description: "Not proven to come from the account that owns this application." },
          "503": { description: "Acalys could not verify or reconcile." },
        },
      },
    },

    "/carrier/cloudonix/events/{applicationId}/answer": {
      post: {
        tags: ["Telephony"],
        summary: "Cloudonix voice application URL",
        description:
          "Cloudonix fetches CXML for an inbound call to a DNID bound to the voice application Acalys owns on the "
          + "customer's domain. Cloudonix signs nothing, so the request is believed only once Cloudonix's own session "
          + "record, read with the account's API key, confirms the `Session` it names: on this domain, executing this "
          + "application, live, inbound, and to and from the numbers claimed. Only then is a decision committed or a room "
          + "address released.\n\n"
          + "An admitted call commits `answer_requested` and its frozen room first; the CXML then dials that room as a "
          + "`<Sip>` address with the binding's digest credential, reporting the leg to the dial URL. A refusal is "
          + "`<Reject reason=\"rejected|busy\"/>`; a deferral, or a request Acalys cannot confirm right now, is "
          + "`<Reject reason=\"congestion\"/>`.",
        parameters: [{
          name: "applicationId", in: "path", required: true, schema: { type: "string", pattern: "^[a-z0-9_]{1,64}$" },
          description: "The Cloudonix voice application Acalys created on the domain and named in its URL.",
        }],
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { type: "object", additionalProperties: true } },
            "application/x-www-form-urlencoded": { schema: { type: "object", additionalProperties: { type: "string" } } },
          },
        },
        responses: {
          "200": { description: "CXML: the answer, a refusal or a congestion reject." },
          "403": { description: "Not confirmed by Cloudonix as a session executing this application." },
        },
      },
    },

    "/carrier/cloudonix/events/{applicationId}/dial": {
      post: {
        tags: ["Telephony"],
        summary: "Cloudonix dial action",
        description:
          "Cloudonix reports the leg Acalys dialled into LiveKit once it ends. `DialCallStatus` `completed` settles the "
          + "caller's call as answered and ended; `busy`, `no-answer`, `canceled` or `failed` settles it as never "
          + "connected. Confirmed like the application URL; answered with `<Hangup/>`.",
        parameters: [{
          name: "applicationId", in: "path", required: true, schema: { type: "string", pattern: "^[a-z0-9_]{1,64}$" },
          description: "The Cloudonix voice application Acalys created on the domain and named in its URL.",
        }],
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { type: "object", additionalProperties: true } },
            "application/x-www-form-urlencoded": { schema: { type: "object", additionalProperties: { type: "string" } } },
          },
        },
        responses: {
          "200": { description: "Confirmed and reconciled." },
          "403": { description: "Not confirmed by Cloudonix as a session executing this application." },
          "503": { description: "Acalys could not confirm or reconcile." },
        },
      },
    },

    "/carrier/vonage/events/{applicationId}/answer": {
      post: {
        tags: ["Telephony"],
        summary: "Vonage voice application answer URL",
        description:
          "Vonage asks for an NCCO for an inbound call to a number linked to the Voice application Acalys owns in the "
          + "customer's account. Every request carries a JWT in `Authorization: Bearer`, signed HS256 with the account's "
          + "signature secret; its `payload_hash` must equal the SHA-256 of the exact body, `iss` must be `Vonage`, "
          + "`api_key` the account's, and `iat` recent. Only then is a decision committed or a room address released.\n\n"
          + "An admitted call commits `answer_requested` and its frozen room first; the NCCO then `connect`s to that room "
          + "as a SIP endpoint, reporting the leg to the dial URL. NCCO cannot present a SIP credential, so LiveKit trusts "
          + "Vonage's signalling ranges for that leg. Vonage drops a call it gets no NCCO for: a refusal is `403`, and a "
          + "deferral (or a trunk not ready) is `503`, which Vonage retries.",
        parameters: [{
          name: "applicationId", in: "path", required: true, schema: { type: "string", pattern: "^[a-z0-9_]{1,64}$" },
          description: "The Vonage Voice application Acalys created in the account and named in its URL.",
        }],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", additionalProperties: true } } },
        },
        responses: {
          "200": { description: "An NCCO connecting the call to its frozen room." },
          "403": { description: "Not signed by Vonage for this account and body, or a refused call." },
          "503": { description: "Acalys cannot decide right now; Vonage retries." },
        },
      },
    },

    "/carrier/vonage/events/{applicationId}/event": {
      post: {
        tags: ["Telephony"],
        summary: "Vonage voice application event URL",
        description:
          "Vonage reports the caller's leg. Authenticated like the answer URL. Only `completed` is acted on: it ends "
          + "the caller's call, recording whether it ran (a positive duration). Other statuses are acknowledged.",
        parameters: [{
          name: "applicationId", in: "path", required: true, schema: { type: "string", pattern: "^[a-z0-9_]{1,64}$" },
          description: "The Vonage Voice application Acalys created in the account and named in its URL.",
        }],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", additionalProperties: true } } },
        },
        responses: {
          "200": { description: "Authenticated and reconciled, or acknowledged." },
          "403": { description: "Not signed by Vonage for this account and body." },
          "503": { description: "Acalys could not reconcile; Vonage retries." },
        },
      },
    },

    "/carrier/vonage/events/{applicationId}/dial": {
      post: {
        tags: ["Telephony"],
        summary: "Vonage connect-leg event URL",
        description:
          "Vonage reports the leg Acalys' NCCO connected into LiveKit. `answered` (or `completed` with a positive "
          + "duration) settles the caller's call as answered; `unanswered`, `timeout`, `busy`, `cancelled`, `rejected` "
          + "or `failed` settles it as never connected. Authenticated like the answer URL.",
        parameters: [{
          name: "applicationId", in: "path", required: true, schema: { type: "string", pattern: "^[a-z0-9_]{1,64}$" },
          description: "The Vonage Voice application Acalys created in the account and named in its URL.",
        }],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", additionalProperties: true } } },
        },
        responses: {
          "200": { description: "Authenticated and reconciled, or acknowledged." },
          "403": { description: "Not signed by Vonage for this account and body." },
          "503": { description: "Acalys could not reconcile; Vonage retries." },
        },
      },
    },

    "/carrier/twilio/status/{phoneNumberId}": {
      post: {
        tags: ["Telephony"],
        summary: "Twilio status callback",
        description:
          "Called by Twilio as a call's status changes. Settles whether the carrier actually "
          + "connected the call we asked it to answer.\n\n"
          + "Reconciliation is monotonic: a callback proposes a settlement and is applied only "
          + "if it moves the admission forward from `answer_requested`. Duplicate and "
          + "out-of-order callbacks are therefore no-ops by construction.\n\n"
          + "After signature and account-ownership verification, provider fields are converted "
          + "to the versioned carrier lifecycle contract; raw provider parameters do not enter "
          + "the reconciliation service.\n\n"
          + "The signature is verified over the exact bytes received: a body with a repeated "
          + "parameter, invalid form encoding, more than 200 parameters or more than 64 KiB is "
          + "refused with 403 before anything is written. An authenticated callback is recorded "
          + "once in the carrier event ledger, keyed by a digest of the signed content, with "
          + "redacted facts only (status, duration, SIP response code, answered-by) and never a "
          + "phone number. A redelivery is counted and not applied again, and a callback whose "
          + "`SequenceNumber` is below one already applied for the same call is recorded as "
          + "stale and changes nothing.\n\n"
          + "Always answers 204 once authenticated. A carrier is reporting, not asking, and "
          + "reporting whether the callback changed anything would leak the call's state.",
        parameters: [{
          name: "phoneNumberId", in: "path", required: true,
          schema: { type: "string" },
          description: "The registration Acalys wrote into the carrier's webhook configuration.",
        }],
        requestBody: {
          required: true,
          content: {
            "application/x-www-form-urlencoded": {
              schema: {
                type: "object",
                properties: {
                  CallSid: { type: "string", description: "Identifies which admission this settles." },
                  CallStatus: { type: "string", description: "`in-progress` and `completed` with a non-zero duration are evidence the call connected; `busy`, `no-answer`, `failed` and `canceled` are evidence it did not. Anything else is not authoritative and changes nothing." },
                  CallDuration: { type: "string", pattern: "^[0-9]+$", description: "Whole seconds. A `completed` call of zero seconds never connected; malformed or absent duration is inconclusive." },
                  AccountSid: { type: "string" },
                  To: { type: "string" },
                },
                required: ["CallSid"],
              },
            },
          },
        },
        responses: {
          "204": { description: "The callback was authenticated and reconciled, whether or not it changed anything." },
          "403": { description: "The request could not be proven to come from the carrier account that owns this registration." },
          "503": { description: "Acalys could not verify or reconcile." },
        },
      },
    },

    "/carrier/twilio/voice/{phoneNumberId}": {
      post: {
        tags: ["Telephony"],
        summary: "Twilio inbound voice webhook",
        description:
          "Called by Twilio when a call arrives on a registered number. Authenticated by "
          + "`X-Twilio-Signature` over the canonical public URL and the complete form body -- "
          + "never by a session. The registration is identified by the path so credential "
          + "resolution never depends on a field the caller controls.\n\n"
          + "Only a versioned normalized inbound-call event crosses the provider adapter; "
          + "unknown carrier fields remain signature-covered but are not forwarded internally.\n\n"
          + "The signature is verified over the exact bytes received, and a body a carrier "
          + "would never sign (a repeated parameter, invalid encoding, oversized) is refused. "
          + "An authenticated delivery is recorded once in the carrier event ledger without the "
          + "caller's or callee's number; a carrier retry is counted there and answered from the "
          + "admission the first delivery committed.\n\n"
          + "The response is a call-control instruction: a refusal returns TwiML whose only "
          + "element is `<Reject>`, so the call is never answered and never billed. A 503 "
          + "carries no TwiML at all, because an Acalys-side failure is not an instruction.",
        parameters: [{
          name: "phoneNumberId", in: "path", required: true,
          schema: { type: "string" },
          description: "The registration Acalys wrote into the carrier's webhook configuration.",
        }],
        requestBody: {
          required: true,
          content: {
            "application/x-www-form-urlencoded": {
              schema: {
                type: "object",
                description: "Twilio's voice webhook parameters. Every parameter is covered by the signature, including ones this deployment does not read.",
                properties: {
                  CallSid: { type: "string", description: "The carrier's call identity, and the idempotency key for the resulting Acalys Call." },
                  AccountSid: { type: "string" },
                  To: { type: "string" },
                  From: { type: "string" },
                },
                required: ["CallSid", "To"],
              },
            },
          },
        },
        responses: {
          "200": {
            description: "A call-control instruction: either an answer, or TwiML whose only element is `<Reject>`.",
            content: { "text/xml": { schema: { type: "string" } } },
          },
          "403": {
            description: "The request could not be proven to come from the carrier account that owns this registration. Identical for an unknown registration, so the endpoint reveals nothing about which numbers exist.",
            content: { "text/plain": { schema: { type: "string" } } },
          },
          "503": {
            description: "Acalys could not decide. No call-control instruction is returned, and the carrier applies the retry policy configured on the number.",
            content: { "text/plain": { schema: { type: "string" } } },
          },
        },
      },
    },

    "/assistant/{id}/draft": {
      post: {
        tags: ["Public Assistants"],
        summary: "Create a private draft of an Assistant",
        description:
          "Opens an editable draft over a published Assistant. The draft is private to the caller and is never what the runtime executes -- resolution always reads the published version. At most one draft may exist per Assistant per user, so a second attempt returns 409 naming the existing draft rather than silently discarding either set of edits.",
        security: dashboardSecurity,
        parameters: [{ $ref: "#/components/parameters/ResourceId" }],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/CreatePublicAssistantDraftRequest" } } },
        },
        responses: {
          "201": {
            description: "Draft created",
            headers: { ETag: { description: "Strong revision tag for the draft.", schema: { type: "string", example: '"1"' } } },
            content: { "application/json": { schema: { $ref: "#/components/schemas/PublicAssistant" } } },
          },
          "401": errorResponse("Session or API key missing or invalid"),
          "403": errorResponse("Missing assistant:write, or the API key is not allowed this Assistant"),
          "404": errorResponse("No such Assistant in the caller organization"),
          "409": {
            description: "A draft already exists for this Assistant and user",
            content: { "application/json": { schema: { $ref: "#/components/schemas/AssistantDraftConflict" } } },
          },
          "422": errorResponse("Validation failed"),
        },
      },
    },

    "/dashboard/v1/organization/webhook-settings/rotate-secret": {
      post: {
        tags: ["Organization Webhook Settings"],
        summary: "Rotate the webhook signing secret",
        description:
          "Generates a new signing secret and returns it EXACTLY ONCE. It is stored encrypted at rest and is never returned by GET settings, never written to audit metadata, and never logged -- so a caller that does not record this response cannot recover the value and must rotate again.",
        security: dashboardSecurity,
        responses: {
          "200": {
            description: "The new signing secret, disclosed once",
            headers: { "Cache-Control": { description: "Always no-store.", schema: { type: "string", example: "no-store" } } },
            content: { "application/json": { schema: { $ref: "#/components/schemas/RotatedSigningSecret" } } },
          },
          "401": errorResponse("Dashboard session missing or expired"),
          "403": errorResponse("Missing org:write"),
        },
      },
    },

    "/dashboard/v1/organization/webhook-deliveries": {
      get: {
        tags: ["Organization Webhook Settings"],
        summary: "List webhook delivery attempts",
        description:
          "Append-only history, one row per attempt, newest first. Payload bodies are deliberately not stored or returned. Keyset-paginated via `x-next-cursor`.",
        security: dashboardSecurity,
        parameters: [
          { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 100 } },
          { name: "cursor", in: "query", required: false, schema: { type: "string" } },
        ],
        responses: {
          "200": {
            description: "Delivery attempts",
            headers: {
              "x-next-cursor": { description: "Cursor for the next page; absent on the last page.", schema: { type: "string" } },
              "x-has-more": { schema: { type: "string", enum: ["true", "false"] } },
              "x-total-count": { schema: { type: "string" } },
            },
            content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/WebhookDelivery" } } } },
          },
          "401": errorResponse("Dashboard session missing or expired"),
          "403": errorResponse("Missing org:read"),
          "422": errorResponse("Invalid query parameters"),
        },
      },
    },

    "/assistant/import/vapi/preview": {
      post: {
        tags: ["Public Assistants"], summary: "Preview converting a Vapi Assistant", security: apiKeySecurity,
        description: "The dashboard preview on the public API. Assistant-restricted keys are refused, as on Assistant create.",
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/VapiImportPreviewRequest" } } } },
        responses: { "200": { description: "Conversion preview", content: { "application/json": { schema: { $ref: "#/components/schemas/VapiImportPreview" } } } }, "401": errorResponse("Invalid/revoked API key"), "403": errorResponse("Assistant-restricted keys cannot import Assistants") },
      },
    },
    "/assistant/import/vapi": {
      post: {
        tags: ["Public Assistants"], summary: "Import a Vapi Assistant", security: apiKeySecurity,
        description: "The dashboard import on the public API, for scripted migrations.",
        parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/VapiImportApplyRequest" } } } },
        responses: {
          "201": { description: "Imported", headers: { ETag: { schema: { type: "string" } }, Location: { schema: { type: "string" } } }, content: { "application/json": { schema: { $ref: "#/components/schemas/VapiImportApplied" } } } },
          "401": errorResponse("Invalid/revoked API key"),
          "403": errorResponse("Assistant-restricted keys cannot import Assistants"),
          "409": errorResponse("Idempotency conflict"),
          "422": errorResponse("IMPORT_BLOCKED, IMPORT_ACKNOWLEDGEMENT_REQUIRED, or the converted Assistant failed validation"),
        },
      },
    },
    "/assistant": {
      get: { tags: ["Public Assistants"], summary: "Vapi-style list assistants", security: apiKeySecurity, parameters: [{ $ref: "#/components/parameters/Limit" }, { $ref: "#/components/parameters/Cursor" }, { name: "search", in: "query", schema: { type: "string" } }, { name: "folderId", in: "query", schema: { type: "string" } }], responses: { "200": { description: "Assistants filtered by API-key assistant allowlist", headers: { "X-Next-Cursor": { schema: { type: "string" } }, "X-Total-Count": { schema: { type: "integer", minimum: 0 } } }, content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/PublicAssistant" } } } } }, "401": errorResponse("Invalid/revoked API key") } },
      post: { tags: ["Public Assistants"], summary: "Vapi-style create assistant", description: "Accepts reusable Tool references under model.toolIds/model.toolRefs. toolIds and toolRefs without version follow Latest; toolRefs with a version label such as v3 pin that immutable Tool version. The reusable Tool selection is persisted atomically with Assistant creation.", security: apiKeySecurity, parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }], requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/PublicCreateAssistantRequest" } } } }, responses: { "201": publicAssistantResponse("Created"), "403": errorResponse("Assistant-restricted keys cannot create resources outside their allowlist"), "409": errorResponse("Referenced Tool is not published"), "422": errorResponse("Invalid or duplicate Tool reference/version") } },
    },
    "/assistant/{id}": {
      get: { tags: ["Public Assistants"], summary: "Vapi-style get assistant", security: apiKeySecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }], responses: { "200": publicAssistantResponse(), "404": errorResponse("Not found or hidden by assistant allowlist") } },
      patch: { tags: ["Public Assistants"], summary: "Vapi-style partial update assistant", description: "model.toolIds and model.toolRefs replace the reusable Tool selection only when either property is present. Omitting both preserves the current reusable Tools. An omitted toolRefs[].version means Latest; a supplied version label pins that Tool version.", security: apiKeySecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }, { $ref: "#/components/parameters/IfMatch" }], requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/PublicPatchAssistantRequest" } } } }, responses: { "200": publicAssistantResponse("Updated"), "404": errorResponse("Not found or hidden by assistant allowlist"), "409": errorResponse("Referenced Tool is not published"), "412": errorResponse("Revision mismatch"), "422": errorResponse("Invalid or duplicate Tool reference/version") } },
      delete: { tags: ["Public Assistants"], summary: "Vapi-style delete assistant", security: apiKeySecurity, parameters: [{ $ref: "#/components/parameters/ResourceId" }, { $ref: "#/components/parameters/IfMatch" }], responses: { "204": { description: "Deleted" }, "404": errorResponse("Not found or hidden by assistant allowlist") } },
    },
  },
  components: {
    securitySchemes: {
      DashboardSession: { type: "apiKey", in: "cookie", name: "acalys_session", description: "Development cookie name; production uses __Host-acalys_session." },
      ApiKeyBearer: { type: "http", scheme: "bearer", bearerFormat: "ak_live_*" },
    },
    parameters: {
      ResourceId: { name: "id", in: "path", required: true, schema: { type: "string", minLength: 1 } },
      AssistantId: { name: "assistantId", in: "path", required: true, schema: { type: "string", minLength: 1 } },
      VersionId: { name: "versionId", in: "path", required: true, schema: { type: "string", minLength: 1 } },
      Limit: { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 50 } },
      Cursor: { name: "cursor", in: "query", schema: { type: "string" } },
      IfMatch: { name: "If-Match", in: "header", required: false, description: "Revision ETag returned by point reads/writes.", schema: { type: "string", example: '"7"' } },
      IdempotencyKey: { name: "Idempotency-Key", in: "header", required: false, description: "Visible ASCII, 1-255 characters. Same key+route+organization+request replays the original resource.", schema: { type: "string", maxLength: 255 } },
    },
    schemas: {
      ...TOOL_SCHEMAS,
      ...CALL_SCHEMAS,
      ...CAMPAIGN_SCHEMAS,
      ...STRUCTURED_OUTPUT_SCHEMAS,
      ...SQUAD_SCHEMAS,
      ...PHONE_NUMBER_SCHEMAS,
      ...MESSAGING_SCHEMAS,
      ...MESSAGING_COMPLIANCE_SCHEMAS,
      ...US_MESSAGING_SCHEMAS,
      ...INDIA_MESSAGING_SCHEMAS,
      ...TELEPHONY_PROVIDER_ACCOUNT_SCHEMAS,
      ...FILES_KB_SCHEMAS,
      RuntimeVariableCatalogEntry: { type: "object", additionalProperties: false, required: ["path", "label", "description", "source", "builtIn", "callerValueRequired", "scope", "valueType", "trust", "sensitivity"], description: "One platform-supplied variable the runtime resolves itself. Because callerValueRequired is always false here, a dashboard test-call dialog must not ask an operator to supply any of these.", properties: { path: { type: "string", example: "customer.number", description: "Canonical Liquid path, case-sensitive, as written inside {{ }}." }, label: { type: "string" }, description: { type: "string" }, source: { type: "string", enum: ["built-in"] }, builtIn: ({ type: "boolean", const: true } as any), callerValueRequired: ({ type: "boolean", const: false } as any), scope: { type: "string", enum: ["call"] }, valueType: { type: "string", enum: ["string"] }, trust: { type: "string", enum: ["server"], description: "Server-derived. Model-produced and externally supplied variables never carry this classification." }, sensitivity: { type: "string", enum: ["public", "personal", "identifier"] } } },
      CreatePublicAssistantDraftRequest: {
        type: "object",
        additionalProperties: false,
        description:
          "Assistant configuration plus an optional baseVersion. `folderId` and `version` are deliberately not draft configuration: folder placement is shared workspace metadata, and version labels are server-owned.",
        properties: {
          name: { type: "string", minLength: 1, maxLength: 120 },
          baseVersion: {
            type: "string",
            maxLength: 64,
            pattern: "^v[1-9]\\d*$",
            description: "The published version this draft is based on, such as v3. Defaults to the current published version.",
          },
          transcriber: { $ref: "#/components/schemas/TranscriberConfigPatch" },
          model: { $ref: "#/components/schemas/PublicModelConfigPatch" },
          voice: { $ref: "#/components/schemas/VoiceConfigPatch" },
          tools: { type: "array", maxItems: 100, items: { $ref: "#/components/schemas/ToolConfigInput" } },
          analysis: { $ref: "#/components/schemas/AnalysisConfigPatch" },
          advanced: { $ref: "#/components/schemas/AdvancedConfigPatch" },
          runtimeServer: { $ref: "#/components/schemas/RuntimeServerConfigPatch" },
          platformWebhookUrl: { type: "string", maxLength: 2048 },
          files: { type: "array", maxItems: 500, items: { $ref: "#/components/schemas/FileBinding" } },
        },
      },
      RotatedSigningSecret: {
        type: "object",
        required: ["signingSecret"],
        additionalProperties: false,
        properties: {
          signingSecret: {
            type: "string",
            description: "The new HMAC-SHA256 signing secret. Returned only by this endpoint, only on rotation, and only once.",
          },
        },
      },
      AssistantDraftConflict: {
        type: "object",
        required: ["error", "message"],
        properties: {
          existingDraftId: { type: "string", nullable: true, description: "The draft already open for this Assistant and user." },
          error: { type: "string", example: "ASSISTANT_DRAFT_CONFLICT" },
          message: { type: "string" },
        },
      },
      WebhookDelivery: {
        type: "object",
        required: ["id", "outboxEventId", "eventId", "eventType", "attempt", "outcome", "createdAt", "isReplay"],
        properties: {
          id: { type: "string" },
          outboxEventId: { type: "string", description: "The outbox row this attempt executed." },
          eventId: {
            type: "string",
            description: "The logical event. For a replay attempt this is the ORIGINAL event, so every attempt of one event groups together however it was executed.",
          },
          eventType: { type: "string" },
          url: { type: "string", nullable: true, description: "Null when no destination was resolved at the time of the attempt." },
          attempt: { type: "integer", minimum: 1 },
          outcome: { type: "string", enum: ["delivered", "failed", "skipped"] },
          statusCode: { type: "integer", nullable: true },
          retryable: { type: "boolean", nullable: true },
          reasonCode: { type: "string", nullable: true, description: "Stable machine-readable outcome code." },
          reason: { type: "string", nullable: true, description: "Human-readable detail for reasonCode." },
          isReplay: { type: "boolean", description: "True when the attempt came from an operator-requested replay." },
          replayRequestId: { type: "string", nullable: true },
          createdAt: { type: "string", format: "date-time" },
        },
      },
      ApiError: { type: "object", required: ["error"], properties: { error: { type: "object", required: ["code", "message", "requestId", "details"], properties: { code: { type: "string" }, message: { type: "string" }, requestId: { type: "string" }, retryable: { type: "boolean", description: "True only when retrying the operation later is expected to be meaningful." }, details: { type: "object", additionalProperties: true } } } } },
      SignupRequest: { type: "object", additionalProperties: false, required: ["email", "password", "organizationName"], properties: { email: { type: "string", format: "email", maxLength: 320 }, password: { type: "string", minLength: 12, maxLength: 256, writeOnly: true }, firstName: { type: "string", maxLength: 80, default: "" }, lastName: { type: "string", maxLength: 80, default: "" }, organizationName: { type: "string", minLength: 1, maxLength: 120 } } },
      LoginRequest: { type: "object", additionalProperties: false, required: ["email", "password"], properties: { email: { type: "string", format: "email", maxLength: 320 }, password: { type: "string", minLength: 1, maxLength: 256, writeOnly: true } } },
      CreateOrganizationRequest: { type: "object", additionalProperties: false, required: ["name"], properties: { name: { type: "string", minLength: 1, maxLength: 120, description: "Name for the new organization. User and organization ownership are always derived from the authenticated session; client-supplied identity fields are rejected." } } },
      SwitchOrganizationRequest: { type: "object", additionalProperties: false, required: ["organizationId"], properties: { organizationId: { type: "string", minLength: 1, maxLength: 160 } } },
      User: { type: "object", additionalProperties: false, required: ["id", "email", "firstName", "lastName", "emailVerified"], properties: { id: { type: "string" }, email: { type: "string", format: "email" }, firstName: { type: "string" }, lastName: { type: "string" }, emailVerified: { type: "boolean", description: "Whether this person has confirmed the address they signed up with. False means they may sign in and read, and every request that changes something is refused with EMAIL_NOT_VERIFIED until they click the link (production readiness R3). Carried on the session so the dashboard can say so before an action is attempted." } } },
      Organization: { type: "object", additionalProperties: false, required: ["id", "name", "slug"], properties: { id: { type: "string" }, name: { type: "string" }, slug: { type: "string" } } },
      OrganizationMembershipSummary: { type: "object", additionalProperties: false, required: ["id", "name", "slug", "role"], properties: { id: { type: "string" }, name: { type: "string" }, slug: { type: "string" }, role: { $ref: "#/components/schemas/OrgRole" } } },
      SessionIdentity: { type: "object", additionalProperties: false, required: ["id", "expiresAt", "idleExpiresAt"], properties: { id: { type: "string", pattern: "^sess_[0-9a-hjkmnp-tv-z]{26}$" }, expiresAt: { type: "string", format: "date-time" }, idleExpiresAt: { type: "string", format: "date-time" } } },
      SessionInfo: { type: "object", additionalProperties: false, required: ["user", "organization", "role", "permissions", "organizations", "session"], properties: { user: { $ref: "#/components/schemas/User" }, organization: { $ref: "#/components/schemas/Organization" }, role: { $ref: "#/components/schemas/OrgRole" }, permissions: { type: "array", items: { type: "string" } }, organizations: { type: "array", items: { $ref: "#/components/schemas/OrganizationMembershipSummary" } }, session: { $ref: "#/components/schemas/SessionIdentity" } } },
      AuthResponse: { $ref: "#/components/schemas/SessionInfo" },
      BrowserSession: { type: "object", additionalProperties: false, required: ["id", "organization", "role", "userAgent", "createdAt", "lastSeenAt", "expiresAt", "idleExpiresAt", "current"], properties: { id: { type: "string" }, organization: { $ref: "#/components/schemas/Organization" }, role: { $ref: "#/components/schemas/OrgRole" }, userAgent: { type: "string", nullable: true }, createdAt: { type: "string", format: "date-time" }, lastSeenAt: { type: "string", format: "date-time" }, expiresAt: { type: "string", format: "date-time" }, idleExpiresAt: { type: "string", format: "date-time" }, current: { type: "boolean" } } },
      OrgRole: { type: "string", enum: ["owner", "admin", "editor", "viewer", "billing"] },
      OrganizationMember: { type: "object", additionalProperties: false, required: ["userId", "email", "firstName", "lastName", "role", "joinedAt"], properties: { userId: { type: "string" }, email: { type: "string", format: "email" }, firstName: { type: "string" }, lastName: { type: "string" }, role: { $ref: "#/components/schemas/OrgRole" }, joinedAt: { type: "string", format: "date-time" } } },
      OrganizationInvitation: { type: "object", additionalProperties: false, required: ["id", "email", "role", "state", "invitedByUserId", "expiresAt", "createdAt"], properties: { id: { type: "string" }, email: { type: "string", format: "email" }, role: { $ref: "#/components/schemas/OrgRole" }, state: { type: "string", enum: ["pending", "accepted", "declined", "revoked", "expired"], description: "Derived: an invitation past its expiry reads as expired without being rewritten." }, invitedByUserId: ({ type: ["string", "null"], description: "Null when the inviter's account has since been deleted; the invitation itself survives." } as any), expiresAt: { type: "string", format: "date-time" }, createdAt: { type: "string", format: "date-time" } } },

      ApiKey: { type: "object", required: ["id", "name", "prefix", "scopes", "allowedOrigins", "allowedAssistants", "createdAt", "updatedAt"], properties: { id: { type: "string" }, name: { type: "string" }, prefix: { type: "string" }, scopes: { type: "array", items: { type: "string" } }, allowedOrigins: { type: "array", items: { type: "string" } }, allowedAssistants: { type: "array", items: { type: "string" } }, lastUsedAt: { type: "string", format: "date-time", nullable: true }, expiresAt: { type: "string", format: "date-time", nullable: true }, revokedAt: { type: "string", format: "date-time", nullable: true }, createdAt: { type: "string", format: "date-time" }, updatedAt: { type: "string", format: "date-time" } } },
      CreateApiKeyRequest: { type: "object", additionalProperties: false, required: ["name"], properties: { name: { type: "string", minLength: 1, maxLength: 120 }, scopes: { type: "array", minItems: 1, items: { type: "string" }, default: ["assistant:read", "assistant:write"] }, allowedOrigins: { type: "array", items: { type: "string" }, default: [] }, allowedAssistants: { type: "array", items: { type: "string" }, default: [] }, expiresAt: { type: "string", format: "date-time", nullable: true } } },
      PatchApiKeyRequest: { type: "object", additionalProperties: false, minProperties: 1, properties: { name: { type: "string" }, scopes: { type: "array", items: { type: "string" } }, allowedOrigins: { type: "array", items: { type: "string" } }, allowedAssistants: { type: "array", items: { type: "string" } }, expiresAt: { type: "string", format: "date-time", nullable: true } } },
      ReorderAssistantsRequest: { type: "object", additionalProperties: false, required: ["assistantIds"], properties: { folderId: ({ type: ["string", "null"], maxLength: 100, description: "The folder being reordered. Null, or omitted, is the root listing -- position is only meaningful within one folder." } as any), assistantIds: { type: "array", maxItems: 500, items: { type: "string", minLength: 1, maxLength: 100 }, description: "Every active Assistant in that folder, exactly once, in display order. A partial list is rejected rather than applied, since the omitted Assistants would keep stale positions colliding with the new ones." } } },
      Credential: { type: "object", additionalProperties: false, required: ["id", "name", "family", "providerKey", "kind", "capabilities", "encryptionEnabled", "tokenUrl", "clientId", "scope", "providerConfig", "isDefault", "verificationStatus", "verifiedAt", "verificationCheckedAt", "verificationFailureCode", "secretVersion", "hasClientSecret", "secretRotatedAt", "createdAt", "updatedAt"], properties: { id: { type: "string", example: "cred_01..." }, name: { type: "string" }, family: { type: "string", enum: ["server_auth", "provider"], description: "server_auth authenticates Acalys TO THE CUSTOMER'S server (Runtime Server, Tools). provider authenticates Acalys to a third party (OpenAI, Deepgram, ElevenLabs...). The two are never interchangeable: a provider key can never satisfy runtime_server_auth or tool_auth, and a server-auth credential can never satisfy a provider capability." }, providerKey: { type: "string", description: "The reserved synthetic value custom-http for the server_auth family; otherwise a provider_key present in the provider catalogue AND marked acceptsCredential." }, kind: { type: "string", enum: ["oauth2", "hmac", "bearer", "api_key"], description: "Authentication type. The first three are what the Server Configuration dialog collects; api_key is the provider family's only kind. The families' kinds are disjoint, enforced by database CHECK, so no credential can be both a plausible provider key and a plausible customer-server credential." }, capabilities: { type: "array", items: { type: "string", enum: ["runtime_server_auth", "tool_auth", "provider_model", "provider_voice", "provider_transcriber"] }, description: "What this credential may authenticate. DERIVED by Acalys from family+provider+kind and never accepted from a caller: a request able to declare its own capabilities would be declaring its own authorization. A provider credential's capabilities come from the kinds that provider serves, so one Deepgram key carries provider_transcriber and provider_voice together. Read-only." }, encryptionEnabled: { type: "boolean", description: "Customer-visible configuration flag from the Server Configuration dialog. It says nothing about how the secret is protected at rest, which is always AES-256-GCM regardless of this value." }, tokenUrl: ({ type: ["string", "null"], format: "uri", description: "OAuth2 only. Null for hmac and bearer, which have no token endpoint -- null rather than an empty string, which would read as configured-with-nothing." } as any), clientId: ({ type: ["string", "null"], description: "OAuth2 only. Null for hmac and bearer." } as any), scope: ({ type: ["string", "null"], description: "OAuth2 only. Null for hmac and bearer." } as any), providerConfig: ({ type: ["object", "null"], additionalProperties: { type: "string" }, description: "Non-secret provider configuration such as a region or account id. Null for server_auth, which has no such concept. Never contains secret material." } as any), isDefault: ({ type: ["boolean", "null"], description: "Whether this is the credential used when nothing names one explicitly. At most one per organization per provider. Null for server_auth, which is always chosen by explicit reference." } as any), verificationStatus: ({ type: ["string", "null"], enum: ["unverified", "verified", "failed", null], description: "verified means the provider ACCEPTED THE KEY on a read-only probe at verifiedAt. That proves AUTHENTICATION, not entitlement: a verified key is not thereby entitled to every model, voice or feature the account might later be asked for, and capability or permission failures at execution time are reported separately by the runtime. failed means the provider positively rejected the credential. unverified means no answer either way -- never checked, or checked while the provider was unreachable, rate-limited, or returned a permission failure that says nothing about the key; verificationFailureCode distinguishes these. Null for server_auth. Only an authoritative rejection refuses a write, so a provider outage never blocks onboarding and an unchecked key is never passed off as a checked one." } as any), verifiedAt: ({ type: ["string", "null"], format: "date-time", description: "When the provider last positively accepted this secret. Null unless verificationStatus is verified." } as any), verificationCheckedAt: ({ type: ["string", "null"], format: "date-time", description: "When verification was last attempted, whatever the outcome." } as any), verificationFailureCode: ({ type: ["string", "null"], description: "A bounded machine-readable reason, never an upstream response body -- a provider error page can echo the key that was just sent to it. Examples: provider_rejected_key (401), provider_permission_denied (a 403 that this provider does not document as meaning the key is invalid, so the credential is kept as unverified rather than condemned), provider_unavailable, provider_rate_limited, probe_redirected, probe_unexpected_status (our probe is wrong for that provider, not the customer's key)." } as any), secretVersion: { type: "integer", minimum: 1, description: "Advanced by exactly one on every rotation, and database-enforced against regression, against advancing without a real secret change, and against a secret change without advancing. Identifies WHICH secret an attribution record refers to. Superseded secret material is never retained: keeping it would mean a rotation performed after a compromise leaves the compromised key in the database." }, hasClientSecret: ({ type: "boolean", const: true } as any), secretRotatedAt: { type: "string", format: "date-time", description: "When the secret material was last replaced. Creation counts as the first rotation." }, createdAt: { type: "string", format: "date-time" }, updatedAt: { type: "string", format: "date-time" } } },
      CreateProviderCredentialRequest: { type: "object", additionalProperties: false, required: ["kind", "name", "providerKey", "apiKey"], description: "Creates a PROVIDER credential: one that authenticates Acalys to a third party on this organization's behalf. The key is verified against the provider's own read-only API before anything is stored -- an authoritative rejection (a 401, or a 403 from a provider that documents 403 as meaning the credential is invalid) returns 422 and stores nothing, while an unreachable provider, a rate limit, or an ambiguous permission failure stores the credential as unverified with a failure code rather than blocking onboarding on someone else's outage or condemning a key that may work perfectly for inference.", properties: { kind: ({ type: "string", const: "api_key", description: "Required, and the family decision: api_key is the provider family's only kind and is not a valid server_auth kind, so a request cannot express a credential whose family is ambiguous." } as any), name: { type: "string", minLength: 1, maxLength: 120 }, providerKey: { type: "string", minLength: 1, maxLength: 80, description: "A catalogue provider marked acceptsCredential. Anything else is 422, including a real catalogue provider that does not accept credentials -- a carrier (whose secrets live in the Phone Number domain), a platform-managed provider, or one with no verification endpoint yet.", example: "openai" }, apiKey: { type: "string", minLength: 1, maxLength: 8192, writeOnly: true, description: "The provider API key. Encrypted at rest with AES-256-GCM bound to this organization and credential id, and never returned by any endpoint." }, providerConfig: { type: "object", additionalProperties: { type: "string", maxLength: 512 }, default: {}, description: "Non-secret provider configuration, validated against the fields the provider declares in catalog/providers. A key the provider does not declare is rejected rather than stored and ignored. Every currently enabled provider declares none." }, isDefault: { type: "boolean", default: false, description: "Requested, never assumed. Making the first credential for a provider the default implicitly would mean the account a Call bills depends on creation order." } } },
      CreateOAuth2CredentialRequest: { type: "object", additionalProperties: false, required: ["name", "tokenUrl", "clientId", "clientSecret"], properties: { kind: ({ type: "string", const: "oauth2", description: "Omitting kind means oauth2: that was the only shape this endpoint ever accepted, so absence is unambiguous and every existing caller keeps working." } as any), name: { type: "string", minLength: 1, maxLength: 120 }, tokenUrl: { type: "string", format: "uri", pattern: "^https://", description: "HTTPS OAuth token endpoint; embedded URL credentials and fragments are rejected." }, clientId: { type: "string", minLength: 1, maxLength: 512 }, clientSecret: { type: "string", minLength: 1, maxLength: 8192, writeOnly: true }, scope: { type: "string", maxLength: 4000, default: "" }, encryptionEnabled: { type: "boolean", default: false } } },
      CreateHmacCredentialRequest: { type: "object", additionalProperties: false, required: ["kind", "name", "signingSecret"], properties: { kind: ({ type: "string", const: "hmac" } as any), name: { type: "string", minLength: 1, maxLength: 120 }, signingSecret: { type: "string", minLength: 1, maxLength: 8192, writeOnly: true, description: "Labelled Signing Secret in the Server Configuration dialog." }, encryptionEnabled: { type: "boolean", default: false } }, description: "HMAC collects a signing secret only. OAuth2-shaped fields are rejected rather than ignored." },
      CreateBearerCredentialRequest: { type: "object", additionalProperties: false, required: ["kind", "name", "token"], properties: { kind: ({ type: "string", const: "bearer" } as any), name: { type: "string", minLength: 1, maxLength: 120 }, token: { type: "string", minLength: 1, maxLength: 8192, writeOnly: true, description: "Labelled Token in the Server Configuration dialog." }, encryptionEnabled: { type: "boolean", default: false } }, description: "Bearer collects a token only. OAuth2-shaped fields are rejected rather than ignored." },
      CreateCredentialRequest: { oneOf: [{ $ref: "#/components/schemas/CreateOAuth2CredentialRequest" }, { $ref: "#/components/schemas/CreateHmacCredentialRequest" }, { $ref: "#/components/schemas/CreateBearerCredentialRequest" }, { $ref: "#/components/schemas/CreateProviderCredentialRequest" }], description: "Discriminated on kind. The authentication types collect genuinely different inputs, so a single shape would accept an OAuth2 token URL alongside an HMAC signing secret and leave the server to decide which half to believe. kind also decides the FAMILY: api_key creates a provider credential, and the other three create server-auth credentials for the reserved custom-http provider. Omitting kind still means oauth2." },
      RotateCredentialRequest: { type: "object", additionalProperties: false, required: ["secret"], properties: { secret: { type: "string", minLength: 1, maxLength: 8192, writeOnly: true, description: "The replacement secret material, whatever the kind labels it (Client Secret, Signing Secret or Token)." } }, description: "Rotation replaces ONLY secret material. Name, kind and OAuth2 endpoint configuration are metadata changes; folding them in would make rotate ambiguous about what it replaced." },
      ProviderCatalogEntry: { type: "object", additionalProperties: false, required: ["id", "kind", "key", "name", "capabilities", "acceptsCredential", "credentialFields", "executable", "selectable", "phoneNumberCapabilities"], properties: { id: { type: "string" }, kind: { type: "string", enum: ["transcriber", "model", "voice", "phone", "cloud", "observability"] }, key: { type: "string" }, name: { type: "string" }, capabilities: { type: "object", additionalProperties: true, description: "Free-form display metadata. Non-authoritative -- never make an authorization decision from it." }, acceptsCredential: { type: "boolean", description: "Whether an organization credential may name this provider. Read from the column the database actually enforces on insert, so a client cannot be offered a connect flow the database will refuse. A provider is enabled only once a documented, authenticated, side-effect-free verification endpoint exists for it." }, credentialFields: { type: "array", items: { $ref: "#/components/schemas/ProviderCredentialField" }, description: "The fields a credential for this provider collects, so a client can render a connect form without a per-provider special case. Empty when the provider accepts no credential." }, executable: { type: "boolean", description: "Whether THIS deployment's adapters can actually run a Call using this provider as this kind. Previously known only to the runtime and never reported, so a customer could configure a catalogued provider and first learn at Call admission that it cannot execute." }, selectable: { type: "boolean", description: "Whether an Assistant may currently select this provider for this kind. Narrower than catalogued: cataloguing says the provider exists, selecting requires the Assistant schema to accept it." }, phoneNumberCapabilities: ({ oneOf: [{ $ref: "#/components/schemas/PhoneNumberProviderCapabilities" }, { type: "null" }], description: "Authoritative phone-number operation matrix. Non-null only when kind is phone. A missing or unknown provider fails closed." } as any) } },
      PhoneNumberProviderCapabilities: { type: "object", additionalProperties: false, required: ["registration", "inboundVoice", "outboundVoice", "sms"], properties: { registration: { type: "object", additionalProperties: false, required: ["available", "reasonCode"], properties: { available: { type: "boolean", description: "Whether POST /phone-numbers accepts this provider in this deployment." }, reasonCode: ({ type: ["string", "null"], enum: ["managed_number_adapter_unavailable", "sip_uri_adapter_unavailable", "carrier_adapter_not_certified", "sip_trunk_adapter_unavailable", "provider_not_registered", null], description: "Null exactly when registration is available; otherwise a stable fail-closed reason." } as any) } }, inboundVoice: { type: "boolean" }, outboundVoice: { type: "boolean" }, sms: { type: "boolean" } } },
      ModelCatalogValueSet: { type: "object", additionalProperties: false, required: ["values", "acceptsUnlisted"], properties: { values: { type: "array", items: { type: "string" }, description: "The known values, in the provider's published order." }, acceptsUnlisted: { type: "boolean", description: "Whether a value outside `values` is accepted, such as a fine-tuned model or a cloned voice. When false, only a listed value is valid." } } },
      ModelCatalogEntry: {
        type: "object", additionalProperties: false,
        required: ["provider", "kind", "source", "reason", "executable", "selectable", "models", "languages", "voices"],
        properties: {
          provider: { type: "string", description: "Provider key, as used in Assistant configuration." },
          kind: { type: "string", enum: ["model", "transcriber", "voice"] },
          source: { type: "string", enum: ["reference", "none"], description: "`reference` when the lists come from an authoritative published catalogue; `none` when no authoritative lists exist for this provider." },
          reason: { type: "string", nullable: true, description: "Why no lists are available. Set only when source is `none`." },
          executable: { type: "boolean", description: "Whether this deployment can run a Call using this provider as this kind." },
          selectable: { type: "boolean", description: "Whether an Assistant may currently select this provider for this kind." },
          models: { allOf: [{ $ref: "#/components/schemas/ModelCatalogValueSet" }], nullable: true, description: "Null when the provider takes no model setting, or when source is `none`." },
          languages: { allOf: [{ $ref: "#/components/schemas/ModelCatalogValueSet" }], nullable: true },
          voices: { allOf: [{ $ref: "#/components/schemas/ModelCatalogValueSet" }], nullable: true, description: "Voice ids. Null for providers that are not voices or publish no voice list." },
        },
      },
      ProviderCredentialField: { type: "object", additionalProperties: false, required: ["name", "label", "secret", "required", "maxLength"], properties: { name: { type: "string", description: "The request field name. A secret field is sent as apiKey; every other field belongs in providerConfig." }, label: { type: "string" }, secret: { type: "boolean", description: "Secret fields are encrypted at rest and never returned by any endpoint." }, required: { type: "boolean" }, maxLength: { type: "integer" } } },
      AssistantFolder: { type: "object", required: ["id", "name", "assistantCount", "createdAt", "updatedAt"], properties: { id: { type: "string" }, name: { type: "string" }, assistantCount: { type: "integer", minimum: 0 }, createdAt: { type: "string", format: "date-time" }, updatedAt: { type: "string", format: "date-time" } } },

      TranscriberConfig: { type: "object", additionalProperties: false, required: ["provider", "model", "language"], properties: { provider: { type: "string", enum: ["deepgram", "assembly-ai", "whisper", "gladia", "speechmatics"] }, model: { type: "string" }, language: { type: "string" } } },
      TranscriberConfigPatch: { type: "object", additionalProperties: false, minProperties: 1, properties: { provider: { type: "string", enum: ["deepgram", "assembly-ai", "whisper", "gladia", "speechmatics"] }, model: { type: "string" }, language: { type: "string" } } },
      ModelConfig: { type: "object", additionalProperties: false, required: ["provider", "model", "temperature", "systemPrompt", "firstMessage", "firstMessageMode"], properties: { provider: { type: "string", enum: ["openai", "anthropic", "groq", "together", "anyscale", "custom-llm"] }, model: { type: "string" }, temperature: { type: "number", minimum: 0, maximum: 2 }, maxTokens: { type: "integer", minimum: 1 }, systemPrompt: { type: "string" }, firstMessage: { type: "string" }, firstMessageMode: { type: "string", enum: ["assistant-speaks-first", "user-speaks-first", "assistant-speaks-first-with-model-generated-message"] } } },
      ModelConfigPatch: { type: "object", additionalProperties: false, minProperties: 1, properties: { provider: { type: "string" }, model: { type: "string" }, temperature: { type: "number" }, maxTokens: { type: "integer" }, systemPrompt: { type: "string" }, firstMessage: { type: "string" }, firstMessageMode: { type: "string" } } },
      PublicAssistantToolRef: { type: "object", additionalProperties: false, required: ["toolId"], properties: { toolId: { type: "string", minLength: 1, maxLength: 160 }, version: { type: "string", minLength: 2, maxLength: 64, pattern: "^v[1-9]\\d*$", example: "v3", description: "Omit to follow Latest. Supply a published Tool version label to pin that immutable version." } } },
      PublicModelConfig: { type: "object", additionalProperties: false, required: ["provider", "model", "temperature", "systemPrompt", "firstMessage", "firstMessageMode", "toolIds", "toolRefs"], properties: { provider: { type: "string", enum: ["openai", "anthropic", "groq", "together", "anyscale", "custom-llm"] }, model: { type: "string" }, temperature: { type: "number", minimum: 0, maximum: 2 }, maxTokens: { type: "integer", minimum: 1 }, systemPrompt: { type: "string" }, firstMessage: { type: "string" }, firstMessageMode: { type: "string", enum: ["assistant-speaks-first", "user-speaks-first", "assistant-speaks-first-with-model-generated-message"] }, toolIds: { type: "array", maxItems: 100, items: { type: "string" }, description: "Legacy compatibility projection of reusable Tool ids." }, toolRefs: { type: "array", maxItems: 100, items: { $ref: "#/components/schemas/PublicAssistantToolRef" }, description: "Canonical reusable Tool/version selection. Missing version means Latest." } } },
      PublicModelConfigPatch: { type: "object", additionalProperties: false, minProperties: 1, properties: { provider: { type: "string" }, model: { type: "string" }, temperature: { type: "number" }, maxTokens: { type: "integer" }, systemPrompt: { type: "string" }, firstMessage: { type: "string" }, firstMessageMode: { type: "string" }, toolIds: { type: "array", maxItems: 100, items: { type: "string", minLength: 1, maxLength: 160 }, description: "Each id follows Latest. If model.toolIds or model.toolRefs is present, their combined ordered set replaces reusable Tool bindings. When the same Tool also appears in toolRefs, the version-aware toolRefs entry takes precedence." }, toolRefs: { type: "array", maxItems: 100, items: { $ref: "#/components/schemas/PublicAssistantToolRef" }, description: "Omit each ref version for Latest; provide a published label such as v3 to pin." } } },
      VapiImportPreviewRequest: {
        type: "object", additionalProperties: false, required: ["source"],
        properties: { source: { description: "The Vapi Assistant JSON, as exported. Any content is accepted and reported on." } },
      },
      VapiImportApplyRequest: {
        type: "object", additionalProperties: false, required: ["source"],
        properties: {
          source: { description: "The same Vapi Assistant JSON the preview was run on." },
          acknowledgedOmissions: { type: "array", maxItems: 20000, items: { type: "string", maxLength: 1000 }, description: "Exactly the preview's acknowledgeablePaths." },
        },
      },
      VapiImportReportEntry: {
        type: "object", required: ["path", "schema", "disposition", "blocking"],
        properties: {
          path: { type: "string", description: "Source path, or a $defaults.* path for an Acalys value used where the source says nothing. Never a value." },
          schema: { type: "string", nullable: true },
          disposition: { type: "string", enum: ["converted", "defaulted", "omitted", "secret_not_imported", "unresolved_reference", "unknown_field", "invalid_value"] },
          blocking: { type: "boolean" },
          home: { type: "string" },
          round: { type: "string" },
          reason: { type: "string" },
          createIn: { type: "string" },
        },
      },
      VapiImportPreview: {
        type: "object", required: ["assistant", "report", "blockingPaths", "acknowledgeablePaths"],
        properties: {
          assistant: { $ref: "#/components/schemas/CreateAssistantRequest" },
          report: { type: "array", items: { $ref: "#/components/schemas/VapiImportReportEntry" } },
          blockingPaths: { type: "array", items: { type: "string" } },
          acknowledgeablePaths: { type: "array", items: { type: "string" } },
        },
      },
      VapiImportApplied: {
        type: "object", required: ["assistantId", "revision", "report"],
        properties: {
          assistantId: { type: "string" },
          revision: { type: "integer" },
          report: { type: "array", items: { $ref: "#/components/schemas/VapiImportReportEntry" } },
        },
      },
      VoiceConfig: { type: "object", additionalProperties: false, required: ["provider", "voiceId", "name"], properties: { provider: { type: "string", enum: ["acalys", "vapi", "elevenlabs", "playht", "azure", "cartesia", "deepgram", "openai", "rime", "lmnt"] }, voiceId: { type: "string" }, name: { type: "string" }, model: { type: "string" }, speed: { type: "number", minimum: 0.25, maximum: 4 }, stability: { type: "number", minimum: 0, maximum: 1 }, similarityBoost: { type: "number", minimum: 0, maximum: 1 }, cachingEnabled: { type: "boolean", description: "Whether synthesized audio may be served from the TTS cache. Default true. Never cached under HIPAA compliance or privacy mode." }, chunkPlan: { $ref: "#/components/schemas/VoiceChunkPlan" } } },
      VoiceConfigPatch: { type: "object", additionalProperties: false, minProperties: 1, properties: { provider: { type: "string" }, voiceId: { type: "string" }, name: { type: "string" }, model: { type: "string" }, speed: { type: "number" }, stability: { type: "number" }, similarityBoost: { type: "number" }, cachingEnabled: { type: "boolean" }, chunkPlan: { $ref: "#/components/schemas/VoiceChunkPlan" } } },
      VoiceChunkPlan: { type: "object", additionalProperties: false, description: "How model output is cut into speakable chunks. <flush /> forces a boundary when enabled.", properties: { enabled: { type: "boolean", default: true }, minCharacters: { type: "integer", minimum: 1, maximum: 80, default: 30 }, punctuationBoundaries: { type: "array", minItems: 1, items: { type: "string", enum: ["。", "，", ".", "!", "?", ";", ")", "،", "۔", "।", "॥", "|", "||", ",", ":"] } }, formatPlan: { $ref: "#/components/schemas/VoiceFormatPlan" } } },
      VoiceFormatPlan: { type: "object", additionalProperties: false, description: "How each chunk is rendered for the voice. Forced off when chunking is disabled.", properties: { enabled: { type: "boolean", default: true }, numberToDigitsCutoff: { type: "number", minimum: 0, default: 2025 }, replacements: { type: "array", maxItems: 20, items: { oneOf: [{ type: "object", additionalProperties: false, required: ["type", "key", "value"], properties: { type: { type: "string", enum: ["exact"] }, key: { type: "string", minLength: 1, maxLength: 1000 }, value: { type: "string", maxLength: 1000 }, replaceAllEnabled: { type: "boolean", default: false } } }, { type: "object", additionalProperties: false, required: ["type", "regex", "value"], properties: { type: { type: "string", enum: ["regex"] }, regex: { type: "string", minLength: 1, maxLength: 500 }, value: { type: "string", maxLength: 1000 }, options: { type: "array", maxItems: 3, items: { type: "object", additionalProperties: false, required: ["type", "enabled"], properties: { type: { type: "string", enum: ["ignore-case", "whole-word", "multi-line"] }, enabled: { type: "boolean" } } } } } }] } }, formattersEnabled: { type: "array", items: { type: "string", enum: ["markdown", "asterisk", "quote", "dash", "newline", "colon", "acronym", "dollarAmount", "email", "date", "time", "distance", "unit", "percentage", "phoneNumber", "number", "stripAsterisk"] } } } },
      ToolConfig: { type: "object", additionalProperties: false, required: ["id", "type", "name", "description", "enabled"], properties: { id: { type: "string" }, type: { type: "string", enum: ["endCall", "transferCall", "dtmf", "function", "ghl", "make"] }, name: { type: "string" }, description: { type: "string" }, enabled: { type: "boolean" }, functionName: { type: "string" }, destNumber: { type: "string" }, parameters: { type: "object", additionalProperties: true } } },
      ToolConfigInput: { type: "object", additionalProperties: false, required: ["type", "name", "description", "enabled"], properties: { id: { type: "string", description: "Only retained on update when it already belongs to this assistant; otherwise the server replaces it." }, type: { type: "string", enum: ["endCall", "transferCall", "dtmf", "function", "ghl", "make"] }, name: { type: "string" }, description: { type: "string" }, enabled: { type: "boolean" }, functionName: { type: "string" }, destNumber: { type: "string" }, parameters: { type: "object", additionalProperties: true } } },
      ToolConfigSnapshot: { type: "object", additionalProperties: false, required: ["type", "name", "description", "enabled"], properties: { type: { type: "string", enum: ["endCall", "transferCall", "dtmf", "function", "ghl", "make"] }, name: { type: "string" }, description: { type: "string" }, enabled: { type: "boolean" }, functionName: { type: "string" }, destNumber: { type: "string" }, parameters: { type: "object", additionalProperties: true } } },
      AnalysisConfig: { type: "object", additionalProperties: false, required: ["structuredDataSchema", "summaryPrompt", "successEvaluationPrompt", "successEvaluationRubric"], properties: { structuredDataSchema: { type: "string" }, summaryPrompt: { type: "string" }, successEvaluationPrompt: { type: "string" }, successEvaluationRubric: { type: "string", enum: ["NumericScore", "Checklist", "Descriptive"] } } },
      AnalysisConfigPatch: { type: "object", additionalProperties: false, minProperties: 1, properties: { structuredDataSchema: { type: "string" }, summaryPrompt: { type: "string" }, successEvaluationPrompt: { type: "string" }, successEvaluationRubric: { type: "string" } } },
      RuntimeServerHeader: { type: "object", additionalProperties: false, required: ["name", "value"], properties: { name: { type: "string", minLength: 1, maxLength: 128, description: "RFC 7230 token. Transport-owned headers (Host, Content-Length, Content-Type, Connection, Transfer-Encoding, Keep-Alive, Upgrade, TE, Trailer, Expect) are rejected. Authorization is rejected while a credential is attached, so a raw header cannot shadow a credential and bypass its rotation and revocation." }, value: { type: "string", maxLength: 2048, description: "Write-only. Always returned as an empty string: the stored value is encrypted and never echoed. Sending an empty value KEEPS the stored value; remove a header by omitting it from the list." } } },
      RuntimeServerRetryPolicy: { type: "object", additionalProperties: false, required: ["strategy", "maxRetries", "baseDelaySeconds", "maxDelaySeconds", "nonRetryableStatusCodes"], properties: { strategy: { type: "string", enum: ["fixed", "exponential"] }, maxRetries: { type: "integer", minimum: 0, maximum: 10 }, baseDelaySeconds: { type: "integer", minimum: 1, maximum: 60 }, maxDelaySeconds: { type: "integer", minimum: 1, maximum: 600, description: "Ceiling for an exponential schedule. Must be greater than or equal to baseDelaySeconds." }, nonRetryableStatusCodes: { type: "array", maxItems: 40, items: { type: "integer", minimum: 100, maximum: 599 }, description: "Stored sorted and de-duplicated so one configuration has exactly one representation. Default [400, 401, 403, 404]." } } },
      RuntimeServerConfig: { type: "object", additionalProperties: false, required: ["url", "timeoutSeconds", "messages", "credentialId", "headers", "retryPolicy", "networkPolicy", "encryptionPolicy"], description: "Acalys Runtime Server configuration: where the voice runtime posts live-call runtime messages for this Assistant. VERSIONED Assistant behaviour, so a write lands in the caller draft and takes effect on publish. Distinct from platformWebhookUrl, which routes control-plane platform events using CURRENT configuration. Runtime delivery is not implemented yet; this is the configuration the runtime will consume.", properties: { url: { type: "string", maxLength: 2048, description: "Public HTTPS only. Loopback, private, carrier-grade NAT, link-local/metadata, benchmark, documentation and multicast ranges are rejected in both IPv4 and IPv6, as are embedded credentials and fragments. Empty means no Runtime Server configured." }, timeoutSeconds: { type: "integer", minimum: 1, maximum: 300, default: 20 }, messages: { type: "array", items: { type: "string" }, description: "Runtime message types from the Acalys runtime message catalogue, all namespaced under runtime. An unregistered type is rejected rather than silently dropped, and a subscription requires a url to be set." }, credentialId: { type: "string", nullable: true, maxLength: 100, description: "Organization credential used to authenticate outbound requests. Must belong to the caller organization and not be deleted; otherwise 404, so a response cannot probe another tenant credential ids." }, headers: { type: "array", maxItems: 25, items: { $ref: "#/components/schemas/RuntimeServerHeader" }, description: "Ordered list rather than a map: a map has no defined key order, which makes version snapshot hashing and diffing non-deterministic. Duplicate names are rejected rather than resolved last-one-wins." }, retryPolicy: { $ref: "#/components/schemas/RuntimeServerRetryPolicy" }, networkPolicy: { type: "object", additionalProperties: false, required: ["staticEgressEnabled"], properties: { staticEgressEnabled: { type: "boolean", default: false, description: "Not available yet. Acalys operates no fixed egress range, so enabling this is REJECTED rather than stored inert." } } }, encryptionPolicy: { type: "object", additionalProperties: false, required: ["encryptedPaths"], properties: { encryptedPaths: { type: "array", maxItems: 50, items: { type: "string", maxLength: 256 }, description: "Not available yet. Acalys has no payload encryption plan, so a non-empty list is REJECTED rather than stored without being applied." } } } } },
      RuntimeServerConfigPatch: { type: "object", additionalProperties: false, description: "Partial Runtime Server update. Omitted sections keep their stored values, and nested sections are MERGED rather than replaced, so sending only retryPolicy.maxRetries changes only that field and leaves the rest of the policy intact. Cross-field rules are validated against the complete merged configuration.", properties: { url: { type: "string", maxLength: 2048 }, timeoutSeconds: { type: "integer", minimum: 1, maximum: 300 }, messages: { type: "array", items: { type: "string" } }, credentialId: { type: "string", nullable: true, maxLength: 100 }, headers: { type: "array", maxItems: 25, items: { $ref: "#/components/schemas/RuntimeServerHeader" } }, retryPolicy: { type: "object", additionalProperties: false, properties: { strategy: { type: "string", enum: ["fixed", "exponential"] }, maxRetries: { type: "integer", minimum: 0, maximum: 10 }, baseDelaySeconds: { type: "integer", minimum: 1, maximum: 60 }, maxDelaySeconds: { type: "integer", minimum: 1, maximum: 600 }, nonRetryableStatusCodes: { type: "array", maxItems: 40, items: { type: "integer", minimum: 100, maximum: 599 } } } }, networkPolicy: { type: "object", additionalProperties: false, properties: { staticEgressEnabled: { type: "boolean" } } }, encryptionPolicy: { type: "object", additionalProperties: false, properties: { encryptedPaths: { type: "array", maxItems: 50, items: { type: "string", maxLength: 256 } } } } } },
      RuntimeCapabilityReport: { type: "object", additionalProperties: false, required: ["realtime", "recordingRuntime", "recordingStorage", "recordingEgress", "recordingOperational", "outboundPhone", "blockers"], properties: { realtime: { type: "string", enum: ["available", "unavailable"] }, recordingRuntime: { type: "string", enum: ["implemented"], description: "The durable recording lifecycle is implemented. This does NOT mean a recording can be produced -- see recordingOperational." }, recordingStorage: { type: "string", enum: ["available", "unavailable"] }, recordingEgress: { type: "string", enum: ["available", "unavailable"] }, recordingOperational: { type: "boolean", description: "Whether this deployment can actually produce a recording." }, outboundPhone: { type: "string", enum: ["available", "unavailable"], description: "Whether this deployment can dial an outbound phone Call. While unavailable, outbound phone Calls and phone Campaigns are refused with OUTBOUND_PHONE_CALLS_UNAVAILABLE." }, blockers: { type: "array", items: { type: "string" }, description: "Stable codes naming what is missing." } } },
      VoicemailDetection: {
        description: "Automatic answering-machine detection on answered outbound phone Calls. `off` (the default) or a plan. Conflicts with a Voicemail Tool on the same Assistant.",
        oneOf: [
          { type: "string", enum: ["off"] },
          { type: "object", additionalProperties: false, required: ["detector"], properties: {
            detector: { type: "string", enum: ["runtime"], description: "Acalys' own detector: the callee's words plus audio evidence (recording beep, greeting length, end-of-greeting silence), with an optional model classification at each checkpoint." },
            type: { type: "string", enum: ["audio", "transcript"], default: "audio" },
            beepMaxWaitSeconds: { type: "number", minimum: 0, maximum: 60, default: 30, description: "Longest wait from answer for the recording cue before the message is left anyway." },
            backoff: { type: "object", additionalProperties: false, properties: {
              startAtSeconds: { type: "number", minimum: 0, maximum: 60, default: 5 },
              frequencySeconds: { type: "number", minimum: 2.5, maximum: 60, default: 5 },
              maxRetries: { type: "integer", minimum: 1, maximum: 20, default: 6 },
            } },
          } },
          { type: "object", additionalProperties: false, required: ["detector", "carrier"], description: "Carrier answering-machine detection. Accepted for import fidelity, refused at publish (VOICEMAIL_DETECTOR_UNAVAILABLE): SIP trunks report no answering-machine outcome.", properties: {
            detector: { type: "string", enum: ["carrier"] },
            beepMaxWaitSeconds: { type: "number", minimum: 0, maximum: 60, default: 30 },
            carrier: { type: "object", additionalProperties: false, properties: {
              detectionTypes: { type: "array", items: { type: "string" } },
              timeoutSeconds: { type: "integer", minimum: 3, maximum: 59 },
              speechThresholdMs: { type: "integer" },
              speechEndThresholdMs: { type: "integer" },
              silenceTimeoutMs: { type: "integer" },
            } },
          } },
        ],
      },
      VoicemailAudio: {
        type: "object", additionalProperties: false, required: ["url"],
        description: "A prerecorded WAV or MP3 message that automatic voicemail detection plays instead of speaking voicemailMessage. Fetched by the runtime worker when detection starts (public HTTPS only, DNS-pinned, at most 3 re-checked redirects, 8 MB, 8 s, at most 120 s of audio). When it cannot be used, a non-empty voicemailMessage is spoken instead.",
        properties: {
          url: { type: "string", format: "uri", maxLength: 2048, pattern: "^https://" },
          sha256: { type: "string", pattern: "^[0-9a-f]{64}$", description: "Pins the exact recording: bytes that do not match are refused." },
        },
      },
      TranscriptPlan: { type: "object", additionalProperties: false, required: ["enabled", "assistantName", "userName"], properties: { enabled: { type: "boolean", description: "When false, no committed conversation content from this Assistant reaches any durable artifact. The runtime still reasons over it." }, assistantName: { type: "string", maxLength: 256, description: "Display label for this Assistant's turns. Empty falls back to a default." }, userName: { type: "string", maxLength: 256 } } },
      AdvancedConfig: { type: "object", additionalProperties: false, required: ["silenceTimeoutSeconds", "maxDurationSeconds", "backgroundSound", "recordingEnabled", "transcriptPlan", "loggingEnabled", "privacyMode", "fullMessageHistoryEnabled", "serverUrlSecret"], properties: { silenceTimeoutSeconds: { type: "integer", minimum: 1, maximum: 3600 }, maxDurationSeconds: { type: "integer", minimum: 1, maximum: 86400 }, backgroundSound: { type: "string", enum: ["off", "office", "cafe", "rain"] }, recordingEnabled: { type: "boolean" }, transcriptPlan: { $ref: "#/components/schemas/TranscriptPlan" }, loggingEnabled: { type: "boolean", description: "Detailed customer Call logging. Disabling it stops the customer artifact timeline; it never reduces Acalys operational telemetry." }, privacyMode: { type: "boolean" }, fullMessageHistoryEnabled: { type: "boolean", default: false, description: "Whether a Squad Call's artifact/history read carries the complete cross-Assistant conversation (true) or only the final active member's actual context (false, the default). Resolved from the final active member's frozen admitted value at Call end; never a live read." }, voicemailMessage: { type: "string", maxLength: 1000, default: "", description: "What the Assistant leaves on a mailbox, rendered strictly with the Call's variables." }, voicemailDetection: { $ref: "#/components/schemas/VoicemailDetection" }, voicemailAudio: { oneOf: [{ $ref: "#/components/schemas/VoicemailAudio" }, { type: "null" }], default: null }, endCallMessage: { type: "string", maxLength: 1000, default: "", description: "Spoken as the Assistant hangs up when it ends the Call itself (an End Call Tool). Rendered with the Call's variables." }, endCallPhrases: { type: "array", maxItems: 50, default: [], items: { type: "string", minLength: 2, maxLength: 140 }, description: "The Call ends once the Assistant has said one of these: matched case-insensitively as a substring of what the caller heard." }, serverUrlSecret: { type: "string", readOnly: true, example: "", description: "Always returned as an empty string. Stored secret is encrypted separately and never round-trips." } } },
      AdvancedConfigPatch: { type: "object", additionalProperties: false, minProperties: 1, properties: { silenceTimeoutSeconds: { type: "integer" }, maxDurationSeconds: { type: "integer" }, backgroundSound: { type: "string" }, recordingEnabled: { type: "boolean" }, transcriptPlan: { $ref: "#/components/schemas/TranscriptPlan" }, loggingEnabled: { type: "boolean" }, privacyMode: { type: "boolean" }, fullMessageHistoryEnabled: { type: "boolean" }, voicemailMessage: { type: "string", maxLength: 1000 }, voicemailDetection: { $ref: "#/components/schemas/VoicemailDetection" }, voicemailAudio: { oneOf: [{ $ref: "#/components/schemas/VoicemailAudio" }, { type: "null" }] }, endCallMessage: { type: "string", maxLength: 1000 }, endCallPhrases: { type: "array", maxItems: 50, items: { type: "string", minLength: 2, maxLength: 140 } }, serverUrlSecret: { type: "string", writeOnly: true, description: "Non-empty replaces encrypted secret; empty preserves existing secret. Use DELETE .../server-url-secret to clear." } } },
      FileBinding: { type: "object", additionalProperties: false, required: ["id", "name", "size"], properties: { id: { type: "string" }, name: { type: "string" }, size: { type: "string" } } },
      Assistant: { type: "object", required: ["id", "name", "version", "orgId", "createdAt", "updatedAt", "transcriber", "model", "voice", "tools", "analysis", "advanced", "runtimeServer", "files"], properties: { id: { type: "string", example: "asst_01..." }, name: { type: "string" }, version: { type: "string" }, orgId: { type: "string" }, folderId: { type: "string", nullable: true }, createdAt: { type: "string", format: "date-time" }, updatedAt: { type: "string", format: "date-time" }, transcriber: { $ref: "#/components/schemas/TranscriberConfig" }, model: { $ref: "#/components/schemas/ModelConfig" }, voice: { $ref: "#/components/schemas/VoiceConfig" }, tools: { type: "array", items: { $ref: "#/components/schemas/ToolConfig" } }, analysis: { $ref: "#/components/schemas/AnalysisConfig" }, advanced: { $ref: "#/components/schemas/AdvancedConfig" }, runtimeServer: { $ref: "#/components/schemas/RuntimeServerConfig" }, files: { type: "array", items: { $ref: "#/components/schemas/FileBinding" } }, artifactPlan: { $ref: "#/components/schemas/AssistantArtifactPlan" }, } },
      CreateAssistantRequest: { type: "object", additionalProperties: false, properties: { name: { type: "string", minLength: 1, maxLength: 120 }, version: { type: "string", minLength: 1, maxLength: 32 }, folderId: { type: "string", nullable: true }, transcriber: { $ref: "#/components/schemas/TranscriberConfigPatch" }, model: { $ref: "#/components/schemas/ModelConfigPatch" }, voice: { $ref: "#/components/schemas/VoiceConfigPatch" }, tools: { type: "array", maxItems: 100, items: { $ref: "#/components/schemas/ToolConfigInput" } }, analysis: { $ref: "#/components/schemas/AnalysisConfigPatch" }, advanced: { $ref: "#/components/schemas/AdvancedConfigPatch" }, runtimeServer: { $ref: "#/components/schemas/RuntimeServerConfigPatch" }, platformWebhookUrl: { type: "string", maxLength: 2048, description: "Optional Assistant-level destination for Acalys PLATFORM webhook events. Empty string inherits the organization default. Public HTTPS only, no embedded credentials or fragment. Current routing configuration: not drafted or versioned, and distinct from runtimeServer, which is the Acalys Runtime Server configuration and IS versioned Assistant behaviour.", example: "https://hooks.example.com/assistant" }, files: { type: "array", maxItems: 500, items: { $ref: "#/components/schemas/FileBinding" } }, artifactPlan: { $ref: "#/components/schemas/AssistantArtifactPlanPatch" }, } },
      PatchAssistantRequest: { type: "object", additionalProperties: false, minProperties: 1, properties: { name: { type: "string", minLength: 1, maxLength: 120 }, version: { type: "string" }, folderId: { type: "string", nullable: true }, transcriber: { $ref: "#/components/schemas/TranscriberConfigPatch" }, model: { $ref: "#/components/schemas/ModelConfigPatch" }, voice: { $ref: "#/components/schemas/VoiceConfigPatch" }, tools: { type: "array", items: { $ref: "#/components/schemas/ToolConfigInput" } }, analysis: { $ref: "#/components/schemas/AnalysisConfigPatch" }, advanced: { $ref: "#/components/schemas/AdvancedConfigPatch" }, runtimeServer: { $ref: "#/components/schemas/RuntimeServerConfigPatch" }, platformWebhookUrl: { type: "string", maxLength: 2048, description: "Optional Assistant-level destination for Acalys PLATFORM webhook events. Empty string clears the override and inherits the organization default. Public HTTPS only, no embedded credentials or fragment. Applied immediately as current routing configuration -- not drafted or versioned, and distinct from runtimeServer, which is the Acalys Runtime Server configuration and IS versioned Assistant behaviour.", example: "https://hooks.example.com/assistant" }, files: { type: "array", items: { $ref: "#/components/schemas/FileBinding" } }, artifactPlan: { $ref: "#/components/schemas/AssistantArtifactPlanPatch" }, } },
      PublicAssistant: { type: "object", required: ["id", "name", "version", "latestVersion", "orgId", "createdAt", "updatedAt", "transcriber", "model", "voice", "tools", "analysis", "advanced", "runtimeServer", "files"], properties: { id: { type: "string", example: "asst_01..." }, name: { type: "string" }, version: { type: "string" }, latestVersion: { type: "string", nullable: true, readOnly: true, example: "v3", description: "Current published Assistant version label. Null until this Assistant has a published version." }, orgId: { type: "string" }, folderId: { type: "string", nullable: true }, createdAt: { type: "string", format: "date-time" }, updatedAt: { type: "string", format: "date-time" }, transcriber: { $ref: "#/components/schemas/TranscriberConfig" }, model: { $ref: "#/components/schemas/PublicModelConfig" }, voice: { $ref: "#/components/schemas/VoiceConfig" }, tools: { type: "array", items: { $ref: "#/components/schemas/ToolConfig" }, description: "Legacy inline Assistant-owned Tool definitions. Reusable first-class Tools are projected through model.toolIds/model.toolRefs." }, analysis: { $ref: "#/components/schemas/AnalysisConfig" }, advanced: { $ref: "#/components/schemas/AdvancedConfig" }, runtimeServer: { $ref: "#/components/schemas/RuntimeServerConfig" }, files: { type: "array", items: { $ref: "#/components/schemas/FileBinding" } }, artifactPlan: { $ref: "#/components/schemas/AssistantArtifactPlan" }, } },
      PublicCreateAssistantRequest: { type: "object", additionalProperties: false, properties: { name: { type: "string", minLength: 1, maxLength: 120 }, version: { type: "string", minLength: 1, maxLength: 32 }, folderId: { type: "string", nullable: true }, transcriber: { $ref: "#/components/schemas/TranscriberConfigPatch" }, model: { $ref: "#/components/schemas/PublicModelConfigPatch" }, voice: { $ref: "#/components/schemas/VoiceConfigPatch" }, tools: { type: "array", maxItems: 100, items: { $ref: "#/components/schemas/ToolConfigInput" } }, analysis: { $ref: "#/components/schemas/AnalysisConfigPatch" }, advanced: { $ref: "#/components/schemas/AdvancedConfigPatch" }, runtimeServer: { $ref: "#/components/schemas/RuntimeServerConfigPatch" }, platformWebhookUrl: { type: "string", maxLength: 2048, description: "Optional Assistant-level destination for Acalys PLATFORM webhook events. Empty string inherits the organization default. Public HTTPS only, no embedded credentials or fragment. Current routing configuration: not drafted or versioned, and distinct from runtimeServer, which is the Acalys Runtime Server configuration and IS versioned Assistant behaviour.", example: "https://hooks.example.com/assistant" }, files: { type: "array", maxItems: 500, items: { $ref: "#/components/schemas/FileBinding" } }, artifactPlan: { $ref: "#/components/schemas/AssistantArtifactPlanPatch" }, } },
      PublicPatchAssistantRequest: { type: "object", additionalProperties: false, minProperties: 1, properties: { name: { type: "string", minLength: 1, maxLength: 120 }, version: { type: "string" }, folderId: { type: "string", nullable: true }, transcriber: { $ref: "#/components/schemas/TranscriberConfigPatch" }, model: { $ref: "#/components/schemas/PublicModelConfigPatch" }, voice: { $ref: "#/components/schemas/VoiceConfigPatch" }, tools: { type: "array", items: { $ref: "#/components/schemas/ToolConfigInput" } }, analysis: { $ref: "#/components/schemas/AnalysisConfigPatch" }, advanced: { $ref: "#/components/schemas/AdvancedConfigPatch" }, runtimeServer: { $ref: "#/components/schemas/RuntimeServerConfigPatch" }, platformWebhookUrl: { type: "string", maxLength: 2048, description: "Optional Assistant-level destination for Acalys PLATFORM webhook events. Empty string clears the override and inherits the organization default. Public HTTPS only, no embedded credentials or fragment. Applied immediately as current routing configuration -- not drafted or versioned, and distinct from runtimeServer, which is the Acalys Runtime Server configuration and IS versioned Assistant behaviour.", example: "https://hooks.example.com/assistant" }, files: { type: "array", items: { $ref: "#/components/schemas/FileBinding" } }, artifactPlan: { $ref: "#/components/schemas/AssistantArtifactPlanPatch" }, } },
      AssistantArtifactPlan: { type: "object", required: ["structuredOutputIds", "structuredOutputs"], description: "What this Assistant extracts after each of its calls. Versioned Assistant behaviour: a dashboard edit lands in the caller's draft and takes effect on publish, and a Call already admitted keeps running the plan it was admitted with.", properties: { structuredOutputIds: { type: "array", items: { type: "string" }, maxItems: 50, description: "Saved structured outputs, by id. The same relationship as structuredOutput.assistantIds, over the same rows." }, structuredOutputs: { type: "array", items: { $ref: "#/components/schemas/InlineStructuredOutput" }, maxItems: 50, description: "Inline definitions belonging to this Assistant alone. They are frozen into the Assistant version rather than promoted into saved account-level resources." } } },
      AssistantArtifactPlanPatch: { type: "object", additionalProperties: false, minProperties: 1, properties: { structuredOutputIds: { type: "array", maxItems: 50, items: { type: "string" } }, structuredOutputs: { type: "array", maxItems: 50, items: { $ref: "#/components/schemas/InlineStructuredOutput" } } }, description: "Partial: naming only one field leaves the other untouched." },
      InlineStructuredOutput: { type: "object", required: ["name", "schema"], additionalProperties: false, description: "A structured output defined inline on an Assistant. Identical to a saved definition minus assistantIds and workflowIds, and executed by the same worker, so it is held to the same validation.", properties: { name: { type: "string", minLength: 1, maxLength: 40 }, schema: { $ref: "#/components/schemas/StructuredOutputJsonSchema" }, description: { type: "string", maxLength: 4000 }, type: { type: "string", enum: ["ai", "regex"], default: "ai" }, regex: { type: "string", minLength: 1, maxLength: 1000 }, model: { $ref: "#/components/schemas/StructuredOutputModel" }, compliancePlan: { $ref: "#/components/schemas/StructuredOutputComplianceOverride" }, conditions: { type: "array", nullable: true, items: { $ref: "#/components/schemas/StructuredOutputCondition" } } } },
      WebhookEventTypeDefinition: { type: "object", additionalProperties: false, required: ["type", "domain", "label", "description"], properties: { type: { type: "string", example: "call.status.updated", description: "Stable public event identifier." }, domain: { type: "string", enum: ["assistants", "assistant_folders", "tools", "credentials", "calls"], description: "Grouping for display. Clients must read this rather than parsing the type string." }, label: { type: "string" }, description: { type: "string" }, deprecated: { type: "object", additionalProperties: false, required: ["since"], properties: { since: { type: "string" }, replacedBy: { type: "string" } }, description: "Present when the event is retired. It keeps being delivered." } }, description: "A customer-subscribable platform event. Internal events (for example call.dispatch.*) are never listed here." },
      WebhookSettings: { type: "object", additionalProperties: false, required: ["defaultServerUrl", "hasSigningSecret", "subscribedEventTypes", "subscriptionMode", "availableEventTypes"], properties: { defaultServerUrl: { type: "string", description: "Empty string when no destination is configured." }, hasSigningSecret: { type: "boolean", description: "Whether a signing secret exists. The secret itself is only ever returned once, by rotate-secret." }, subscribedEventTypes: { type: "array", items: { type: "string" }, description: "Explicit allowlist, deduplicated and in canonical catalog order. Empty means all customer-visible events." }, subscriptionMode: { type: "string", enum: ["all", "allowlist"], description: "Stated explicitly so clients never infer that an empty allowlist means 'all'." }, availableEventTypes: { type: "array", items: { $ref: "#/components/schemas/WebhookEventTypeDefinition" }, description: "The full customer-subscribable catalog, so clients never hardcode event types." } } },
      UpdateWebhookSettingsRequest: { type: "object", additionalProperties: false, minProperties: 1, properties: { defaultServerUrl: { type: "string", maxLength: 2048, description: "Public HTTPS URL without embedded credentials or a fragment. Empty string clears the destination." }, subscribedEventTypes: { type: "array", maxItems: 200, items: { type: "string", minLength: 1, maxLength: 128 }, description: "Allowlist of customer-visible event types. Empty array means all customer-visible events. Unknown or internal event types are rejected with 422." } } },
      CreateWebhookReplayRequest: { type: "object", additionalProperties: false, minProperties: 1, properties: { outboxEventId: { type: "string", minLength: 1, maxLength: 160, description: "The original event to replay. Must not be a replay execution row." }, sourceDeliveryId: { type: "string", minLength: 1, maxLength: 160, description: "A historical delivery attempt to replay from; resolves to the original event it belongs to. May be an attempt from an earlier replay." }, reason: { type: "string", minLength: 1, maxLength: 500, description: "Operator note recorded in the audit trail." } }, description: "Supply outboxEventId, sourceDeliveryId, or both (cross-checked server-side). Supplying neither is a 422." },
      WebhookReplayRequest: { type: "object", additionalProperties: false, required: ["id", "outboxEventId", "eventType", "sourceDeliveryId", "requestedByUserId", "requestReason", "state", "resultCode", "resultDetail", "createdAt", "startedAt", "completedAt"], properties: { id: { type: "string" }, outboxEventId: { type: "string", description: "The original event replayed. Always the root event, never a replay execution." }, eventType: { type: "string" }, sourceDeliveryId: { type: "string", nullable: true }, requestedByUserId: { type: "string", nullable: true }, requestReason: { type: "string", nullable: true }, state: { type: "string", enum: ["pending", "processing", "succeeded", "failed", "skipped"], description: "Asynchronous. 'skipped' means current policy declined delivery (for example the event is no longer subscribed) -- no HTTP request was made." }, resultCode: { type: "string", nullable: true, description: "Machine-readable outcome: delivered, delivery_failed, no_destination, event_not_subscribed, event_not_deliverable, event_not_registered." }, resultDetail: { type: "string", nullable: true }, createdAt: { type: "string", format: "date-time" }, startedAt: { type: "string", format: "date-time", nullable: true }, completedAt: { type: "string", format: "date-time", nullable: true } } },
      CreateAssistantVersionRequest: { type: "object", additionalProperties: false, properties: { name: { type: "string", minLength: 1, maxLength: 120 }, description: { type: "string", maxLength: 4000 } } },
      PatchAssistantVersionRequest: { type: "object", additionalProperties: false, minProperties: 1, properties: { name: { type: "string", minLength: 1, maxLength: 120 }, description: { type: "string", maxLength: 4000 } } },
      PublishAssistantDraftRequest: { type: "object", additionalProperties: false, properties: { name: { type: "string", minLength: 1, maxLength: 120, description: "Optional immutable version name." }, description: { type: "string", maxLength: 4000 }, reviewToken: { type: "string", minLength: 1, maxLength: 1024, description: "Opaque precondition returned by GET /dashboard/v1/assistants/{id}/draft/diff. Include for normal Publish; omit intentionally for Quick Publish." } } },
      AssistantReusableToolSnapshot: { type: "object", additionalProperties: false, required: ["toolId", "versionMode", "toolVersionId"], properties: { toolId: { type: "string", minLength: 1, maxLength: 160 }, versionMode: { type: "string", enum: ["latest", "pinned"] }, toolVersionId: { type: "string", minLength: 1, maxLength: 160, nullable: true } }, description: "Saved reusable Tool selection. versionMode=latest requires toolVersionId=null; versionMode=pinned requires a Tool version belonging to toolId." },
      AssistantToolBindingInput: { type: "object", additionalProperties: false, required: ["toolId"], properties: { toolId: { type: "string", minLength: 1, maxLength: 160 }, versionMode: { type: "string", enum: ["latest", "pinned"], default: "latest" }, toolVersionId: { type: "string", minLength: 1, maxLength: 160, nullable: true } } },
      ReplaceAssistantToolBindingsRequest: { type: "object", additionalProperties: false, required: ["bindings"], properties: { bindings: { type: "array", maxItems: 100, uniqueItems: false, items: { $ref: "#/components/schemas/AssistantToolBindingInput" }, description: "Ordered complete binding set. Duplicate toolId values are rejected." } } },
      AssistantToolBinding: { type: "object", additionalProperties: false, required: ["toolId", "versionMode", "toolVersionId", "resolvedVersionId", "resolvedVersionLabel"], properties: { toolId: { type: "string" }, versionMode: { type: "string", enum: ["latest", "pinned"] }, toolVersionId: { type: "string", nullable: true }, resolvedVersionId: { type: "string", description: "Published Tool version currently selected after resolving Latest/pin semantics." }, resolvedVersionLabel: { type: "string", example: "v3" } } },
      AssistantVersionSnapshotBase: { type: "object", required: ["name", "transcriber", "model", "voice", "tools", "analysis", "advanced", "runtimeServer", "files"], properties: { name: { type: "string" }, transcriber: { $ref: "#/components/schemas/TranscriberConfig" }, model: { $ref: "#/components/schemas/ModelConfig" }, voice: { $ref: "#/components/schemas/VoiceConfig" }, tools: { type: "array", description: "Legacy inline Assistant Tool definitions; historical editor-owned tool ids are intentionally excluded.", items: { $ref: "#/components/schemas/ToolConfigSnapshot" } }, analysis: { $ref: "#/components/schemas/AnalysisConfig" }, advanced: { type: "object", additionalProperties: false, description: "Secret-free historical advanced configuration; serverUrlSecret is intentionally not versioned.", required: ["silenceTimeoutSeconds", "maxDurationSeconds", "backgroundSound", "recordingEnabled", "privacyMode", "serverUrl"], properties: { silenceTimeoutSeconds: { type: "integer" }, maxDurationSeconds: { type: "integer" }, backgroundSound: { type: "string" }, recordingEnabled: { type: "boolean" }, transcriptPlan: { $ref: "#/components/schemas/TranscriptPlan", description: "Absent on versions published before transcript plans existed. Immutable snapshots are never rewritten, so absence is upcast to enabled on read." }, loggingEnabled: { type: "boolean", description: "Absent on versions published before this control existed; upcast to enabled on read." }, privacyMode: { type: "boolean" }, fullMessageHistoryEnabled: { type: "boolean", description: "Absent on versions published before Round 4D.2; upcast to false (the documented default) on read -- those Calls could not have run any other way." }, voicemailMessage: { type: "string", description: "Absent on versions published before Assistants held a voicemail message; upcast to an empty string on read." }, voicemailDetection: { $ref: "#/components/schemas/VoicemailDetection", description: "Absent on older versions; upcast to off on read." }, voicemailAudio: { oneOf: [{ $ref: "#/components/schemas/VoicemailAudio" }, { type: "null" }], description: "Absent on older versions; upcast to null on read." }, endCallMessage: { type: "string", description: "Absent on older versions; upcast to an empty string." }, endCallPhrases: { type: "array", items: { type: "string" }, description: "Absent on older versions; upcast to none." } } }, files: { type: "array", items: { $ref: "#/components/schemas/FileBinding" } } } },
      AssistantVersionSnapshotV1: ({ allOf: [{ $ref: "#/components/schemas/AssistantVersionSnapshotBase" }, { type: "object", required: ["schemaVersion"], properties: { schemaVersion: ({ type: "integer", const: 1 } as any) } }], unevaluatedProperties: false, description: "Legacy snapshot written before reusable first-class Tool selections were versioned. Restore preserves current reusable Tool bindings instead of treating their absence as detach-all." } as any),
      AssistantVersionSnapshotV2: ({ allOf: [{ $ref: "#/components/schemas/AssistantVersionSnapshotBase" }, { type: "object", required: ["schemaVersion", "reusableTools"], properties: { schemaVersion: ({ type: "integer", const: 2 } as any), reusableTools: { type: "array", maxItems: 100, items: { $ref: "#/components/schemas/AssistantReusableToolSnapshot" }, description: "Reusable Tool selections saved with this Assistant version. Latest remains dynamic; pinned remains on the selected immutable Tool version." } } }], unevaluatedProperties: false } as any),
      AssistantVersionSnapshot: { oneOf: [{ $ref: "#/components/schemas/AssistantVersionSnapshotV1" }, { $ref: "#/components/schemas/AssistantVersionSnapshotV2" }], discriminator: { propertyName: "schemaVersion", mapping: { "1": "#/components/schemas/AssistantVersionSnapshotV1", "2": "#/components/schemas/AssistantVersionSnapshotV2" } } },
      AssistantVersionSummary: { type: "object", required: ["id", "assistantId", "versionNumber", "label", "name", "description", "sourceRevision", "snapshotHash", "publishedAt", "current", "createdAt", "updatedAt"], properties: { id: { type: "string" }, assistantId: { type: "string" }, versionNumber: { type: "integer", minimum: 1 }, label: { type: "string" }, name: { type: "string" }, description: { type: "string" }, sourceRevision: { type: "integer", minimum: 1 }, snapshotHash: { type: "string", pattern: "^[0-9a-f]{64}$" }, publishedAt: { type: "string", format: "date-time", nullable: true }, current: { type: "boolean" }, createdAt: { type: "string", format: "date-time" }, updatedAt: { type: "string", format: "date-time" } } },
      AssistantVersionDetail: { allOf: [{ $ref: "#/components/schemas/AssistantVersionSummary" }, { type: "object", required: ["snapshotSchemaVersion", "snapshot"], properties: { snapshotSchemaVersion: { type: "integer", minimum: 1 }, snapshot: { $ref: "#/components/schemas/AssistantVersionSnapshot" } } }] },
      AssistantVersionChange: { type: "object", additionalProperties: false, required: ["path", "kind"], properties: { path: { type: "string", pattern: "^/", description: "RFC 6901 JSON Pointer into the user-visible version configuration." }, kind: { type: "string", enum: ["added", "removed", "changed"] }, before: { description: "Previous JSON value. Omitted for additions." }, after: { description: "Target JSON value. Omitted for removals." } } },
      AssistantVersionDiffWarning: { type: "object", additionalProperties: false, required: ["code", "path", "message"], properties: { code: { type: "string", enum: ["HISTORICAL_DIMENSION_UNAVAILABLE"] }, path: { type: "string" }, message: { type: "string" } } },
      AssistantVersionDiff: { type: "object", additionalProperties: false, required: ["baseVersion", "targetVersion", "changes", "warnings"], properties: { baseVersion: { $ref: "#/components/schemas/AssistantVersionSummary" }, targetVersion: { $ref: "#/components/schemas/AssistantVersionSummary" }, changes: { type: "array", items: { $ref: "#/components/schemas/AssistantVersionChange" } }, warnings: { type: "array", items: { $ref: "#/components/schemas/AssistantVersionDiffWarning" } } } },
      AssistantDraftDiff: { type: "object", additionalProperties: false, required: ["baseVersion", "effectiveRevision", "hasDraft", "reviewToken", "changes", "warnings"], properties: { baseVersion: { anyOf: [{ $ref: "#/components/schemas/AssistantVersionSummary" }, { type: "null" }], description: "Current published version used as the review baseline; null before the first publish." }, effectiveRevision: { type: "integer", minimum: 1 }, hasDraft: { type: "boolean", description: "Whether the caller currently has a private unpublished Assistant draft." }, reviewToken: { type: "string", minLength: 1, maxLength: 1024, description: "Opaque normal-Publish precondition. This is not an authentication credential." }, changes: { type: "array", items: { $ref: "#/components/schemas/AssistantVersionChange" } }, warnings: { type: "array", items: { $ref: "#/components/schemas/AssistantVersionDiffWarning" } } } },
    },
  },
};
