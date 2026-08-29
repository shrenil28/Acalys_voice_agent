import type { AcalysSquad, ExtractionField } from "@/types/acalys-squad";
import { useEffect, useState } from "react";
import { api } from "@/lib/api/client";

export type VariableSuggestion = {
  path: string;
  label: string;
  description: string;
  source: "built-in" | "call input" | "squad" | "handoff extraction" | "alias" | "tool";
  type?: string;
  requiredAtStart?: boolean;
  builtIn?: boolean;
  callerValueRequired?: boolean;
  scope?: string;
  trust?: string;
  sensitivity?: string;
};

export const BUILT_IN_VARIABLES: readonly VariableSuggestion[] = [
  { path: "customer.number", label: "Customer number", description: "Customer phone number supplied for this call.", source: "built-in", type: "string" },
  { path: "customer.name", label: "Customer name", description: "Customer display name supplied for this call.", source: "built-in", type: "string" },
  { path: "customer.email", label: "Customer email", description: "Customer email supplied for this call.", source: "built-in", type: "string" },
  { path: "customer.externalId", label: "Customer external ID", description: "Your customer-system identifier.", source: "built-in", type: "string" },
  { path: "phoneNumber.number", label: "Phone number", description: "The organization phone number used by the call.", source: "built-in", type: "string" },
  { path: "phoneNumber.id", label: "Phone number ID", description: "Saved phone-number resource ID.", source: "built-in", type: "string" },
  { path: "phoneNumber.provider", label: "Phone provider", description: "Telephony provider selected for the call.", source: "built-in", type: "string" },
  { path: "phoneNumber.name", label: "Phone number name", description: "Saved phone-number display name.", source: "built-in", type: "string" },
  { path: "transport.callSid", label: "Provider call SID", description: "Provider call identifier when available.", source: "built-in", type: "string" },
  { path: "transport.provider", label: "Transport provider", description: "Media or telephony transport provider.", source: "built-in", type: "string" },
  { path: "transport.conversationType", label: "Conversation type", description: "Authoritative runtime channel: voice for phone/web calls and chat for chat sessions.", source: "built-in", type: "string" },
  { path: "call.id", label: "Call ID", description: "Acalys call identifier.", source: "built-in", type: "string" },
  { path: "call.type", label: "Call type", description: "Web, inbound phone, or outbound phone call.", source: "built-in", type: "string" },
  { path: "call.status", label: "Call status", description: "Call status at runtime admission.", source: "built-in", type: "string" },
  { path: "call.startedAt", label: "Call start", description: "UTC call start timestamp when available.", source: "built-in", type: "string" },
  { path: "call.assistantId", label: "Assistant ID", description: "Entry Assistant selected for the call.", source: "built-in", type: "string" },
  { path: "assistant.id", label: "Active Assistant ID", description: "Current Assistant identity.", source: "built-in", type: "string" },
  { path: "assistant.name", label: "Active Assistant", description: "Current Assistant name.", source: "built-in", type: "string" },
  { path: "now", label: "Now", description: "Current UTC ISO timestamp, recomputed at render time.", source: "built-in", type: "string" },
  { path: "currentDateTime", label: "Current date/time", description: "Current UTC ISO timestamp.", source: "built-in", type: "string" },
  { path: "date", label: "Date", description: "Current UTC date (YYYY-MM-DD).", source: "built-in", type: "string" },
  { path: "time", label: "Time", description: "Current UTC time (HH:mm:ss).", source: "built-in", type: "string" },
  { path: "year", label: "Year", description: "Current UTC year.", source: "built-in", type: "string" },
  { path: "month", label: "Month", description: "Current UTC month number.", source: "built-in", type: "string" },
  { path: "day", label: "Day", description: "Current UTC day of month.", source: "built-in", type: "string" },
];

const BUILT_IN_ROOTS = new Set(BUILT_IN_VARIABLES.map((item) => item.path.split(".")[0]!));

export function referencedVariables(template: string): string[] {
  const found = new Set<string>();
  for (const match of template.matchAll(/{{-?\s*([A-Za-z_][A-Za-z0-9_]*(?:(?:\.[A-Za-z_][A-Za-z0-9_]*)|(?:\[\d+\]))*)/g)) {
    found.add(match[1]!);
  }
  for (const match of template.matchAll(/{%-?\s*(?:if|unless|elsif)\s+([A-Za-z_][A-Za-z0-9_.]*)/g)) found.add(match[1]!);
  return [...found];
}

function extractionSuggestions(fields: readonly ExtractionField[], prefix = ""): VariableSuggestion[] {
  return fields.flatMap((field) => {
    const path = prefix ? `${prefix}.${field.name}` : field.name;
    if (!field.name) return [];
    return [
      { path, label: field.name, description: field.description || "Value extracted during a handoff.", source: "handoff extraction" as const, type: field.type },
      ...extractionSuggestions(field.children, path),
    ];
  });
}

let cachedCatalog: readonly VariableSuggestion[] | null = null;

export function useVariableCatalog(): readonly VariableSuggestion[] {
  const [catalog, setCatalog] = useState<readonly VariableSuggestion[]>(cachedCatalog ?? BUILT_IN_VARIABLES);
  useEffect(() => {
    if (cachedCatalog) return;
    let active = true;
    void api.get<Array<VariableSuggestion & { valueType?: string }>>("/variables/catalog")
      .then((items) => {
        cachedCatalog = items.map(({ valueType, ...item }) => ({ ...item, type: valueType ?? item.type }));
        if (active) setCatalog(cachedCatalog);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, []);
  return catalog;
}

export function squadVariableSuggestions(squad: AcalysSquad, builtIns: readonly VariableSuggestion[] = BUILT_IN_VARIABLES): VariableSuggestion[] {
  const produced = [
    ...squad.variables.map((variable) => ({
      path: variable.name, label: variable.name, description: "Squad-defined call variable.", source: "squad" as const, type: "string",
    })),
    ...squad.members.flatMap((member) => member.handoffTools.flatMap((tool) => [
      ...extractionSuggestions(tool.destinations.flatMap((destination) => destination.extraction ?? [])),
      ...tool.variableAliases.map((alias) => ({
        path: alias.name, label: alias.name, description: `Alias derived from ${alias.expression}.`, source: "alias" as const,
      })),
    ])),
  ];
  return [...new Map([...builtIns, ...produced].map((item) => [item.path, item])).values()];
}

export function requiredExternalVariables(templates: readonly string[], suggestions: readonly VariableSuggestion[]): string[] {
  const produced = new Set(suggestions.filter((item) => item.source !== "call input").map((item) => item.path));
  return [...new Set(templates.flatMap(referencedVariables))]
    .filter((path) => !BUILT_IN_ROOTS.has(path.split(".")[0]!) && !produced.has(path))
    .sort();
}

/** Collects canonical templated strings without teaching every test surface the Squad DTO shape. */
export function templatedStrings(value: unknown): string[] {
  if (typeof value === "string") return value.includes("{{") || value.includes("{%") ? [value] : [];
  if (Array.isArray(value)) return value.flatMap(templatedStrings);
  if (!value || typeof value !== "object") return [];
  return Object.values(value as Record<string, unknown>).flatMap(templatedStrings);
}
