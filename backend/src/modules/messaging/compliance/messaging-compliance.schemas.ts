import { z } from "zod";
import { CONSENT_EVENT_SOURCES, SYSTEM_OBSERVED_SOURCES } from "./consent-ledger.js";
import { CONSENT_PURPOSES, MESSAGING_PURPOSES } from "./messaging-purpose.js";
import { REGISTRATION_STATUSES, REGISTRATION_TYPES } from "./registration-domain.js";

const E164 = /^\+[1-9][0-9]{6,14}$/;
const CURSOR = z.string().min(1).max(100).regex(/^[a-z0-9_]+$/);
const ORGANIZATION_SOURCES = CONSENT_EVENT_SOURCES.filter((source) => !SYSTEM_OBSERVED_SOURCES.includes(source)) as [string, ...string[]];

export const RecipientParamSchema = z.string().trim().regex(E164, "recipient must be E.164, such as +14155551234.");

export const ConsentStateQuerySchema = z.object({
  purpose: z.enum(MESSAGING_PURPOSES as [string, ...string[]]).default("unknown"),
}).strict();

export const ConsentHistoryQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  after: CURSOR.optional(),
}).strict();

/**
 * A consent fact the organization records. Only organization-attestable sources: what the
 * recipient or their carrier said is recorded by Acalys itself, never through this API.
 */
export const RecordConsentEventSchema = z.object({
  event: z.enum(["granted", "imported", "revoked", "superseded"]),
  purpose: z.enum(CONSENT_PURPOSES as [string, ...string[]]).nullable().default(null),
  source: z.enum(ORGANIZATION_SOURCES),
  evidenceType: z.string().trim().regex(/^[a-z][a-z0-9_]{0,63}$/, "evidenceType is a short snake_case kind, such as web_form.").optional(),
  // A reference to evidence the organization holds (a record id, a form version), never the evidence itself.
  evidenceReference: z.string().trim().min(1).max(512).optional(),
  disclosureVersion: z.string().trim().min(1).max(128).optional(),
  occurredAt: z.coerce.date().optional(),
  expiresAt: z.coerce.date().optional(),
  supersedesEventId: CURSOR.optional(),
  endpointId: z.string().trim().min(1).max(100).optional(),
}).strict().superRefine((value, context) => {
  if ((value.event === "superseded") !== (value.supersedesEventId !== undefined)) {
    context.addIssue({ code: "custom", path: ["supersedesEventId"], message: "supersedesEventId is required for, and only for, a superseded event." });
  }
});

export const CreateRegistrationSchema = z.object({
  type: z.enum(REGISTRATION_TYPES as [string, ...string[]]),
  label: z.string().trim().min(1).max(120),
  provider: z.string().regex(/^[a-z][a-z0-9-]{1,31}$/).optional(),
  providerAccountId: z.string().trim().min(1).max(100).optional(),
  externalRegistrationId: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/).optional(),
  evidenceReference: z.string().trim().min(1).max(512).optional(),
}).strict();

export const RegistrationListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  after: CURSOR.optional(),
  type: z.enum(REGISTRATION_TYPES as [string, ...string[]]).optional(),
  status: z.enum(REGISTRATION_STATUSES as [string, ...string[]]).optional(),
}).strict();

/** A customer may submit, reopen or cancel; anything else is a regulator's decision (403). */
export const RegistrationTransitionSchema = z.object({
  to: z.enum(REGISTRATION_STATUSES as [string, ...string[]]),
  reasonCode: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).optional(),
  externalRegistrationId: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/).optional(),
}).strict();

export const EndpointListQuerySchema = z.object({
  phoneNumberId: z.string().trim().min(1).max(100).optional(),
}).strict();

export const LinkRegistrationSchema = z.object({
  registrationId: z.string().trim().min(1).max(100),
}).strict();
