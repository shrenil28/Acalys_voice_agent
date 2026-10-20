import { RejectionPlanSchema, type RejectionPlan } from "../conditions/condition.schemas.js";
import { Injectable } from "@nestjs/common";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { Database } from "../../common/db/database.js";
import {
  assistantRuntimeServerHeaders,
  assistants,
  assistantSecrets,
  callRuntimeResolutions,
  calls,
  organizationCredentials,
  phoneNumberServerHeaders,
  phoneNumbers,
  toolVersionHttpHeaders,
  toolVersions,
} from "../../common/db/schema.js";
import { isPublicHttpsUrl, isSafeHttpFieldName, isSafeHttpFieldValue } from "../../common/security/outbound-http.js";
import { parseStaticEgressConfiguration } from "../../common/security/static-egress.js";
import { env } from "../../config/env.js";
import { credentialAad } from "../credentials/credential.service.js";
import { hasCapability, type CredentialKind } from "../credentials/credential-policy.js";
import { MAX_TOOL_REQUEST_BYTES } from "./runtime-http-tool-client.js";
import { validateTemplate } from "./runtime-template.js";
import { freezeToolMessages, type ResolvedToolMessage } from "./runtime-tool-messages.js";
import {
  resolveTransferDestination, type ResolvedTransferDestination,
} from "../telephony/transfer/transfer-destination.js";
import { NO_SHARED_CONTEXT, type SharedToolContext, type ToolCallProtocol } from "./tool-call-codecs.js";
import {
  MAX_SYNCHRONOUS_TOOL_CALL_SECONDS,
  RUNTIME_SERVER_SIGNATURE_HEADER,
  TOOL_CALLS_RUNTIME_MESSAGE,
  destinationUrlHash,
  usesToolCallEnvelope,
  type ToolCallDestination,
  type ToolCallRoute,
} from "./tool-call-routing.js";
import { assistantSecretAad } from "../assistants/assistant-secret-aad.js";
import { phoneNumberServerHeaderAad } from "../phone-numbers/phone-number-secret.js";
import { readStoredPhoneNumberServer } from "../phone-numbers/phone-number-server.schemas.js";
import { MAX_ASYNC_TOOL_CALL_SECONDS } from "./async-tool-execution.js";
import { toParameterJsonSchema } from "../tools/parameter-schema.js";
import { aliasExpressionIssue } from "./response-alias.js";
import type { ToolRetryPolicy } from "./tool-retry.js";
import {
  toolVersionEnvelopeHash,
  toolVersionHeaderAad,
  verifyToolVersionSnapshot,
} from "../tools/tool-version-integrity.js";

/**
 * One reusable Tool, resolved to the exact immutable version this Call was admitted with, and
 * ready to execute.
 *
 * `headers` and `credential.secret` hold decrypted values. They exist only in trusted backend
 * memory while admission is preflighted or a worker executes one call: they are never returned
 * by an API, written to history/audit, logged, or placed in a model context.
 */
export type ResolvedRuntimeTool = {
  toolId: string;
  versionId: string;
  /** Model-visible name. */
  name: string;
  description: string;
  /** JSON Schema advertised to the model. */
  parameters: Record<string, unknown>;
  url: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  timeoutMs: number;
  headers: Record<string, string>;
  /** Server-owned inputs, kept separate so they can be templated and applied after model args. */
  staticFields: Array<{ key: string; type: "String" | "Number" | "Boolean" | "Object"; value: string }>;
  responseVariables: Array<{ name: string; type: "String" | "Number" | "Boolean" | "Object"; required: boolean }>;
  /** A path alias copies `from`; an expression alias renders `expression` over this response's extracted variables. */
  aliases: Array<{ from: string; to: string; expression?: string }>;
  encryptedPaths: string[];
  requireStaticEgress: boolean;
  credential: ResolvedRuntimeToolCredential | null;
  /** Whether the version is async. An async Tool speaks no `request-start` or `request-failed` line. */
  async: boolean;
  /** The version's lifecycle messages, frozen: what the caller hears around this Tool. */
  messages: ResolvedToolMessage[];
  /** How the call travels. Absent on versions published before protocols existed, which are `direct`. */
  protocol: ToolCallProtocol;
  /** The conversational context this Tool may share, before organization policy is applied. */
  sharedContext: SharedToolContext;
  /** Where an envelope is delivered, as admission routed it. Null for a direct Tool. */
  destination: ToolCallDestination | null;
  /**
   * The inherited Assistant Runtime Server's signing secret, decrypted. Null for every other
   * destination. Worker memory only, exactly like `headers` and `credential.secret`.
   */
  signingSecret: string | null;
  /** The version's retry policy. Absent or null means no retries. */
  retryPolicy?: ToolRetryPolicy | null;
  /** The version's rejection plan when it can refuse a call; absent or null never refuses. */
  rejectionPlan?: RejectionPlan | null;
};

/** Who a Call's inherited tool-call destinations belong to. */
export type ToolCallDestinationContext = { assistantId: string; phoneNumberId: string | null };

/** An inherited destination's CURRENT configuration and secrets, loaded once per resolution. */
type InheritedDestination = {
  url: string;
  timeoutSeconds: number;
  messages: readonly string[];
  headers: Record<string, string>;
  credentialId: string | null;
  credential: CredentialRow | undefined;
  signingSecret: string | null;
};

export type ResolvedRuntimeToolCredential = {
  id: string;
  kind: CredentialKind;
  secret: string;
  encryptionEnabled: boolean;
  tokenUrl: string | null;
  clientId: string | null;
  scope: string | null;
};

