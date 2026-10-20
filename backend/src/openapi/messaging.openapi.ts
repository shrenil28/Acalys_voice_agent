import { MESSAGING_PURPOSES, CONSENT_PURPOSES } from "../modules/messaging/compliance/messaging-purpose.js";
import { CONSENT_EVENT_KINDS, CONSENT_EVENT_SOURCES, SYSTEM_OBSERVED_SOURCES } from "../modules/messaging/compliance/consent-ledger.js";
import { REGISTRATION_SOURCES, REGISTRATION_STATUSES, REGISTRATION_TYPES } from "../modules/messaging/compliance/registration-domain.js";

const error = (description: string) => ({ description,
  content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } } });
const common = { tags: ["Messages"], security: [{ DashboardSession: [] }] };
const message = (description: string) => ({ description,
  content: { "application/json": { schema: { $ref: "#/components/schemas/SmsMessage" } } } });
const carrierForbidden = {
  description: "The request could not be proven to come from the Twilio account that owns this registration. Identical for an unknown registration or message, so the route reveals nothing.",
  content: { "text/plain": { schema: { type: "string" } } },
};
const carrierUnavailable = {
  description: "Acalys could not decide (no public base URL, or the database is unreachable). Twilio retries.",
  content: { "text/plain": { schema: { type: "string" } } },
};

