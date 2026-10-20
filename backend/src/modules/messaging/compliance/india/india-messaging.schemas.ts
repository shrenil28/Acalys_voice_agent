import { z } from "zod";
import { INDIA_TEMPLATE_CATEGORIES, INDIA_VARIABLE_TAGS } from "./india-template.js";

/**
 * India messaging setup requests (SMS phase 4A). DLT metadata is untrusted input: every field is
 * bounded and shaped, nothing is a pattern or markup Acalys would execute or render, and every
 * regulatory identifier is the one the DLT platform issued -- copied by the business, never made
 * up by Acalys.
 */

const text = (max: number) => z.string().trim().min(1).max(max).refine((value) => !/[\p{Cc}<>]/u.test(value), "no control characters or angle brackets.");
/** An identifier a DLT platform issued (PE ID, Header ID, Template ID, Consent Template ID). */
const dltId = z.string().trim().regex(/^[A-Za-z0-9-]{1,64}$/, "a DLT identifier is letters, digits and hyphens.");
const internalId = (prefix: string) => z.string().trim().regex(new RegExp(`^${prefix}_[a-z0-9]{1,60}$`), `an id starting ${prefix}_.`);

export const PrincipalEntitySchema = z.object({
  legalName: text(200),
  principalEntityId: z.string().trim().regex(/^[A-Za-z0-9-]{4,40}$/, "the DLT Entity ID as issued.").optional(),
  entityType: z.string().trim().regex(/^[a-z][a-z0-9_]{1,40}$/).optional(),
  registrarAccessProvider: z.string().trim().regex(/^[a-z][a-z0-9_-]{1,40}$/).optional(),
}).strict();
export const PrincipalEntityPatchSchema = PrincipalEntitySchema.partial().strict();

export const HeaderSchema = z.object({
  principalEntityId: internalId("inpe"),
  // The registered identity, without the category suffix a recipient sees (-P, -S, -T, -G).
  header: z.string().trim().regex(/^(?=.*[A-Za-z])[A-Za-z0-9]{1,11}$/, "a Header is up to 11 letters and digits, with at least one letter, without the -P/-S/-T/-G suffix."),
  category: z.enum(["promotional", "service", "transactional", "government"]),
  dltHeaderId: dltId.optional(),
}).strict();
export const HeaderPatchSchema = HeaderSchema.omit({ principalEntityId: true }).partial().strict();

export const HeaderDeliverySchema = z.object({
  // The organization's own provider account the Header's texts will be delivered through.
  telephonyProviderAccountId: z.string().trim().min(1).max(100),
}).strict();

export const ConsentTemplateSchema = z.object({
  principalEntityId: internalId("inpe"),
  brandName: text(100),
  scope: text(500),
  canonicalBody: text(1000).optional(),
  dltConsentTemplateId: dltId.optional(),
}).strict();
export const ConsentTemplatePatchSchema = ConsentTemplateSchema.omit({ principalEntityId: true }).partial().strict();

/** Control and invisible format characters, except the line breaks a template may hold. */
const FORBIDDEN_IN_FIXED_TEXT = /(?![\n\r])[\p{Cc}\p{Cf}]/u;

const SegmentSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("fixed"), value: z.string().min(1).max(2000).refine((value) => ![...value].some((character) => FORBIDDEN_IN_FIXED_TEXT.test(character)), "no control characters.") }).strict(),
  z.object({ type: z.literal("variable"), key: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/) }).strict(),
]);

const VariableSchema = z.object({
  key: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
  tag: z.enum(INDIA_VARIABLE_TAGS as [string, ...string[]]),
  maxLength: z.number().int().min(1).max(500),
  label: text(100).optional(),
}).strict();

export const TemplateStructureSchema = z.object({
  segments: z.array(SegmentSchema).min(1).max(100),
  variables: z.array(VariableSchema).max(50),
  // The Access Provider's recorded justification for the exception path, as the business copies it.
  variableExceptionReference: text(200).optional(),
}).strict();

export const ContentTemplateSchema = TemplateStructureSchema.extend({
  headerId: internalId("inhd"),
  category: z.enum(INDIA_TEMPLATE_CATEGORIES as [string, ...string[]]),
  consentTemplateId: internalId("inct").optional(),
  dltTemplateId: dltId.optional(),
}).strict();
export const ContentTemplatePatchSchema = ContentTemplateSchema.omit({ headerId: true }).partial().strict();

export const TemplatePreviewSchema = z.object({
  variables: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,39}$/), z.union([z.string().max(500), z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)]))
    .refine((values) => Object.keys(values).length <= 50, "at most 50 variables.").default({}),
}).strict();

export const AllowedResourceSchema = z.object({
  kind: z.enum(["url_domain", "url", "ott_link", "apk_link", "callback_number"]),
  value: z.string().trim().min(1).max(2048),
  // Narrow the resource to one template; absent, any template of the PE may carry it.
  templateId: internalId("intp").optional(),
}).strict();

export const TelemarketerChainSchema = z.object({
  principalEntityId: internalId("inpe"),
  chainReference: z.string().trim().regex(/^[A-Za-z0-9:_.-]{1,128}$/).optional(),
  hops: z.array(z.object({
    function: z.enum(["aggregator", "delivery"]),
    telemarketerName: text(200),
    telemarketerRegistrationId: dltId.optional(),
  }).strict()).min(1).max(4),
}).strict();

export const RouteSchema = z.object({
  headerId: internalId("inhd"),
  telemarketerChainId: internalId("intm").optional(),
  // Only the domestic DLT route exists today; international is a distinct class, never a fallback.
  routeClass: z.literal("domestic").default("domestic"),
}).strict();
export const RoutePatchSchema = z.object({ telemarketerChainId: internalId("intm").nullable() }).strict();

export const SubmitSchema = z.object({
  // The business says it filed this on the DLT portal. Approval is recorded only by Acalys (or a provider).
  externalRegistrationId: dltId.optional(),
}).strict();

export type ContentTemplateInput = z.infer<typeof ContentTemplateSchema>;
export type TemplateStructureInput = z.infer<typeof TemplateStructureSchema>;