/** A binding the runtime refused to make executable, and why. Never carries secret material. */
export type UnresolvableRuntimeTool = {
  toolId: string;
  versionId: string;
  reason: string;
};

/**
 * A published voicemail Tool this runtime can perform: speak a message, then end the call.
 *
 * Deliberately a sibling of the HTTP shape rather than a variant of it. Nothing about a
 * voicemail -- no URL, no credential, no headers, no response mapping -- overlaps with an
 * outbound request, and widening that type would make every HTTP path handle a case it cannot
 * reach.
 */
export type ResolvedVoicemailTool = {
  toolId: string;
  versionId: string;
  name: string;
  description: string;
  /**
   * `custom` speaks `script`; `assistant` speaks the Assistant's own `voicemailMessage`, which
   * only the admitted snapshot knows; `skip` ends the call without leaving a message.
   */
  mode: "custom" | "assistant" | "skip";
  /** Liquid, rendered against the call's variable bag at the moment it is spoken. Empty for
   * `assistant`, whose text comes from the snapshot, and for `skip`. */
  script: string;
  /**
   * Wait for the mailbox to start recording (a beep, the silence after the greeting, or a bounded
   * wait) before leaving the message. Absent on resolutions frozen before it existed: off.
   */
  beepDetection?: boolean;
  /** The version's rejection plan when it can refuse a call; absent or null never refuses. */
  rejectionPlan?: RejectionPlan | null;
};

/**
 * A published in-call control Tool: an action the runtime performs on the call itself -- ending
 * it, sending keypad tones, transferring it -- rather than a request to somebody's server.
 * Carries the version's frozen lifecycle messages, so what the caller hears around it is what
 * was published.
 */
export type ResolvedControlTool = {
  toolId: string;
  versionId: string;
  name: string;
  description: string;
  messages: ResolvedToolMessage[];
  rejectionPlan?: RejectionPlan | null;
  control: ResolvedControl;
};

export type ResolvedControl =
  | { kind: "endCall" }
  /** Keypad tones on the caller's leg, sent as RTP telephone-events (RFC 4733). */
  | { kind: "dtmf" }
  /** Hand the caller to one of the published destinations. */
  | { kind: "transferCall"; destinations: ResolvedTransferDestination[] }
  /**
   * Send a text (T7 4b), as Vapi and Retell do. Recipient: `recipientTemplate` when set (a fixed
   * E.164 or a template such as {{customer.number}}; it overrides the model), otherwise the
   * number the model gives, otherwise the Call's customer. `fromNumber` is one of the
   * organization's numbers (null: the Call's own). A `messageTemplate` is the whole text,
   * otherwise the model writes it. Every send still passes opt-out, the outbound destination
   * rules (emergency, blocked ranges, allowlist), the daily cap and the per-call limit.
   */
  | { kind: "sms"; fromNumber: string | null; recipientTemplate: string | null; messageTemplate: string | null };

export type RuntimeToolResolution = {
  executable: ResolvedRuntimeTool[];
  voicemail: ResolvedVoicemailTool[];
  /** In-call control Tools. Absent on resolutions built before they existed: none. */
  control?: ResolvedControlTool[];
  unresolvable: UnresolvableRuntimeTool[];
};

type CredentialRow = typeof organizationCredentials.$inferSelect;

const HTTP_API_TYPES = new Set(["function", "apiRequest"]);
const BODY_METHODS = new Set(["POST", "PUT", "PATCH"]);
const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);
const RESERVED_RUNTIME_VARIABLES = new Set(["call.id", "runtime.sessionId"]);
const GENERATED_HEADERS = new Set([
  "connection", "content-length", "content-type", "host", "idempotency-key", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade",
]);