export const MESSAGING_PATHS: Record<string, any> = {
  "/dashboard/v1/messages": {
    post: { ...common, summary: "Send an SMS from one of the organization's numbers",
      description: "Sends one SMS (no media) from one of the organization's numbers with SMS turned on. Requires phone_number:write and an Idempotency-Key: a retry with the same key and body returns the same message, never a second text; the same key with a different body is 409 IDEMPOTENCY_CONFLICT.\n\nIn order, before anything is sent: the number exists; its provider, country and sender class have an implemented SMS capability (SMS_PROVIDER_UNAVAILABLE; see the number's smsCapability); SMS is on for it (SMS_NOT_ENABLED_ON_NUMBER) and it can send (SMS_OUTBOUND_UNSUPPORTED); for a provider that routes a sender's inbound texts through a messaging profile Acalys owns (Telnyx), the sender is confirmed on it, so a reply such as STOP reaches Acalys (SMS_ENDPOINT_INBOUND_ROUTE_NOT_READY, retryable); the compliance gate allows it: the recipient has not opted out of this organization's texts by STOP, a plain request such as \"stop texting me\", or an earlier provider refusal (SMS_RECIPIENT_OPTED_OUT), nor of this purpose (SMS_RECIPIENT_SUPPRESSED; an unstated purpose counts any purpose's revocation), and the messaging policy of the recipient's and the sender's country allows it (SMS_CONSENT_REQUIRED, SMS_PURPOSE_UNSUPPORTED, SMS_REGISTRATION_REQUIRED, SMS_REGISTRATION_PENDING, SMS_REGISTRATION_REJECTED, SMS_REGISTRATION_SUSPENDED, SMS_COMPLIANCE_ACTION_REQUIRED, SMS_COMPLIANCE_POLICY_UNAVAILABLE; details carry decisionId, the decision code, policyId, policyVersion, reason codes, remediation and, for the US and India, the jurisdiction's own requirement code in details.requirement, such as US_A2P_CAMPAIGN_PENDING or INDIA_TEMPLATE_VARIABLE_TYPE_MISMATCH).\n\nIndia (SMS phase 4A): an Indian recipient is texted only from a registered DLT Header (endpointId), only with a registered template and its values (template, never body), and never through any other sender as a fallback. A Header whose checks all pass is refused 409 INDIA_DELIVERY_PROVIDER_REQUIRED: no India delivery provider is integrated yet, and nothing is recorded or sent. The organization's SMS policy is on (SMS_NOT_ENABLED), the destination is allowed (EMERGENCY_NUMBER_REFUSED, OUTBOUND_DESTINATION_NOT_ALLOWED) and today's cap is not reached (SMS_DAILY_CAP_REACHED). The message is recorded, with the decision that allowed it, before the provider is asked; the gate decides again just before the provider is asked, and a message stopped there is failed with failureCode recipient_opted_out or compliance_blocked and never sent.\n\nThe response says what became of the request: queued (the provider took it), failed with a closed failureCode (the provider refused it; nothing was sent), or outcome_unknown (no answer: it may have been sent, and is never sent again; the delivery report settles it). Delivery is reported later through state and the sms_message.status_changed event.\n\nSender registration (US A2P 10DLC, toll-free verification, India DLT) is the customer's responsibility; an unregistered sender fails with sender_not_registered. SMS is implemented over Twilio and, for US senders, Telnyx; both are proven against fakes of their APIs, not yet certified on the live network.",
      parameters: [{ name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", minLength: 1, maxLength: 255 } }],
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/SendSmsInput" } } } },
      responses: { "201": message("Recorded, and sent or refused as `state` says"), "400": error("Missing or invalid Idempotency-Key"),
        "401": error("Authentication required"), "403": error("Insufficient permissions, or SMS not enabled for the organization"),
        "404": error("Number not found"), "409": error("SMS unavailable on this number, a sender registration that is not usable, or idempotency conflict"),
        "422": error("Validation failed, recipient opted out, consent required, or destination not allowed"), "429": error("Daily SMS cap reached"),
        "503": error("This deployment cannot send SMS yet, or messaging policy could not be evaluated") },
    },
    get: { ...common, summary: "List SMS messages", parameters: [
      { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 50 } },
      { name: "after", in: "query", schema: { type: "string", maxLength: 100 } },
      { name: "phoneNumberId", in: "query", schema: { type: "string", maxLength: 100 } },
    ], responses: { "401": error("Authentication required"), "403": error("Insufficient permissions"), "422": error("Validation failed"),
      "200": { description: "Newest first", content: { "application/json": { schema: {
        type: "object", additionalProperties: false, required: ["items", "nextCursor"],
        properties: { items: { type: "array", items: { $ref: "#/components/schemas/SmsMessage" } }, nextCursor: { type: ["string", "null"] } },
      } } } } } },
  },
  "/dashboard/v1/messages/preview": {
    post: { ...common, summary: "Preview an SMS without sending it",
      description: "The same request as a send, judged in full and rolled back: the rendered body (from its template, when it names one), its encoding (GSM-7 or UCS-2) and segments, failed template slots by key and code, the compliance decision (with the error a send would get), the organization's SMS policy, and whether a provider can carry it (transport). sent is always false; nothing is sent, reserved or recorded. Requires phone_number:write.",
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/SendSmsInput" } } } },
      responses: { "200": { description: "The preview", content: { "application/json": { schema: { type: "object" } } } },
        "401": error("Authentication required"), "403": error("Insufficient permissions"), "404": error("Sender or template not found"),
        "409": error("Sender unavailable"), "422": error("Validation failed") } },
  },
  "/dashboard/v1/messages/{id}": {
    get: { ...common, summary: "Get an SMS message", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      responses: { "200": message("The message"), "401": error("Authentication required"), "403": error("Insufficient permissions"), "404": error("Not found") } },
  },
  "/carrier/twilio/sms/{phoneNumberId}": {
    post: { tags: ["Telephony"], summary: "Twilio inbound SMS webhook",
      description: "Where Twilio delivers texts for a number with SMS turned on (Acalys sets the number's SmsUrl only then, and takes back only its own). Authenticated like the voice webhook: X-Twilio-Signature over the canonical public URL and the whole form body, by the credential of the registration the path names, from that registration's own account. Recorded once per MessageSid. A whole-message STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, OPTOUT or REVOKE opts the sender out of this organization's texts; START, YES or UNSTOP opts back in. Acalys answers with empty TwiML and sends no reply of its own: Twilio's opt-out replies stay in force.",
      parameters: [{ name: "phoneNumberId", in: "path", required: true, schema: { type: "string" } }],
      requestBody: { required: true, content: { "application/x-www-form-urlencoded": { schema: { type: "object",
        properties: { MessageSid: { type: "string" }, AccountSid: { type: "string" }, From: { type: "string" }, To: { type: "string" }, Body: { type: "string" } },
        required: ["MessageSid", "AccountSid", "From", "To"] } } } },
      responses: { "200": { description: "Empty TwiML", content: { "text/xml": { schema: { type: "string" } } } },
        "403": carrierForbidden, "503": carrierUnavailable },
    },
  },
  "/carrier/telnyx/messaging/{bindingId}": {
    post: { tags: ["Telephony"], summary: "Telnyx messaging profile webhook (inbound SMS)",
      description: "The webhook of the messaging profile Acalys owns in a Telnyx account; every sender of that account is assigned to it, so its inbound texts arrive here. Authenticated before anything is parsed: telnyx-signature-ed25519 over `telnyx-timestamp|body` (the exact bytes) by the public key of the account the path's profile belongs to, the timestamp within five minutes. The text is attributed only to that account's own sender at the `to` address. Recorded once per Telnyx message id; a redelivered event (same signed id) is answered without being read again. STOP-family keywords, plain requests to stop, and Telnyx's own opt-out signal (autoresponse_type STOP) revoke this organization's texts to the sender; only the recipient's own START resubscribes. Other events (Acalys' delivery reports go to their own route) are acknowledged and ignored.",
      parameters: [{ name: "bindingId", in: "path", required: true, schema: { type: "string" } }],
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", description: "A Telnyx v2 event: data.event_type message.received, data.id, data.payload." } } } },
      responses: { "200": { description: "Recorded, already recorded, or not a text for this account's senders" }, "403": carrierForbidden, "503": carrierUnavailable },
    },
  },
  "/carrier/telnyx/sms-status/{endpointId}/{messageId}": {
    post: { tags: ["Telephony"], summary: "Telnyx SMS delivery report",
      description: "The per-message webhook_url Acalys names when it sends over Telnyx (use_profile_webhooks false), so a report reaches the row it belongs to even when the send's own answer was lost. Authenticated by the Ed25519 signature of the account the path's sender belongs to, within five minutes. message.sent and message.finalized move the message forward only (a late `sent` cannot rewind `delivered`); Telnyx's numeric error code is kept beside a closed failureCode, and 40300 (blocked by the recipient's STOP) is an opt-out. Processed once per signed event id.",
      parameters: [
        { name: "endpointId", in: "path", required: true, schema: { type: "string" } },
        { name: "messageId", in: "path", required: true, schema: { type: "string" } },
      ],
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", description: "A Telnyx v2 event: data.event_type message.sent or message.finalized." } } } },
      responses: { "200": { description: "Applied, or ignored as a duplicate or out-of-order report" }, "403": carrierForbidden, "503": carrierUnavailable },
    },
  },
  "/carrier/exotel/sms-status/{endpointId}/{messageId}/{token}": {
    post: { tags: ["Telephony"], summary: "Exotel SMS delivery report",
      description: "The per-message StatusCallback Acalys names when it sends an India DLT text over Exotel (SMS phase 4B). Exotel documents no signature or secret for it, so the path carries a random per-message token whose SHA-256 only that message holds: checked in constant time, against that message's endpoint, provider and seven-day lifetime, then the form must name the endpoint's own Exotel account (AccountSid, when present), the message's SmsSid and its recipient. A capability, not a signature. Moves the message forward only; a DND refusal (failed-dnd, 23005) is a recipient_preference_blocked failure and an expiring observation, never an opt-out; DLT failures (231xx, 2308x) are permanent. The token is never logged.",
      parameters: [
        { name: "endpointId", in: "path", required: true, schema: { type: "string" } },
        { name: "messageId", in: "path", required: true, schema: { type: "string" } },
        { name: "token", in: "path", required: true, schema: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" } },
      ],
      requestBody: { required: true, content: { "application/x-www-form-urlencoded": { schema: { type: "object",
        properties: { SmsSid: { type: "string" }, AccountSid: { type: "string" }, To: { type: "string" }, Status: { type: "string" }, DetailedStatus: { type: "string" }, DetailedStatusCode: { type: "string" }, SmsUnits: { type: "string" } },
        required: ["SmsSid", "Status"] } } } },
      responses: { "200": { description: "Applied, or ignored as a duplicate, out-of-order or foreign report" }, "403": carrierForbidden, "503": carrierUnavailable },
    },
  },
  "/carrier/twilio/sms-status/{phoneNumberId}/{messageId}": {
    post: { tags: ["Telephony"], summary: "Twilio SMS delivery report",
      description: "The StatusCallback Acalys names when it sends a message, so a report reaches the row it belongs to even when the send's own answer was lost. Same authentication as the inbound route. Moves the message forward only (a late `sent` cannot rewind `delivered`), records Twilio's numeric ErrorCode beside a closed failureCode, and treats 21610 (unsubscribed) as an opt-out.",
      parameters: [
        { name: "phoneNumberId", in: "path", required: true, schema: { type: "string" } },
        { name: "messageId", in: "path", required: true, schema: { type: "string" } },
      ],
      requestBody: { required: true, content: { "application/x-www-form-urlencoded": { schema: { type: "object",
        properties: { MessageSid: { type: "string" }, AccountSid: { type: "string" }, MessageStatus: { type: "string" }, ErrorCode: { type: "string" } },
        required: ["MessageSid", "AccountSid", "MessageStatus"] } } } },
      responses: { "204": { description: "Applied, or ignored as a duplicate or out-of-order report" }, "403": carrierForbidden, "503": carrierUnavailable },
    },
  },
};

export const MESSAGING_SCHEMAS: Record<string, any> = {
  SendSmsInput: {
    type: "object", additionalProperties: false, required: ["to"],
    description: "Exactly one sender (phoneNumberId or endpointId) and exactly one content (body or template).",
    properties: {
      phoneNumberId: { type: "string", maxLength: 100, description: "A number of this organization with SMS turned on, on a provider, country and sender class Acalys can send from (the number's smsCapability)." },
      endpointId: { type: "string", maxLength: 100, description: "Any messaging endpoint of this organization, such as an India DLT Header sender." },
      to: { type: "string", pattern: "^\\+[1-9][0-9]{6,14}$", description: "E.164. Never an emergency number." },
      body: { type: "string", minLength: 1, maxLength: 1600, description: "Free-form text. Refused from a sender that may send only registered templates (an India DLT Header: INDIA_FREEFORM_SMS_NOT_ALLOWED)." },
      template: { type: "object", additionalProperties: false, required: ["id"], description: "A registered template and the values for its slots: the body is rendered from the registered structure, each value validated against its slot first (SMS_TEMPLATE_NOT_FOUND when the template is not this sender's).",
        properties: {
          id: { type: "string", maxLength: 64 },
          variables: { type: "object", maxProperties: 50, additionalProperties: { oneOf: [{ type: "string", maxLength: 500 }, { type: "integer", minimum: 0 }] } },
        } },
      purpose: { type: "string", enum: [...MESSAGING_PURPOSES], description: "Why the text is sent, as the sender states it: context for messaging policy, never a legal classification. Absent is unknown; a recipient's revocation of any purpose then applies." },
    },
  },
  SmsMessage: {
    type: "object", additionalProperties: false,
    required: ["id", "phoneNumberId", "endpointId", "direction", "from", "to", "body", "bodyPurged", "state", "failureCode", "carrierErrorCode", "providerErrorCode", "source", "callId", "createdAt", "sentAt", "deliveredAt", "price"],
    properties: {
      id: { type: "string" },
      phoneNumberId: { type: ["string", "null"], description: "The organization's number the text was sent from or to; null only for a sender that is not a phone number." },
      endpointId: { type: ["string", "null"], description: "The messaging endpoint (sending identity) of the text; null only for a message written before endpoints existed and never linked." },
      direction: { type: "string", enum: ["outbound", "inbound"] },
      from: { type: "string" },
      to: { type: "string" },
      body: { type: ["string", "null"], description: "Null once cleared at the retention window (SMS_BODY_RETENTION_DAYS, default 90)." },
      bodyPurged: { type: "boolean" },
      state: { type: "string", enum: ["requested", "outcome_unknown", "queued", "sent", "delivered", "undelivered", "failed", "received"] },
      failureCode: { type: ["string", "null"], description: "Acalys' closed vocabulary, e.g. recipient_opted_out, invalid_recipient, sender_not_registered, carrier_filtered; never carrier text." },
      carrierErrorCode: { type: ["integer", "null"], description: "The provider's numeric error code, when it gave one (Twilio's error numbers)." },
      providerErrorCode: { type: ["string", "null"], maxLength: 64, description: "The provider's own error code as text, numeric or not, when it gave one. Opaque: read failureCode for meaning." },
      source: { type: "string", enum: ["api", "tool", "inbound"] },
      callId: { type: ["string", "null"] },
      createdAt: { type: "string", format: "date-time" },
      sentAt: { type: ["string", "null"], format: "date-time" },
      deliveredAt: { type: ["string", "null"], format: "date-time" },
      price: {
        type: "object", additionalProperties: false, required: ["state", "micros", "currency"],
        description: "What the carrier charged, read from its own record after the message settled (Twilio prices later than it delivers). pending: not priced yet. unavailable: the carrier never priced it, or no longer has it; never a guessed or zero price.",
        properties: {
          state: { type: "string", enum: ["pending", "priced", "unavailable"] },
          micros: { type: ["integer", "null"], minimum: 0, description: "Millionths of the currency unit." },
          currency: { type: ["string", "null"], pattern: "^[A-Z]{3}$" },
        },
      },
    },
  },
};

const compliance = { tags: ["Messaging compliance"], security: [{ DashboardSession: [] }] };
const json = (description: string, schema: Record<string, any>) => ({ description, content: { "application/json": { schema } } });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const recipientParam = { name: "recipient", in: "path", required: true, description: "E.164, URL-encoded (+ as %2B).", schema: { type: "string", pattern: "^\\+[1-9][0-9]{6,14}$" } };
const idParam = (name: string) => ({ name, in: "path", required: true, schema: { type: "string", maxLength: 100 } });
const page = (item: string) => ({ type: "object", additionalProperties: false, required: ["items", "nextCursor"],
  properties: { items: { type: "array", items: ref(item) }, nextCursor: { type: ["string", "null"] } } });
const readErrors = { "401": error("Authentication required"), "403": error("Insufficient permissions"), "422": error("Validation failed") };

export const MESSAGING_COMPLIANCE_PATHS: Record<string, any> = {
  "/dashboard/v1/messaging/recipients/{recipient}/consent": {
    get: { ...compliance, summary: "A recipient's current SMS consent and suppression state",
      description: "What this organization's consent ledger adds up to now for one recipient: whether they revoked everything (globallySuppressed, enforced for every sender and provider), revoked the given purpose, and whether a grant is recorded. Facts, not a legal conclusion: granted means a grant is recorded, never that it is sufficient anywhere. certainty is known when the deciding fact is the recipient's own word, their carrier's, or a grant recorded with evidence. Requires phone_number:read.",
      parameters: [recipientParam, { name: "purpose", in: "query", schema: { type: "string", enum: [...MESSAGING_PURPOSES], default: "unknown" } }],
      responses: { "200": json("The current state", ref("MessagingConsentState")), ...readErrors } },
  },
  "/dashboard/v1/messaging/recipients/{recipient}/consent/events": {
    get: { ...compliance, summary: "A recipient's consent history", description: "The append-only ledger, newest first. Never contains message text. Requires phone_number:read.",
      parameters: [recipientParam, { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 50 } },
        { name: "after", in: "query", schema: { type: "string", maxLength: 100 } }],
      responses: { "200": json("Newest first", page("MessagingConsentEvent")), ...readErrors } },
    post: { ...compliance, summary: "Record a consent fact the organization attests to",
      description: "Appends one event, recorded as the organization's (actorType organization_user or organization_api_key), never as the recipient's. granted and imported need evidenceType and evidenceReference (a reference to evidence the organization holds). revoked suppresses the purpose given, or (purpose null) everything. superseded corrects an earlier event the organization recorded. Refused: a source only Acalys observes (inbound_keyword, inbound_free_text, provider, system); lifting a revocation the recipient made themselves (409 SMS_RECIPIENT_REVOCATION_RECIPIENT_OWNED: only the recipient can, by texting START); correcting the recipient's own events (409 SMS_CONSENT_EVENT_NOT_CORRECTABLE). Optional Idempotency-Key: a retry returns the same event. Audited. Requires phone_number:write.",
      parameters: [recipientParam, { name: "Idempotency-Key", in: "header", required: false, schema: { type: "string", minLength: 1, maxLength: 255 } }],
      requestBody: { required: true, content: { "application/json": { schema: ref("RecordConsentEventInput") } } },
      responses: { "201": json("Recorded", ref("MessagingConsentEvent")), "400": error("Invalid Idempotency-Key"), "401": error("Authentication required"),
        "403": error("Insufficient permissions"), "404": error("The event to supersede does not exist for this recipient"),
        "409": error("Recipient-owned revocation, uncorrectable event, or idempotency conflict"), "422": error("Validation failed, or evidence required") } },
  },
  "/dashboard/v1/messaging/registrations": {
    get: { ...compliance, summary: "List sender registrations", description: "Records of US A2P, toll-free, short code and India DLT registrations, newest first. A record is not a legal certification. Requires phone_number:read.",
      parameters: [{ name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 50 } },
        { name: "after", in: "query", schema: { type: "string", maxLength: 100 } },
        { name: "type", in: "query", schema: { type: "string", enum: REGISTRATION_TYPES } },
        { name: "status", in: "query", schema: { type: "string", enum: REGISTRATION_STATUSES } }],
      responses: { "200": json("Newest first", page("MessagingRegistration")), ...readErrors } },
    post: { ...compliance, summary: "Record a sender registration made elsewhere",
      description: "Creates a draft record of a registration the organization made with a regulator or provider (source external_portal). Acalys submits nothing. Requires phone_number:write; audited.",
      requestBody: { required: true, content: { "application/json": { schema: ref("CreateMessagingRegistrationInput") } } },
      responses: { "201": json("Recorded as draft", ref("MessagingRegistration")), "401": error("Authentication required"), "403": error("Insufficient permissions"),
        "404": error("Provider account not found"), "409": error("Same type and external id already recorded"), "422": error("Validation failed") } },
  },
  "/dashboard/v1/messaging/registrations/{id}": {
    get: { ...compliance, summary: "Get a sender registration", parameters: [idParam("id")],
      responses: { "200": json("The registration", ref("MessagingRegistration")), "401": error("Authentication required"), "403": error("Insufficient permissions"), "404": error("Not found") } },
  },
  "/dashboard/v1/messaging/registrations/{id}/transitions": {
    post: { ...compliance, summary: "Move a registration along its lifecycle",
      description: "A customer may set submitted, draft (reopen) or cancelled, where the lifecycle allows (409 SMS_REGISTRATION_INVALID_TRANSITION otherwise). What a regulator decides -- pending, approved, rejected, suspended, expired, action_required -- only Acalys (an operator who checked the regulator's record) or a provider integration can record: 403 SMS_REGISTRATION_TRANSITION_FORBIDDEN. Expired and cancelled are final. Requires phone_number:write; audited.",
      parameters: [idParam("id")],
      requestBody: { required: true, content: { "application/json": { schema: ref("MessagingRegistrationTransitionInput") } } },
      responses: { "200": json("Moved", ref("MessagingRegistration")), "401": error("Authentication required"), "403": error("Insufficient permissions, or a regulator's decision"),
        "404": error("Not found"), "409": error("Not a transition the lifecycle allows, or an external id that would change"), "422": error("Validation failed") } },
  },
  "/dashboard/v1/messaging/endpoints": {
    get: { ...compliance, summary: "List messaging endpoints with their compliance readiness",
      description: "The organization's senders. messagingCompliance.status: legacy (the legacy-compatible policy is in effect: Acalys' pre-existing behaviour, not a statement of legal compliance), ready (every registration the sender relies on is usable), pending, action_required, or blocked. Judged from the sender alone under its own country's policy; a recipient's consent and country are decided per send. Requires phone_number:read.",
      parameters: [{ name: "phoneNumberId", in: "query", schema: { type: "string", maxLength: 100 } }],
      responses: { "200": json("Active first", { type: "object", additionalProperties: false, required: ["items"], properties: { items: { type: "array", items: ref("MessagingEndpoint") } } }), ...readErrors } },
  },
  "/dashboard/v1/messaging/endpoints/{id}": {
    get: { ...compliance, summary: "Get a messaging endpoint with its compliance readiness", parameters: [idParam("id")],
      responses: { "200": json("The endpoint", ref("MessagingEndpoint")), "401": error("Authentication required"), "403": error("Insufficient permissions"), "404": error("Not found") } },
  },
  "/dashboard/v1/messaging/provider-bindings": {
    get: { ...compliance, summary: "List messaging provider bindings",
      description: "The messaging profiles Acalys owns in the organization's provider accounts (for providers that route a sender's inbound texts through one, today Telnyx): which account, its state (ready only on a read-back that matches what Acalys requires) and the failure code when it is not. Never the provider's ids or settings. Requires phone_number:read.",
      responses: { "200": json("Bindings", { type: "object", additionalProperties: false, required: ["items"], properties: { items: { type: "array", items: { type: "object", additionalProperties: false,
        required: ["id", "provider", "providerAccountId", "type", "status", "failureCode", "lastReconciledAt"], properties: {
          id: { type: "string" }, provider: { type: "string" }, providerAccountId: { type: "string" }, type: { type: "string", enum: ["messaging_profile"] },
          status: { type: "string", enum: ["pending", "provisioning", "ready", "degraded", "failed", "deprovisioning", "deleted"] },
          failureCode: { type: ["string", "null"] }, lastReconciledAt: { type: ["string", "null"], format: "date-time" },
        } } } } }), ...readErrors } },
  },
  "/dashboard/v1/messaging/endpoints/{id}/inbound-route/reconcile": {
    post: { ...compliance, summary: "Read a sender's inbound route back now",
      description: "For a provider that routes inbound texts through a binding: assigns the sender to its account's messaging profile if it is not, and reads the assignment back (confirmed only on evidence); for a sender turned off, takes it off Acalys' profile. Otherwise not_applicable. Requires phone_number:write.",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      responses: { "200": json("What the read-back found", { type: "object", additionalProperties: false, required: ["outcome"], properties: {
        outcome: { type: "string", enum: ["confirmed", "pending", "failed", "removed", "unchanged", "not_applicable"] } } }),
        "401": error("Authentication required"), "403": error("Insufficient permissions"), "404": error("Not found in this organization") } },
  },
  "/dashboard/v1/messaging/endpoints/{id}/transport": {
    get: { ...compliance, summary: "Diagnose a sender's delivery transport",
      description: "SMS phase 4B. Which provider and existing provider account carry the sender, the account's region and whether its credential is readable, what the provider can do for this sender (outbound, inbound, two-way, delivery reports, certification), whether a sender that exists only as provider-side configuration (an India DLT Header's Sender ID) is verified by an Acalys operator, how delivery reports are authenticated, and the sender's readiness (policyReady is the policy alone; ready needs the transport too). Never a secret, token or credential. Requires phone_number:read.",
      parameters: [idParam("id")],
      responses: { "200": json("The transport", { type: "object" }), ...readErrors, "404": error("Not found in this organization") } },
    patch: { ...compliance, summary: "Switch a sender's delivery transport on or off",
      description: "The owner's switch for a sender whose provider-side configuration Acalys tracks. Off stops every send at dispatch, unsent; on verifies nothing (verification is an Acalys operator's). Requires phone_number:write; audited.",
      parameters: [idParam("id")],
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", additionalProperties: false, required: ["enabled"], properties: { enabled: { type: "boolean" } } } } } },
      responses: { "200": json("The transport state", { type: "object", additionalProperties: false, required: ["status", "reasons", "enabled"], properties: {
        status: { type: "string", enum: ["not_configured", "action_required", "disabled", "ready"] }, reasons: { type: "array", items: { type: "string" } }, enabled: { type: "boolean" } } }),
        "401": error("Authentication required"), "403": error("Insufficient permissions"), "404": error("Not found in this organization"), "409": error("This sender has no provider-side transport configuration"), "422": error("Validation failed") } },
  },
  "/dashboard/v1/messaging/endpoints/{id}/registrations": {
    post: { ...compliance, summary: "Link a registration to a sender",
      description: "Opts the sender into registration gating: from now on it sends only while every linked registration of its country's kinds is approved by a verified source and not lapsed. Both must be this organization's; the registration's country must be the sender's, and its provider (when named) the sender's. One of each kind per sender, except India content and consent templates. Requires phone_number:write; audited.",
      parameters: [idParam("id")],
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", additionalProperties: false, required: ["registrationId"], properties: { registrationId: { type: "string", maxLength: 100 } } } } } },
      responses: { "201": json("Linked", { type: "object", additionalProperties: false, required: ["endpointId", "registration"], properties: { endpointId: { type: "string" }, registration: ref("MessagingRegistration") } }),
        "401": error("Authentication required"), "403": error("Insufficient permissions"), "404": error("Endpoint or registration not found"),
        "409": error("Already linked, another of its kind linked, or the registration is cancelled or expired"), "422": error("Country or provider mismatch, or validation failed") } },
  },
  "/dashboard/v1/messaging/endpoints/{id}/registrations/{registrationId}": {
    delete: { ...compliance, summary: "Unlink a registration from a sender", parameters: [idParam("id"), idParam("registrationId")],
      responses: { "204": { description: "Unlinked" }, "401": error("Authentication required"), "403": error("Insufficient permissions"), "404": error("Not linked") } },
  },
};

