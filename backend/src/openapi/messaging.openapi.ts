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
      description: "Sends one SMS (no media) from one of the organization's numbers with SMS turned on. Requires phone_number:write and an Idempotency-Key: a retry with the same key and body returns the same message, never a second text; the same key with a different body is 409 IDEMPOTENCY_CONFLICT.\n\nIn order, before anything is sent: the number exists; its provider, country and sender class have an implemented SMS capability (SMS_PROVIDER_UNAVAILABLE; see the number's smsCapability); SMS is on for it (SMS_NOT_ENABLED_ON_NUMBER) and it can send (SMS_OUTBOUND_UNSUPPORTED); the recipient has not opted out of this organization's texts by STOP or an earlier provider refusal (SMS_RECIPIENT_OPTED_OUT); the organization's SMS policy is on (SMS_NOT_ENABLED), the destination is allowed (EMERGENCY_NUMBER_REFUSED, OUTBOUND_DESTINATION_NOT_ALLOWED) and today's cap is not reached (SMS_DAILY_CAP_REACHED). The message is recorded before the provider is asked.\n\nThe response says what became of the request: queued (the provider took it), failed with a closed failureCode (the provider refused it; nothing was sent), or outcome_unknown (no answer: it may have been sent, and is never sent again; the delivery report settles it). Delivery is reported later through state and the sms_message.status_changed event.\n\nSender registration (US A2P 10DLC, toll-free verification, India DLT) is the customer's responsibility; an unregistered sender fails with sender_not_registered. Twilio is the only SMS provider implemented today.",
      parameters: [{ name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", minLength: 1, maxLength: 255 } }],
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/SendSmsInput" } } } },
      responses: { "201": message("Recorded, and sent or refused as `state` says"), "400": error("Missing or invalid Idempotency-Key"),
        "401": error("Authentication required"), "403": error("Insufficient permissions, or SMS not enabled for the organization"),
        "404": error("Number not found"), "409": error("SMS unavailable on this number, or idempotency conflict"),
        "422": error("Validation failed, recipient opted out, or destination not allowed"), "429": error("Daily SMS cap reached"),
        "503": error("This deployment cannot send SMS yet") },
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
    type: "object", additionalProperties: false, required: ["phoneNumberId", "to", "body"],
    properties: {
      phoneNumberId: { type: "string", maxLength: 100, description: "A number of this organization with SMS turned on, on a provider, country and sender class Acalys can send from (the number's smsCapability)." },
      to: { type: "string", pattern: "^\\+[1-9][0-9]{6,14}$", description: "E.164. Never an emergency number." },
      body: { type: "string", minLength: 1, maxLength: 1600 },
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