@Injectable()
export class RuntimeToolResolutionService {
  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
  ) {}

  /**
   * Resolves the Tools for one admitted Call.
   *
   * Reads the versions the CONTROL PLANE froze at admission rather than resolving them again.
   * Re-resolving `latest` here would let a Tool published mid-call change what the assistant
   * executes half way through a conversation, which is the whole reason the resolution is
   * durable in the first place.
   */
  async resolve(orgId: string, callId: string): Promise<RuntimeToolResolution> {
    const [resolution] = await this.database.db.select({
      toolVersions: callRuntimeResolutions.toolVersions,
      assistantId: callRuntimeResolutions.assistantId,
      phoneNumberId: calls.phoneNumberId,
    })
      .from(callRuntimeResolutions)
      .innerJoin(calls, and(eq(calls.orgId, callRuntimeResolutions.orgId), eq(calls.id, callRuntimeResolutions.callId)))
      .where(and(eq(callRuntimeResolutions.orgId, orgId), eq(callRuntimeResolutions.callId, callId)))
      .limit(1);
    return this.resolveAdmitted(
      orgId,
      resolution?.toolVersions ?? [],
      resolution ? { assistantId: resolution.assistantId, phoneNumberId: resolution.phoneNumberId } : null,
    );
  }

  /**
   * Resolves Tool versions that have not been frozen onto a Call yet.
   *
   * The same judgment `resolve` makes, for a caller that needs it BEFORE a Call exists -- a
   * Campaign refusing at create a target none of its contacts could ever run. One function, so
   * "would this execute?" can never be answered differently up front than at admission.
   */
  async resolveAdmitted(
    orgId: string,
    admitted: ReadonlyArray<{ toolId: string; toolVersionId: string; route?: ToolCallRoute }>,
    /** The Call's Assistant and phone number, for Tools whose calls inherit a destination. */
    destinations: ToolCallDestinationContext | null = null,
  ): Promise<RuntimeToolResolution> {
    if (admitted.length === 0) return { executable: [], voicemail: [], control: [], unresolvable: [] };

    const versionIds = admitted.map((entry) => entry.toolVersionId);
    const rows = await this.database.db.select().from(toolVersions).where(and(
      eq(toolVersions.orgId, orgId),
      inArray(toolVersions.id, versionIds),
    ));
    const byId = new Map(rows.map((row) => [row.id, row]));
    // Parse and integrity-check every present version before resolving any secret material.
    // Credential rows are then fetched in one org-scoped query rather than one round trip per
    // Tool; an Assistant can bind many Tools and admission sits on the caller's critical path.
    const snapshotById = new Map(rows.map((row) => [row.id, verifyToolVersionSnapshot(row)]));
    const credentialIds = [...new Set(
      [...snapshotById.values()].map((snapshot) => snapshot.credentialId).filter((id): id is string => Boolean(id)),
    )];
    const credentialRows = credentialIds.length > 0
      ? await this.database.db.select().from(organizationCredentials).where(and(
          eq(organizationCredentials.orgId, orgId),
          inArray(organizationCredentials.id, credentialIds),
        ))
      : [];
    const credentialsById = new Map(credentialRows.map((row) => [row.id, row]));

    const headerRows = await this.database.db.select().from(toolVersionHttpHeaders).where(and(
      eq(toolVersionHttpHeaders.orgId, orgId),
      inArray(toolVersionHttpHeaders.versionId, versionIds),
    )).orderBy(asc(toolVersionHttpHeaders.versionId), asc(toolVersionHttpHeaders.position));
    const headersByVersion = new Map<string, typeof headerRows>();
    for (const header of headerRows) {
      headersByVersion.set(header.versionId, [...(headersByVersion.get(header.versionId) ?? []), header]);
    }

    const executable: ResolvedRuntimeTool[] = [];
    const voicemail: ResolvedVoicemailTool[] = [];
    const control: ResolvedControlTool[] = [];
    const unresolvable: UnresolvableRuntimeTool[] = [];
    const modelNames = new Set<string>();
    const destinationCache = new Map<string, Promise<InheritedDestination | string>>();

    for (const entry of admitted) {
      const row = byId.get(entry.toolVersionId);
      if (!row) {
        // The admitted version is gone. Refusing is the only safe answer: substituting another
        // version would execute something the Call was never admitted with.
        unresolvable.push({ toolId: entry.toolId, versionId: entry.toolVersionId, reason: "admitted_version_missing" });
        continue;
      }
      if (row.toolId !== entry.toolId) {
        unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: "admitted_tool_identity_mismatch" });
        continue;
      }
      // Already integrity-checked in the preflight above. A stored version disagreeing with
      // its own hash throws for the whole resolution; it is not something to route around.
      const snapshot = snapshotById.get(row.id)!;

      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(snapshot.name)) {
        unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: "invalid_model_tool_name" });
        continue;
      }
      if (modelNames.has(snapshot.name)) {
        unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: "duplicate_model_tool_name" });
        continue;
      }
      modelNames.add(snapshot.name);

      // Every reusable Tool honours its rejection plan (P5). A stored plan that no longer parses is refused
      // here, before the Call starts, rather than silently never refusing anything.
      const rejectionPlan = frozenRejectionPlan((snapshot.document as { rejectionPlan?: unknown }).rejectionPlan);
      if (rejectionPlan === "invalid") {
        unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: "invalid_rejection_plan" });
        continue;
      }

      if (snapshot.apiType === "voicemail") {
        const refusal = voicemailRefusal(snapshot.document.voicemail);
        if (refusal) {
          unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: refusal });
          continue;
        }
        voicemail.push({
          toolId: entry.toolId,
          versionId: row.id,
          name: snapshot.name,
          description: snapshot.description,
          mode: snapshot.document.voicemail.mode as ResolvedVoicemailTool["mode"],
          script: snapshot.document.voicemail.script,
          ...(snapshot.document.voicemail.beepDetection ? { beepDetection: true } : {}),
          // Present only when the version can refuse a call, so a Tool without a plan resolves exactly as before.
          ...(rejectionPlan ? { rejectionPlan } : {}),
        });
        continue;
      }

      if (snapshot.apiType === "transferCall") {
        const lifecycle = freezeToolMessages(snapshot.document.messages);
        if ("refusal" in lifecycle) {
          unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: lifecycle.refusal });
          continue;
        }
        const destinations: ResolvedTransferDestination[] = [];
        let refusal: string | null = snapshot.document.destinations.length === 0 ? "transfer_no_destinations" : null;
        for (const [index, stored] of snapshot.document.destinations.entries()) {
          if (refusal) break;
          const resolved = resolveTransferDestination(stored, index);
          if (typeof resolved === "string") refusal = resolved;
          else if (destinations.some((existing) => existing.target === resolved.target)) refusal = "transfer_duplicate_destination";
          else destinations.push(resolved);
        }
        if (refusal) {
          unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: refusal });
          continue;
        }
        control.push({
          toolId: entry.toolId,
          versionId: row.id,
          name: snapshot.name,
          description: snapshot.description,
          messages: lifecycle.messages,
          ...(rejectionPlan ? { rejectionPlan } : {}),
          control: { kind: "transferCall", destinations },
        });
        continue;
      }

      if (snapshot.apiType === "sms") {
        const lifecycle = freezeToolMessages(snapshot.document.messages);
        if ("refusal" in lifecycle) {
          unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: lifecycle.refusal });
          continue;
        }
        const sms = snapshot.document.sms;
        // A preset recipient is a fixed E.164 or a template rendered per call; anything else is a
        // typo that would only ever fail, so it is refused before the Call starts.
        const to = sms.toNumber.trim();
        if (to !== "" && !/^\+[1-9][0-9]{6,14}$/.test(to) && !to.includes("{{")) {
          unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: "sms_to_number_invalid" });
          continue;
        }
        const from = sms.fromNumber.trim();
        if (from !== "" && !/^\+[1-9][0-9]{6,14}$/.test(from)) {
          unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: "sms_from_number_invalid" });
          continue;
        }
        control.push({
          toolId: entry.toolId,
          versionId: row.id,
          name: snapshot.name,
          description: snapshot.description,
          messages: lifecycle.messages,
          ...(rejectionPlan ? { rejectionPlan } : {}),
          control: {
            kind: "sms", fromNumber: from || null, recipientTemplate: to || null, messageTemplate: sms.messageBody.trim() || null,
          },
        });
        continue;
      }

      if (snapshot.apiType === "endCall" || snapshot.apiType === "dtmf") {
        // LiveKit carries keypad tones as RTP telephone-events. SIP INFO is not something this
        // media plane can send, and a menu waiting for INFO would silently never hear the digits.
        if (snapshot.apiType === "dtmf" && snapshot.document.dtmf.sendViaSipInfo) {
          unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: "dtmf_sip_info_unsupported" });
          continue;
        }
        const lifecycle = freezeToolMessages(snapshot.document.messages);
        if ("refusal" in lifecycle) {
          unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: lifecycle.refusal });
          continue;
        }
        control.push({
          toolId: entry.toolId,
          versionId: row.id,
          name: snapshot.name,
          description: snapshot.description,
          messages: lifecycle.messages,
          ...(rejectionPlan ? { rejectionPlan } : {}),
          control: { kind: snapshot.apiType },
        });
        continue;
      }

      if (!HTTP_API_TYPES.has(snapshot.apiType)) {
        unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: `unsupported_api_type:${snapshot.apiType}` });
        continue;
      }

      const fn = snapshot.document.fn;
      const protocol = fn.protocol ?? "direct";
      // A direct call keeps its original precedence, so every version published before protocols
      // existed resolves exactly as before. An envelope goes where admission routed it.
      let url = (fn.requestUrl || fn.serverUrl).trim();
      let destination: ToolCallDestination | null = null;
      let inherited: InheritedDestination | null = null;
      let timeoutMs = fn.timeoutSec * 1_000;
      if (usesToolCallEnvelope(snapshot.apiType, protocol)) {
        // A Call admitted before routing was frozen carries no route; its Tool can only have been
        // delivered to its own server.
        const route: ToolCallRoute | null = entry.route
          ?? (fn.serverUrl.trim() ? { destination: "tool", urlHash: destinationUrlHash(fn.serverUrl) } : null);
        if (!route) {
          unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: "no_tool_call_destination" });
          continue;
        }
        destination = route.destination;
        if (route.destination === "tool") {
          url = fn.serverUrl.trim();
          if (destinationUrlHash(url) !== route.urlHash) {
            unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: "tool_call_destination_changed" });
            continue;
          }
        } else {
          const loaded = await this.inheritedDestination(orgId, route.destination, destinations, destinationCache);
          if (typeof loaded === "string") {
            unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: loaded });
            continue;
          }
          // Revalidated against what admission routed to. Current secrets are only ever sent to
          // the URL they are configured for now, and only while the destination still subscribes.
          if (destinationUrlHash(loaded.url) !== route.urlHash) {
            unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: "tool_call_destination_changed" });
            continue;
          }
          if (!loaded.messages.includes(TOOL_CALLS_RUNTIME_MESSAGE)) {
            unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: "tool_call_destination_unsubscribed" });
            continue;
          }
          inherited = loaded;
          url = loaded.url.trim();
          // A caller waits in silence for a synchronous Tool, whatever the destination allows; an
          // async Tool is waited on by no one, up to its own ceiling.
          timeoutMs = Math.min(
            loaded.timeoutSeconds,
            snapshot.async ? MAX_ASYNC_TOOL_CALL_SECONDS : MAX_SYNCHRONOUS_TOOL_CALL_SECONDS,
          ) * 1_000;
        }
      }
      if (!url) {
        unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: "no_request_url" });
        continue;
      }
      if (!isPublicHttpsUrl(url)) {
        unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: "unsafe_request_url" });
        continue;
      }

      const headers: Record<string, string> = {};
      let headerFailure: string | null = null;
      // The frozen snapshot records a hash per header. Checking it binds the stored secret to
      // the version that published it, so a header swapped underneath an immutable version is
      // caught rather than executed.
      // An inherited destination sends ITS headers, never the Tool's: a Tool's secrets do not travel
      // to a server they were not configured for.
      const storedHeaders = inherited ? [] : (headersByVersion.get(row.id) ?? []);
      if (!inherited && storedHeaders.length !== snapshot.headers.length) {
        unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: "header_count_mismatch" });
        continue;
      }
      for (const [position, header] of storedHeaders.entries()) {
        const envelope = {
          ciphertext: header.valueCiphertext,
          iv: header.valueIv,
          tag: header.valueTag,
          keyVersion: header.keyVersion,
        };
        const expected = snapshot.headers[position];
        if (
          !expected
          || header.toolId !== entry.toolId
          || header.position !== position
          || header.name !== expected.name
          // Row against snapshot: both written at publication, neither touched by
          // re-encryption, so this still catches a row disagreeing with its frozen version.
          //
          // The snapshot is deliberately NOT compared against the live ciphertext any more.
          // That check made key rotation and published Tool versions mutually exclusive, and
          // defended nothing the AAD does not: `toolVersionHeaderAad` binds each ciphertext to
          // this exact organization, Tool, version and header row, so anything moved from
          // elsewhere fails authentication when decrypted a few lines below.
          || header.encryptedValueHash !== expected.encryptedValueHash
        ) {
          headerFailure = "header_envelope_mismatch";
          break;
        }
        const value = this.encryption.decrypt({ ...envelope }, toolVersionHeaderAad(orgId, row.toolId, row.id, header.id));
        // Re-checked after decryption: the stored value was validated when written, but the
        // request is built from what comes back, and that is what must be safe.
        if (!isSafeHttpFieldName(header.name) || !isSafeHttpFieldValue(value)) {
          headerFailure = "unsafe_header";
          break;
        }
        const normalized = header.name.toLowerCase();
        if (GENERATED_HEADERS.has(normalized)) {
          headerFailure = "reserved_header";
          break;
        }
        if (Object.keys(headers).some((name) => name.toLowerCase() === normalized)) {
          headerFailure = "duplicate_header";
          break;
        }
        headers[header.name] = value;
      }
      if (headerFailure) {
        unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: headerFailure });
        continue;
      }
      if (inherited) Object.assign(headers, inherited.headers);

      // An attached credential is the customer saying this endpoint requires authentication.
      // Sending the request without it would be worse than not sending it at all: it looks
      // like a working integration while every call is rejected or, on a permissive endpoint,
      // succeeds as an anonymous caller.
      let credential: ResolvedRuntimeToolCredential | null = null;
      // Destination-scoped: an inherited destination authenticates with its own credential.
      const credentialId = inherited ? inherited.credentialId : snapshot.credentialId;
      if (credentialId) {
        const resolvedCredential = this.resolveCredential(
          orgId,
          credentialId,
          headers,
          inherited ? inherited.credential : credentialsById.get(credentialId),
        );
        if (typeof resolvedCredential === "string") {
          unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: resolvedCredential });
          continue;
        }
        credential = resolvedCredential;
      }

      const staticFields: ResolvedRuntimeTool["staticFields"] = [];
      let staticFailure: string | null = null;
      let staticValueBytes = 0;
      const staticKeys = new Set<string>();
      for (const field of fn.staticBodyFields) {
        const key = field.key.trim();
        if (!key || FORBIDDEN_PATH_SEGMENTS.has(key) || staticKeys.has(key)) {
          staticFailure = "invalid_static_body_field";
          break;
        }
        staticKeys.add(key);
        staticValueBytes += Buffer.byteLength(key, "utf8") + Buffer.byteLength(field.value, "utf8");
        if (staticValueBytes > MAX_TOOL_REQUEST_BYTES) {
          staticFailure = "static_body_fields_too_large";
          break;
        }
        const coerced = field.value.includes("{{") ? field.value : coerceStaticField(field.type, field.value);
        // A field the customer configured but that cannot be represented would make every
        // request wrong. Refusing at admission beats sending a malformed body on a live call.
        if (coerced === INVALID) {
          staticFailure = "invalid_static_body_field";
          break;
        }
        if (typeof coerced === "string" && !hasSupportedTemplates(coerced)) {
          staticFailure = "unsupported_static_template";
          break;
        }
        staticFields.push({ key, type: field.type, value: field.value });
      }
      if (staticFailure) {
        unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: staticFailure });
        continue;
      }

      const responseVariables = fn.responseVariables.map((variable) => ({
        name: normalizeDataPath(variable.name.trim()),
        type: variable.type,
        required: variable.required,
      }));
      if (
        !uniqueNonEmpty(responseVariables.map((variable) => variable.name))
        || responseVariables.some((variable) =>
          !isSafeDataPath(variable.name) || RESERVED_RUNTIME_VARIABLES.has(variable.name)
        )
      ) {
        unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: "invalid_response_variables" });
        continue;
      }
      const aliases = fn.aliases.map((alias) => ({
        from: normalizeDataPath(alias.from.trim()),
        to: alias.to.trim(),
        ...(alias.expression?.trim() ? { expression: alias.expression } : {}),
      }));
      if (
        !uniqueNonEmpty(aliases.map((alias) => alias.to))
        || aliases.some((alias) =>
          // Exactly one source: a response path, or an expression over this response's variables.
          (alias.expression
            ? alias.from !== "" || aliasExpressionIssue(alias.expression, responseVariables.map((variable) => variable.name)) !== null
            : !isSafeDataPath(alias.from))
          || !isSafeVariableName(alias.to)
          || RESERVED_RUNTIME_VARIABLES.has(alias.to)
          || responseVariables.some((variable) => variable.name === alias.to)
        )
      ) {
        unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: "invalid_response_aliases" });
        continue;
      }

      const encryptedPaths = fn.encryptedPaths.map((path) => normalizeDataPath(path.trim()));
      if (
        !uniqueNonEmpty(encryptedPaths)
        || encryptedPaths.some((path) => !isSafeDataPath(path))
        || hasOverlappingPaths(encryptedPaths)
      ) {
        unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: "invalid_encrypted_paths" });
        continue;
      }
      if (encryptedPaths.length > 0 && inherited) {
        // The encryption key belongs to the Tool's own credential, which never travels to an
        // inherited destination -- so the Tool cannot protect those fields there.
        unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: "encrypted_paths_require_tool_server" });
        continue;
      }
      if (encryptedPaths.length > 0 && !BODY_METHODS.has(fn.httpMethod)) {
        unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: "encrypted_paths_require_body_method" });
        continue;
      }
      if (encryptedPaths.length > 0 && !credential?.encryptionEnabled) {
        unresolvable.push({
          toolId: entry.toolId,
          versionId: row.id,
          reason: !credential ? "encryption_credential_required" : "credential_encryption_disabled",
        });
        continue;
      }
      const config = env();
      const staticEgress = parseStaticEgressConfiguration({
        proxyUrl: config.OUTBOUND_STATIC_EGRESS_PROXY_URL,
        advertisedPublicAddresses: config.OUTBOUND_STATIC_EGRESS_PUBLIC_ADDRESSES,
      });
      if (fn.staticIps && !staticEgress) {
        unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: "static_egress_unavailable" });
        continue;
      }

      // Nested properties, array items, bounded patterns and advertised formats (P4). A flat block
      // builds exactly the schema it always did.
      const parameterSchema = toParameterJsonSchema(snapshot.document.parameters, snapshot.strict);
      if (!parameterSchema) {
        unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: "invalid_parameter_schema" });
        continue;
      }

      /**
       * On a STRICT Tool, an encrypted path must name a field the Tool can actually send.
       *
       * Every other check here is about the path being well formed; none of them catch a
       * TYPO. `card.numbr` is unique, syntactically valid, non-overlapping and on a body
       * method -- and at runtime it simply does not match, so the field the customer meant to
       * protect is transmitted in plaintext while the configuration says it is encrypted.
       * Nothing in the request or the response reveals that.
       *
       * The runtime cannot tell a typo from an optional argument the model did not supply,
       * because both are just an absent path. Admission can -- but only when the schema is
       * closed. A non-strict Tool publishes `additionalProperties: true`, so the model may
       * legitimately send fields nobody enumerated, and refusing those would turn away valid
       * configurations to catch a typo. Strict Tools are exactly the ones where the declared
       * parameters plus the static fields are the complete set.
       */
      if (parameterSchema.additionalProperties === false) {
        const sendableFields = new Set([
          ...Object.keys((parameterSchema.properties ?? {}) as Record<string, unknown>),
          ...staticFields.map((field) => field.key),
        ]);
        const undeclared = encryptedPaths.filter((path) => !sendableFields.has(path.split(".")[0]!));
        if (undeclared.length > 0) {
          unresolvable.push({
            toolId: entry.toolId,
            versionId: row.id,
            // Path NAMES only. They are customer configuration, not customer data.
            reason: `encrypted_path_not_declared:${undeclared.join(",")}`,
          });
          continue;
        }
      }

      // An async Tool's result never reaches the conversation, so a version published before
      // publish refused a response contract on one cannot execute it honestly: refuse, by name.
      if (snapshot.async && (responseVariables.length > 0 || aliases.length > 0)) {
        unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: "async_tool_response_contract" });
        continue;
      }

      const lifecycle = freezeToolMessages(snapshot.document.messages);
      if ("refusal" in lifecycle) {
        unresolvable.push({ toolId: entry.toolId, versionId: row.id, reason: lifecycle.refusal });
        continue;
      }

      executable.push({
        toolId: entry.toolId,
        versionId: row.id,
        name: snapshot.name,
        description: snapshot.description,
        parameters: parameterSchema,
        url,
        method: fn.httpMethod,
        timeoutMs,
        headers,
        staticFields,
        responseVariables,
        aliases,
        encryptedPaths,
        requireStaticEgress: fn.staticIps,
        credential,
        async: snapshot.async,
        messages: lifecycle.messages,
        protocol,
        sharedContext: fn.sharedContext ?? NO_SHARED_CONTEXT,
        destination,
        signingSecret: inherited?.signingSecret ?? null,
        retryPolicy: fn.retryPolicy ?? null,
        ...(rejectionPlan ? { rejectionPlan } : {}),
      });
    }

    return { executable, voicemail, control, unresolvable };
  }

  /**
   * An inherited destination's CURRENT configuration and secrets, loaded at most once per
   * resolution however many Tools inherit it.
   *
   * Current rather than versioned on purpose: a destination's credential, header values and signing
   * secret are live secrets, so rotation and revocation apply to the next resolution. The caller
   * revalidates the URL and subscription against the frozen route before any of it is used.
   */
  private inheritedDestination(
    orgId: string,
    destination: Exclude<ToolCallDestination, "tool">,
    context: ToolCallDestinationContext | null,
    cache: Map<string, Promise<InheritedDestination | string>>,
  ): Promise<InheritedDestination | string> {
    if (!context) return Promise.resolve("no_tool_call_destination");
    let loaded = cache.get(destination);
    if (!loaded) {
      loaded = destination === "assistant_runtime_server"
        ? this.loadAssistantRuntimeServer(orgId, context.assistantId)
        : this.loadPhoneNumberServer(orgId, context.phoneNumberId);
      cache.set(destination, loaded);
    }
    return loaded;
  }

  private async loadAssistantRuntimeServer(orgId: string, assistantId: string): Promise<InheritedDestination | string> {
    const [assistant] = await this.database.db.select({
      runtimeServer: assistants.runtimeServer,
      credentialId: assistants.runtimeServerCredentialId,
    }).from(assistants).where(and(
      eq(assistants.orgId, orgId),
      eq(assistants.id, assistantId),
      isNull(assistants.deletedAt),
    )).limit(1);
    if (!assistant) return "tool_call_destination_missing";

    // Header values and the signing secret share the Assistant's own AAD.
    const aad = assistantSecretAad(orgId, assistantId);
    const headerRows = await this.database.db.select().from(assistantRuntimeServerHeaders).where(and(
      eq(assistantRuntimeServerHeaders.orgId, orgId),
      eq(assistantRuntimeServerHeaders.assistantId, assistantId),
    )).orderBy(asc(assistantRuntimeServerHeaders.position));
    const headers = this.destinationHeaders(assistant.runtimeServer.headerNames, headerRows, aad);
    if (typeof headers === "string") return headers;

    const [secret] = await this.database.db.select().from(assistantSecrets).where(and(
      eq(assistantSecrets.orgId, orgId),
      eq(assistantSecrets.assistantId, assistantId),
    )).limit(1);
    let signingSecret: string | null = null;
    if (secret) {
      const parts = [secret.serverUrlSecretCiphertext, secret.serverUrlSecretIv, secret.serverUrlSecretTag];
      const present = parts.filter((part) => typeof part === "string" && part.length > 0).length;
      if (present !== 0 && present !== 3) return "destination_secret_incomplete";
      if (present === 3) {
        signingSecret = this.encryption.decrypt({
          ciphertext: secret.serverUrlSecretCiphertext!,
          iv: secret.serverUrlSecretIv!,
          tag: secret.serverUrlSecretTag!,
          keyVersion: secret.keyVersion,
        }, aad);
      }
    }

    return {
      url: assistant.runtimeServer.url,
      timeoutSeconds: assistant.runtimeServer.timeoutSeconds,
      messages: assistant.runtimeServer.messages,
      headers,
      credentialId: assistant.credentialId,
      credential: await this.credentialRow(orgId, assistant.credentialId),
      signingSecret,
    };
  }

  private async loadPhoneNumberServer(orgId: string, phoneNumberId: string | null): Promise<InheritedDestination | string> {
    // Admission only routes here for a Call placed through a number, and the database refuses a
    // phone number route on any other Call; reaching this without one is still a refusal.
    if (!phoneNumberId) return "no_tool_call_destination";
    const [number] = await this.database.db.select({
      server: phoneNumbers.server,
      credentialId: phoneNumbers.serverCredentialId,
    }).from(phoneNumbers).where(and(
      eq(phoneNumbers.orgId, orgId),
      eq(phoneNumbers.id, phoneNumberId),
      isNull(phoneNumbers.deletedAt),
    )).limit(1);
    if (!number) return "tool_call_destination_missing";

    const stored = readStoredPhoneNumberServer(number.server);
    const headerRows = await this.database.db.select().from(phoneNumberServerHeaders).where(and(
      eq(phoneNumberServerHeaders.orgId, orgId),
      eq(phoneNumberServerHeaders.phoneNumberId, phoneNumberId),
    )).orderBy(asc(phoneNumberServerHeaders.position));
    const headers = this.destinationHeaders(stored.headerNames, headerRows, phoneNumberServerHeaderAad(orgId, phoneNumberId));
    if (typeof headers === "string") return headers;

    return {
      url: stored.url,
      timeoutSeconds: stored.timeoutSeconds,
      messages: stored.messages,
      headers,
      credentialId: number.credentialId,
      credential: await this.credentialRow(orgId, number.credentialId),
      // A phone number server has no signing secret; its credential is its authentication.
      signingSecret: null,
    };
  }

  /** A destination's header values, decrypted and re-checked, in the order its configuration names them. */
  private destinationHeaders(
    names: readonly string[],
    rows: ReadonlyArray<{ name: string; valueCiphertext: string; valueIv: string; valueTag: string; keyVersion: number }>,
    aad: string,
  ): Record<string, string> | string {
    // The configuration and the secret rows are written together; disagreeing means one changed
    // without the other, and sending a half-updated header set would be guessing.
    if (rows.length !== names.length || rows.some((row, position) => row.name !== names[position])) {
      return "destination_header_mismatch";
    }
    const headers: Record<string, string> = {};
    for (const row of rows) {
      const value = this.encryption.decrypt({
        ciphertext: row.valueCiphertext,
        iv: row.valueIv,
        tag: row.valueTag,
        keyVersion: row.keyVersion,
      }, aad);
      if (!isSafeHttpFieldName(row.name) || !isSafeHttpFieldValue(value)) return "unsafe_header";
      const normalized = row.name.toLowerCase();
      if (GENERATED_HEADERS.has(normalized) || normalized === RUNTIME_SERVER_SIGNATURE_HEADER) return "reserved_header";
      if (Object.keys(headers).some((name) => name.toLowerCase() === normalized)) return "duplicate_header";
      headers[row.name] = value;
    }
    return headers;
  }

  private async credentialRow(orgId: string, credentialId: string | null): Promise<CredentialRow | undefined> {
    if (!credentialId) return undefined;
    const [row] = await this.database.db.select().from(organizationCredentials).where(and(
      eq(organizationCredentials.orgId, orgId),
      eq(organizationCredentials.id, credentialId),
    )).limit(1);
    return row;
  }

  /** Resolves one credential to its typed runtime contract, or a secret-free refusal reason. */
  private resolveCredential(
    orgId: string,
    credentialId: string,
    headers: Record<string, string>,
    credential: CredentialRow | undefined,
  ): ResolvedRuntimeToolCredential | string {
    if (!credential || credential.deletedAt) return "credential_missing";
    if (!hasCapability({
      family: credential.family,
      providerKey: credential.providerKey,
      kind: credential.kind,
    }, "tool_auth")) return "credential_lacks_tool_auth_capability";
    // No key-version guard: the keyring raises for a version this deployment does not hold, and
    // rejecting a rotated credential it CAN decrypt was the defect, not the protection.
    // Two sources of authentication is ambiguous configuration, and guessing which one the
    // customer meant is how a request goes out with the wrong identity.
    if (
      (credential.kind === "bearer" || credential.kind === "oauth2")
      && Object.keys(headers).some((name) => name.toLowerCase() === "authorization")
    ) {
      return "credential_conflicts_with_header";
    }

    const secret = this.encryption.decrypt({
      ciphertext: credential.clientSecretCiphertext,
      iv: credential.clientSecretIv,
      tag: credential.clientSecretTag,
      keyVersion: credential.keyVersion,
    }, credentialAad(orgId, credential.id));
    if (!isSafeHttpFieldValue(secret)) return "credential_value_unsafe";
    if (credential.kind === "oauth2" && (!credential.tokenUrl || !credential.clientId)) {
      return "oauth2_configuration_incomplete";
    }
    if (
      credential.kind === "oauth2"
      && (
        !isPublicHttpsUrl(credential.tokenUrl!)
        || credential.clientId!.includes(":")
        || !/^[\x21-\x7E]{1,512}$/.test(credential.clientId!)
      )
    ) return "oauth2_configuration_unsafe";
    if (credential.kind === "hmac" && Object.keys(headers).some((name) => name.toLowerCase().startsWith("x-acalys-"))) {
      return "credential_conflicts_with_header";
    }
    return {
      id: credential.id,
      kind: credential.kind,
      secret,
      encryptionEnabled: credential.encryptionEnabled,
      tokenUrl: credential.tokenUrl,
      clientId: credential.clientId,
      scope: credential.scope,
    };
  }
}

