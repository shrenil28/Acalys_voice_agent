export type RuntimeVariableCatalogEntry = {
  path: string;
  label: string;
  description: string;
  source: "built-in";
  builtIn: true;
  callerValueRequired: false;
  scope: "call";
  valueType: "string";
  trust: "server";
  sensitivity: "public" | "personal" | "identifier";
};

const entry = (
  path: string,
  label: string,
  description: string,
  sensitivity: RuntimeVariableCatalogEntry["sensitivity"] = "public",
): RuntimeVariableCatalogEntry => ({
  path, label, description, sensitivity,
  source: "built-in", builtIn: true, callerValueRequired: false, scope: "call", valueType: "string", trust: "server",
});

/** Authoritative metadata used by the dashboard and runtime documentation. */
export const RUNTIME_VARIABLE_CATALOG: readonly RuntimeVariableCatalogEntry[] = Object.freeze([
  entry("customer.number", "Customer number", "Customer phone number supplied for this call.", "personal"),
  entry("customer.name", "Customer name", "Customer display name supplied for this call.", "personal"),
  entry("customer.email", "Customer email", "Customer email supplied for this call.", "personal"),
  entry("customer.externalId", "Customer external ID", "Customer-system identifier supplied for this call.", "identifier"),
  entry("phoneNumber.number", "Phone number", "Organization phone number used by this call.", "personal"),
  entry("phoneNumber.id", "Phone number ID", "Saved phone-number resource ID.", "identifier"),
  entry("phoneNumber.provider", "Phone provider", "Telephony provider selected for the call."),
  entry("phoneNumber.name", "Phone number name", "Saved phone-number display name."),
  entry("transport.callSid", "Provider call SID", "Provider call identifier when available.", "identifier"),
  entry("transport.provider", "Transport provider", "Media or telephony transport provider."),
  entry("transport.conversationType", "Conversation type", "Authoritative runtime channel: voice for phone/web calls and chat for chat sessions."),
  entry("call.id", "Call ID", "Acalys call identifier.", "identifier"),
  entry("call.type", "Call type", "Web, inbound phone, or outbound phone call."),
  entry("call.status", "Call status", "Call status at runtime admission."),
  entry("call.startedAt", "Call start", "UTC call start timestamp when available."),
  entry("call.assistantId", "Entry Assistant ID", "Entry Assistant selected for the call.", "identifier"),
  entry("assistant.id", "Active Assistant ID", "Current Assistant identity.", "identifier"),
  entry("assistant.name", "Active Assistant", "Current Assistant name."),
  entry("now", "Now", "Current UTC ISO timestamp, recomputed at render time."),
  entry("currentDateTime", "Current date/time", "Current UTC ISO timestamp."),
  entry("date", "Date", "Current UTC date (YYYY-MM-DD)."),
  entry("time", "Time", "Current UTC time (HH:mm:ss)."),
  entry("year", "Year", "Current UTC year."),
  entry("month", "Month", "Current UTC month number."),
  entry("day", "Day", "Current UTC day of month."),
]);