const ORGANIZATION_SOURCES = CONSENT_EVENT_SOURCES.filter((source) => !SYSTEM_OBSERVED_SOURCES.includes(source));
const date = { type: "string", format: "date-time" };
const nullableDate = { type: ["string", "null"], format: "date-time" };

export const MESSAGING_COMPLIANCE_SCHEMAS: Record<string, any> = {
  MessagingConsentState: {
    type: "object", additionalProperties: false,
    required: ["recipient", "purpose", "status", "globallySuppressed", "purposeSuppressed", "granted", "grantScope", "source", "lastEventId", "effectiveAt", "expiresAt", "certainty", "purposes"],
    properties: {
      recipient: { type: "string" }, purpose: { type: "string", enum: [...MESSAGING_PURPOSES] },
      status: { type: "string", enum: ["active", "suppressed"] },
      globallySuppressed: { type: "boolean" }, purposeSuppressed: { type: "boolean" }, granted: { type: "boolean" },
      grantScope: { type: ["string", "null"], enum: ["purpose", "all", null] },
      source: { type: ["string", "null"], enum: [...CONSENT_EVENT_SOURCES, null] },
      lastEventId: { type: ["string", "null"], description: "The ledger event that decided the all-purpose state." },
      effectiveAt: nullableDate, expiresAt: nullableDate,
      certainty: { type: "string", enum: ["known", "unknown"] },
      purposes: { type: "object", additionalProperties: { type: "object", additionalProperties: false, required: ["state", "eventId", "source", "effectiveAt", "expiresAt"],
        properties: { state: { type: "string", enum: ["granted", "revoked", "expired"] }, eventId: { type: "string" }, source: { type: "string" }, effectiveAt: date, expiresAt: nullableDate } } },
    },
  },
  MessagingConsentEvent: {
    type: "object", additionalProperties: false,
    required: ["id", "recipient", "channel", "purpose", "event", "source", "actorType", "actorId", "endpointId", "sourceMessageId", "keyword", "evidenceType", "evidenceReference", "disclosureVersion", "supersedesEventId", "occurredAt", "effectiveAt", "expiresAt", "recordedAt"],
    properties: {
      id: { type: "string" }, recipient: { type: "string" }, channel: { type: "string", enum: ["sms"] },
      purpose: { type: ["string", "null"], enum: [...CONSENT_PURPOSES, null], description: "Null: every purpose." },
      event: { type: "string", enum: [...CONSENT_EVENT_KINDS] }, source: { type: "string", enum: [...CONSENT_EVENT_SOURCES] },
      actorType: { type: "string", enum: ["recipient", "organization_user", "organization_api_key", "system", "provider"] },
      actorId: { type: ["string", "null"] }, endpointId: { type: ["string", "null"] }, sourceMessageId: { type: ["string", "null"] },
      keyword: { type: ["string", "null"] }, evidenceType: { type: ["string", "null"] }, evidenceReference: { type: ["string", "null"] },
      disclosureVersion: { type: ["string", "null"] }, supersedesEventId: { type: ["string", "null"] },
      occurredAt: date, effectiveAt: date, expiresAt: nullableDate, recordedAt: date,
    },
  },
  RecordConsentEventInput: {
    type: "object", additionalProperties: false, required: ["event", "source"],
    properties: {
      event: { type: "string", enum: ["granted", "imported", "revoked", "superseded"] },
      purpose: { type: ["string", "null"], enum: [...CONSENT_PURPOSES, null], default: null },
      source: { type: "string", enum: ORGANIZATION_SOURCES },
      evidenceType: { type: "string", pattern: "^[a-z][a-z0-9_]{0,63}$" },
      evidenceReference: { type: "string", minLength: 1, maxLength: 512 },
      disclosureVersion: { type: "string", minLength: 1, maxLength: 128 },
      occurredAt: date, expiresAt: date,
      supersedesEventId: { type: "string", maxLength: 100 },
      endpointId: { type: "string", maxLength: 100 },
    },
  },
  MessagingRegistration: {
    type: "object", additionalProperties: false,
    required: ["id", "type", "jurisdiction", "label", "provider", "providerAccountId", "externalRegistrationId", "status", "statusReasonCode", "source", "verified", "usable", "evidenceReference", "submittedAt", "approvedAt", "rejectedAt", "suspendedAt", "cancelledAt", "expiresAt", "createdAt", "updatedAt"],
    properties: {
      id: { type: "string" }, type: { type: "string", enum: REGISTRATION_TYPES }, jurisdiction: { type: "string" }, label: { type: "string" },
      provider: { type: ["string", "null"] }, providerAccountId: { type: ["string", "null"] }, externalRegistrationId: { type: ["string", "null"] },
      status: { type: "string", enum: REGISTRATION_STATUSES }, statusReasonCode: { type: ["string", "null"] },
      source: { type: "string", enum: REGISTRATION_SOURCES, description: "Where the status comes from. external_portal (the customer's account) and imported are never verified." },
      verified: { type: "boolean" }, usable: { type: "boolean", description: "Approved by a verified source and not lapsed. Never a legal certification." },
      evidenceReference: { type: ["string", "null"] },
      submittedAt: nullableDate, approvedAt: nullableDate, rejectedAt: nullableDate, suspendedAt: nullableDate, cancelledAt: nullableDate, expiresAt: nullableDate,
      createdAt: date, updatedAt: date,
    },
  },
  CreateMessagingRegistrationInput: {
    type: "object", additionalProperties: false, required: ["type", "label"],
    properties: {
      type: { type: "string", enum: REGISTRATION_TYPES }, label: { type: "string", minLength: 1, maxLength: 120 },
      provider: { type: "string", pattern: "^[a-z][a-z0-9-]{1,31}$" }, providerAccountId: { type: "string", maxLength: 100 },
      externalRegistrationId: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$" },
      evidenceReference: { type: "string", minLength: 1, maxLength: 512 },
    },
  },
  MessagingRegistrationTransitionInput: {
    type: "object", additionalProperties: false, required: ["to"],
    properties: {
      to: { type: "string", enum: REGISTRATION_STATUSES }, reasonCode: { type: "string", pattern: "^[a-z][a-z0-9_]{0,63}$" },
      externalRegistrationId: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$" },
    },
  },
  MessagingEndpoint: {
    type: "object", additionalProperties: false,
    required: ["id", "kind", "address", "country", "provider", "providerAccountId", "senderClass", "phoneNumberId", "active", "messagingCompliance", "registrations"],
    properties: {
      id: { type: "string" }, kind: { type: "string", enum: ["e164", "alphanumeric", "short_code"] }, address: { type: "string" },
      country: { type: ["string", "null"] }, provider: { type: "string" }, providerAccountId: { type: ["string", "null"] },
      senderClass: { type: "string", enum: ["long_code", "10dlc", "toll_free", "short_code", "alphanumeric", "dlt_header", "unknown"] },
      phoneNumberId: { type: ["string", "null"] }, active: { type: "boolean" },
      inboundRoute: {
        type: ["object", "null"], additionalProperties: false, required: ["status", "failureCode"],
        description: "For a provider that routes inbound texts through a messaging profile Acalys owns: whether this sender is confirmed on it (only then may it send). Null for a provider that routes by the number's own webhook.",
        properties: { status: { type: "string", enum: ["unverified", "pending", "confirmed", "failed", "removed"] }, failureCode: { type: ["string", "null"] } },
      },
      messagingCompliance: {
        type: "object", additionalProperties: false,
        required: ["status", "reasons", "jurisdiction", "policy", "suppressionPolicy", "registrations", "senderClass", "route", "requirements", "grace"],
        properties: {
          status: { type: "string", enum: ["ready", "action_required", "pending", "blocked", "legacy"] },
          reasons: { type: "array", items: { type: "string" } },
          jurisdiction: { type: ["string", "null"] },
          policy: { type: ["object", "null"], additionalProperties: false, required: ["id", "version", "enforcement"],
            properties: { id: { type: "string" }, version: { type: "string" }, enforcement: { type: "string", enum: ["legacy_compatible", "enforced"] } } },
          suppressionPolicy: { type: "string", enum: ["organization_recipient"], description: "Opt-outs apply per organization and recipient, whatever the sender or provider." },
          registrations: { type: "array", items: { type: "string" } },
          senderClass: { type: "string" },
          route: { type: ["string", "null"], description: "The route this sender's registrations are judged on: 10dlc, toll_free, unknown_sender_class or not_applicable (US)." },
          requirements: { type: "array", items: { type: "object", additionalProperties: false, required: ["type", "status", "registrationId", "reasons"], properties: {
            type: { type: "string" }, status: { type: "string", enum: ["met", "pending", "action_required", "blocked", "missing"] },
            registrationId: { type: ["string", "null"] }, reasons: { type: "array", items: { type: "string" } },
          } } },
          grace: { type: "boolean", description: "A sender that predates US enforcement, sending inside its grace period while it lacks registration." },
        },
      },
      registrations: { type: "array", items: ref("MessagingRegistration") },
    },
  },
};