/** Sentinel for a static field whose declared type its value cannot satisfy. */
const INVALID = Symbol("invalid-static-field");

/**
 * Coerces one configured static field to its declared type.
 *
 * The value is stored as text whatever the type says, so this is where "Number" actually
 * becomes a number. Getting it wrong silently would send `"3"` where an endpoint expects `3`.
 */
function coerceStaticField(type: "String" | "Number" | "Boolean" | "Object", value: string): unknown {
  if (type === "String") return value;
  if (type === "Number") {
    const parsed = Number(value.trim());
    return value.trim() && Number.isFinite(parsed) ? parsed : INVALID;
  }
  if (type === "Boolean") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
    return INVALID;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : INVALID;
  } catch {
    return INVALID;
  }
}

function uniqueNonEmpty(values: string[]): boolean {
  const normalized = values.map((value) => value.trim());
  return normalized.every(Boolean) && new Set(normalized).size === normalized.length;
}

function isSafeVariableName(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_.-]{0,255}$/.test(value)
    && value.split(".").every((part) => !FORBIDDEN_PATH_SEGMENTS.has(part));
}

function isSafeDataPath(value: string): boolean {
  const normalized = normalizeDataPath(value);
  return normalized.length > 0
    && normalized.length <= 512
    && normalized.split(".").every((part) =>
      /^(?:[A-Za-z_][A-Za-z0-9_-]*|0|[1-9][0-9]*)$/.test(part)
      && !FORBIDDEN_PATH_SEGMENTS.has(part),
    );
}

