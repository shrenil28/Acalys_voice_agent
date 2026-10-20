import { Inject, Injectable } from "@nestjs/common";
import type { Database } from "../../common/db/database.js";
import { ApiError } from "../../common/errors/api-error.js";
import type { MessagingEndpointRef } from "./sms-domain.js";

type Reader = Pick<Database["db"], "select">;

/**
 * Registered message templates as the messaging core sees them (SMS phase 4A): provider- and
 * jurisdiction-neutral.
 *
 * Where a jurisdiction requires registered content (a regulator's registered templates), the caller
 * does not write the body: it names a template and supplies structured values, and the template's
 * owner renders the body from the registered structure, validating each value against its slot
 * first. The core only asks the registry to render and carries the result -- including a failed
 * validation -- to the compliance gate, which decides; it never renders, matches or "fixes" text.
 */

/** One value that failed its slot, by the slot's key and a closed code; never the value itself. */
export type TemplateValueProblem = { readonly variable: string; readonly code: string };

export type RenderedTemplate = {
  readonly templateId: string;
  readonly templateVersion: number;
  /** The rendered body, or null when a value failed (see `problems`). */
  readonly body: string | null;
  readonly problems: readonly TemplateValueProblem[];
  /** SHA-256 of the rendered body: what a decision and a message keep instead of the values. */
  readonly bodySha256: string | null;
};

export interface MessageTemplateRenderer {
  /** Whether this renderer owns templates with this id. */
  owns(templateId: string): boolean;
  /** The template rendered for this organization's endpoint; null when there is no such template for it. */
  renderTx(db: Reader, input: {
    orgId: string; endpoint: MessagingEndpointRef; templateId: string; variables: Readonly<Record<string, unknown>>;
  }): Promise<RenderedTemplate | null>;
}

export const MESSAGE_TEMPLATE_RENDERERS = Symbol("MESSAGE_TEMPLATE_RENDERERS");

@Injectable()
export class MessageTemplateRegistry {
  constructor(@Inject(MESSAGE_TEMPLATE_RENDERERS) private readonly renderers: readonly MessageTemplateRenderer[]) {}

  /**
   * Render a template for an endpoint. A template that is not this organization's, not for this
   * sender, or of no known kind is the same 404, so the route is no oracle for which exist.
   */
  async renderTx(db: Reader, input: {
    orgId: string; endpoint: MessagingEndpointRef; templateId: string; variables: Readonly<Record<string, unknown>>;
  }): Promise<RenderedTemplate> {
    const renderer = this.renderers.find((candidate) => candidate.owns(input.templateId));
    const rendered = renderer ? await renderer.renderTx(db, input) : null;
    if (!rendered) throw new ApiError(404, "SMS_TEMPLATE_NOT_FOUND", "No such message template for this sender in this organization.");
    return rendered;
  }
}