function normalizeDataPath(value: string): string {
  return value.startsWith("$.") ? value.slice(2) : value;
}

function hasOverlappingPaths(paths: string[]): boolean {
  const parts = paths.map((path) => path.split("."));
  return parts.some((path, index) => parts.some((other, otherIndex) =>
    index !== otherIndex
    && path.length < other.length
    && path.every((segment, position) => segment === other[position]),
  ));
}

function hasSupportedTemplates(value: string): boolean {
  const withoutSupported = value.replace(/{{\s*[A-Za-z_][A-Za-z0-9_.-]{0,255}\s*}}/g, "");
  return !withoutSupported.includes("{{") && !withoutSupported.includes("}}");
}

/**
 * Why a published voicemail Tool cannot run here, or null when it can.
 *
 * Each refusal is a mode this runtime would otherwise have to fake. Refused at admission, where
 * the cost is one Call that never starts with a reason naming the Tool, rather than on the
 * voicemail itself -- a recording that cannot be taken back.
 */
export function voicemailRefusal(config: { mode: string; script: string; beepDetection: boolean }): string | null {
  // `assistant` mode is judged where its text lives -- on the admitted Assistant snapshot, which
  // this resolution cannot see. `runtimeToolSetIssues` refuses it when no message is authored.
  // Beep detection is honoured by the runtime's own audio analysis of the callee's leg
  // (`RecordingCueWaiter`), so it no longer depends on a carrier signal and is never refused.
  if (config.mode === "skip" || config.mode === "assistant") return null;
  if (config.mode !== "custom") return "voicemail_mode_unsupported";
  if (config.script.trim() === "") return "voicemail_script_empty";
  if (!validateTemplate(config.script).valid) return "voicemail_script_invalid";
  return null;
}

/**
 * The rejection plan a version runs with: null when it can never refuse (absent, or `never`), the parsed
 * plan when it can, and "invalid" when the stored value no longer parses.
 */
export function frozenRejectionPlan(raw: unknown): RejectionPlan | null | "invalid" {
  if (raw === undefined || raw === null) return null;
  const parsed = RejectionPlanSchema.safeParse(raw);
  if (!parsed.success) return "invalid";
  return parsed.data.mode === "on-condition" ? parsed.data : null;
}
