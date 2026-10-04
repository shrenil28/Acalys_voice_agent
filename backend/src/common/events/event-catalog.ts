/**
 * The canonical registry of Acalys **platform events** -- the domain lifecycle events
 * written to `outbox_events` inside the emitting transaction.
 *
 * Two layers live here and must never be collapsed into one:
 *
 *   internal event catalog  (EVERY emitted event, for durable eventing,
 *   |                        observability, audit, recovery, internal consumers)
 *   |
 *   +-- webhook subscription catalog  (only `webhookDeliverable: true`)
 *
 * Registration is about completeness and compile-time safety. Customer visibility is a
 * public API contract decision. An event being registered here NEVER implies customers
 * may subscribe to it -- `webhookDeliverable` is the only thing that decides that, and it
 * is always explicit. Never infer customer visibility from an event's name or prefix.
 *
 * These are NOT Vapi `serverMessages`. Vapi server messages (`end-of-call-report`,
 * `tool-calls`, `status-update`, `hang`, ...) are per-Assistant *runtime* messages with
 * Tool -> Assistant -> Phone Number -> Organization destination precedence. They are a
 * separate contract implemented at the Assistant/runtime boundary and must not be
 * conflated with these control-plane platform events.
 *
 * Event types are public contract once customers can subscribe to them. Do not rename or
 * delete a `webhookDeliverable` entry -- mark it `deprecated` and keep serving it.
 */

export type EventDomain =
  | "assistants"
  | "assistant_folders"
  | "tools"
  | "credentials"
  | "calls"
  | "squads"
  | "phone_numbers"
  | "files"
  | "campaigns"
  | "structured_outputs"
  | "messages";

export type EventVisibility = "customer" | "internal";

/**
 * Which configuration layer may own this event's webhook destination.
 *
 * Declared per event rather than inferred from the type string: a prefix test like
 * `type.startsWith("assistant.")` would silently mis-route the moment a new naming shape
 * appears, and would say nothing about Call events that are Assistant-scoped despite not
 * being named that way.
 *
 * "assistant" additionally makes authoritative Assistant routing context REQUIRED at
 * emission (see the emitter), so routing can never be derived from payload contents.
 */
export type EventRoutingScope = "organization" | "assistant";

/**
 * Note on `call.dispatch.*`: those are internal dispatcher infrastructure and are never
 * delivered, so they declare "organization" rather than threading an Assistant routing
 * identity through the dispatcher for a destination that is never resolved.
 */

export type PlatformEventDefinition = {
  /** Stable wire identifier. Public contract when `webhookDeliverable` is true. */
  readonly type: string;
  /** Grouping for the dashboard. The UI must read this, never parse the type string. */
  readonly domain: EventDomain;
  /** `outbox_events.aggregate_type` for this event. Derived here so emitters cannot disagree. */
  readonly aggregateType: string;
  readonly label: string;
  readonly description: string;
  /** Who this event is for. Explicit; never inferred from the name. */
  readonly visibility: EventVisibility;
  /**
   * Required on every entry, so an externally deliverable event can never have an
   * undefined routing policy. Internal events still declare one for completeness.
   */
  readonly routingScope: EventRoutingScope;
  /**
   * Whether organizations may subscribe to this event and receive it over a webhook.
   * Must be false whenever `visibility` is "internal" (asserted by the catalog tests).
   */
  readonly webhookDeliverable: boolean;
  /** Set when an event is retired. It keeps being emitted/accepted; the UI can de-emphasize it. */
  readonly deprecated?: { readonly since: string; readonly replacedBy?: string };
};

/**
 * Dispatcher/orchestration mechanics are deliberately internal. `call.dispatch.completed`
 * means "the dispatcher finished its work", NOT "the voice Call completed" -- exposing it
 * would freeze internal lifecycle naming as customer contract and invite that exact
 * misreading. Customers observe Call truth through `call.queued` / `call.scheduled` /
 * `call.status.updated`. If dispatcher behaviour ever produces something customers
 * genuinely need, translate it into a public Call-domain event instead of exposing this.
 *
 * Per-user Assistant/Tool drafts are private working state that the runtime resolver
 * already excludes. An org-level webhook would broadcast one member's in-progress edits
 * to an external system, so draft events stay internal too.
 */
export const PLATFORM_EVENTS = [
  { type: "telephony_provider_account.created", domain: "credentials", aggregateType: "telephony_provider_account",
    label: "Telephony provider account created", description: "Encrypted carrier account created.",
    visibility: "internal", routingScope: "organization", webhookDeliverable: false },
  { type: "telephony_provider_account.rotated", domain: "credentials", aggregateType: "telephony_provider_account",
    label: "Telephony provider account rotated", description: "Carrier account credentials rotated.",
    visibility: "internal", routingScope: "organization", webhookDeliverable: false },
  { type: "telephony_provider_account.verification_checked", domain: "credentials", aggregateType: "telephony_provider_account",
    label: "Telephony provider account verification checked", description: "Current carrier credentials were checked.",
    visibility: "internal", routingScope: "organization", webhookDeliverable: false },
  { type: "telephony_provider_account.deleted", domain: "credentials", aggregateType: "telephony_provider_account",
    label: "Telephony provider account deleted", description: "Carrier account credentials erased.",
    visibility: "internal", routingScope: "organization", webhookDeliverable: false },
  { type: "phone_number.registered", domain: "phone_numbers", aggregateType: "phone_number",
    label: "Phone number registered", description: "Phone number registration registered.",
    visibility: "customer", routingScope: "organization", webhookDeliverable: true },
  { type: "phone_number.updated", domain: "phone_numbers", aggregateType: "phone_number",
    label: "Phone number updated", description: "Phone number registration updated.",
    visibility: "customer", routingScope: "organization", webhookDeliverable: true },
  { type: "phone_number.deleted", domain: "phone_numbers", aggregateType: "phone_number",
    label: "Phone number deleted", description: "Phone number registration deleted.",
    visibility: "customer", routingScope: "organization", webhookDeliverable: true },
  { type: "phone_number.provider_account_adopted", domain: "phone_numbers", aggregateType: "phone_number",
    label: "Phone number carrier account adopted", description: "Legacy per-number carrier credentials moved onto a telephony provider account.",
    visibility: "internal", routingScope: "organization", webhookDeliverable: false },
  { type: "sms_message.status_changed", domain: "messages", aggregateType: "sms_message",
    label: "SMS status changed",
    description: "An outbound SMS was recorded, accepted, sent, delivered or failed. Ids, state and a closed failure code only; never a number or the text.",
    visibility: "customer", routingScope: "organization", webhookDeliverable: true },
  { type: "sms_message.received", domain: "messages", aggregateType: "sms_message",
    label: "SMS received",
    description: "A text arrived on one of the organization's numbers; keyword is opt_out, opt_in or help when it was one, and consent is revoked or resubscribed when the text changed the recipient's opt-out (a keyword, or a plain request such as \"stop texting me\"). Never the number or the text.",
    visibility: "customer", routingScope: "organization", webhookDeliverable: true },
  { type: "sms_message.revocation_uncertain", domain: "messages", aggregateType: "sms_message",
    label: "SMS possibly a revocation",
    description: "An inbound text may ask to stop texts but is not plainly a request; nothing was changed. The detector rule only; never the number or the text. For review.",
    visibility: "internal", routingScope: "organization", webhookDeliverable: false },
  { type: "phone_number.lifecycle_changed", domain: "phone_numbers", aggregateType: "phone_number",
    label: "Phone number lifecycle changed",
    description: "A phone number moved between lifecycle states (connecting, active, action required, failing, releasing, release blocked, released).",
    visibility: "customer", routingScope: "organization", webhookDeliverable: true },
  { type: "phone_number.deprovisioned", domain: "phone_numbers", aggregateType: "phone_number",
    label: "Phone number deprovisioned", description: "Remote telephony teardown completed.",
    visibility: "internal", routingScope: "organization", webhookDeliverable: false },

  // --- Assistant folders -------------------------------------------------------------
  {
    type: "assistant_folder.created",
    domain: "assistant_folders",
    aggregateType: "assistant_folder",
    label: "Folder created",
    description: "An Assistant folder was created.",
    routingScope: "organization",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "assistant_folder.renamed",
    domain: "assistant_folders",
    aggregateType: "assistant_folder",
    label: "Folder renamed",
    description: "An Assistant folder was renamed.",
    routingScope: "organization",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "assistant_folder.deleted",
    domain: "assistant_folders",
    aggregateType: "assistant_folder",
    label: "Folder deleted",
    description: "An Assistant folder was deleted. Assistants inside it are moved out, not deleted.",
    routingScope: "organization",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "assistant_folder.reordered",
    domain: "assistant_folders",
    aggregateType: "assistant_folder",
    label: "Folder reordered",
    description: "Dashboard display ordering changed. Presentation-only, so not delivered externally.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },

  // --- Squads ------------------------------------------------------------------------
  {
    type: "squad.created",
    domain: "squads",
    aggregateType: "squad",
    label: "Squad created",
    description: "A new Squad was created.",
    routingScope: "organization",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "squad.updated",
    domain: "squads",
    aggregateType: "squad",
    label: "Squad updated",
    description: "A Squad's name, overrides or variables changed.",
    routingScope: "organization",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "squad.composition_replaced",
    domain: "squads",
    aggregateType: "squad",
    label: "Squad composition replaced",
    description: "A Squad's members, handoff tools and destinations were replaced.",
    routingScope: "organization",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "squad.deleted",
    domain: "squads",
    aggregateType: "squad",
    label: "Squad deleted",
    description: "A Squad was deleted.",
    routingScope: "organization",
    visibility: "customer",
    webhookDeliverable: true,
  },

  // --- Assistants --------------------------------------------------------------------
  {
    type: "assistant.created",
    domain: "assistants",
    aggregateType: "assistant",
    label: "Assistant created",
    description: "A new Assistant was created.",
    routingScope: "assistant",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "assistant.updated",
    domain: "assistants",
    aggregateType: "assistant",
    label: "Assistant updated",
    description: "An Assistant's configuration changed.",
    routingScope: "assistant",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "assistant.deleted",
    domain: "assistants",
    aggregateType: "assistant",
    label: "Assistant deleted",
    description: "An Assistant was soft-deleted.",
    routingScope: "assistant",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "assistant.reordered",
    domain: "assistants",
    aggregateType: "assistant",
    label: "Assistants reordered",
    description: "Dashboard display ordering changed within a folder. Presentation-only, so not delivered externally.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },
  {
    type: "assistant.moved",
    domain: "assistants",
    aggregateType: "assistant",
    label: "Assistant moved",
    description: "An Assistant moved between folders or changed position.",
    routingScope: "assistant",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "assistant.secret.cleared",
    domain: "assistants",
    aggregateType: "assistant",
    label: "Assistant secret cleared",
    description: "An Assistant's stored operational secret was cleared. Never carries secret material.",
    routingScope: "assistant",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "assistant.tool_bindings.updated",
    domain: "assistants",
    aggregateType: "assistant",
    label: "Assistant tool bindings updated",
    description: "The Tools bound to an Assistant, or their version pinning, changed.",
    routingScope: "assistant",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "assistant.version.created",
    domain: "assistants",
    aggregateType: "assistant",
    label: "Assistant version created",
    description: "An immutable Assistant version was created.",
    routingScope: "assistant",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "assistant.version.published",
    domain: "assistants",
    aggregateType: "assistant",
    label: "Assistant version published",
    description: "An Assistant version became the published version used at runtime.",
    routingScope: "assistant",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "assistant.version.restored",
    domain: "assistants",
    aggregateType: "assistant",
    label: "Assistant version restored",
    description: "A historical Assistant version was restored.",
    routingScope: "assistant",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "assistant.version.metadata.updated",
    domain: "assistants",
    aggregateType: "assistant",
    label: "Assistant version metadata updated",
    description: "An Assistant version's label or notes changed. The snapshot itself stays immutable.",
    routingScope: "assistant",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "assistant.draft.created",
    domain: "assistants",
    aggregateType: "assistant",
    label: "Assistant draft created",
    description: "Per-user private draft state. Not delivered externally.",
    routingScope: "assistant",
    visibility: "internal",
    webhookDeliverable: false,
  },
  {
    type: "assistant.draft.updated",
    domain: "assistants",
    aggregateType: "assistant",
    label: "Assistant draft updated",
    description: "Per-user private draft state. Not delivered externally.",
    routingScope: "assistant",
    visibility: "internal",
    webhookDeliverable: false,
  },
  {
    type: "assistant.draft.discarded",
    domain: "assistants",
    aggregateType: "assistant",
    label: "Assistant draft discarded",
    description: "Per-user private draft state. Not delivered externally.",
    routingScope: "assistant",
    visibility: "internal",
    webhookDeliverable: false,
  },
  {
    type: "assistant.draft.secret.cleared",
    domain: "assistants",
    aggregateType: "assistant",
    label: "Assistant draft secret cleared",
    description: "Per-user private draft state. Not delivered externally.",
    routingScope: "assistant",
    visibility: "internal",
    webhookDeliverable: false,
  },

  // --- Tools -------------------------------------------------------------------------
  {
    type: "tool.created",
    domain: "tools",
    aggregateType: "tool",
    label: "Tool created",
    description: "A new reusable Tool was created.",
    routingScope: "organization",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "tool.updated",
    domain: "tools",
    aggregateType: "tool",
    label: "Tool updated",
    description: "A Tool's configuration changed.",
    routingScope: "organization",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "tool.deleted",
    domain: "tools",
    aggregateType: "tool",
    label: "Tool deleted",
    description: "A Tool was soft-deleted.",
    routingScope: "organization",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "tool.version.published",
    domain: "tools",
    aggregateType: "tool",
    label: "Tool version published",
    description: "A Tool version became the published version used by Latest bindings.",
    routingScope: "organization",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "tool.version.metadata.updated",
    domain: "tools",
    aggregateType: "tool",
    label: "Tool version metadata updated",
    description: "A Tool version's label or notes changed. The snapshot itself stays immutable.",
    routingScope: "organization",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "tool.version.restored_to_draft",
    domain: "tools",
    aggregateType: "tool",
    label: "Tool version restored to draft",
    description: "A historical Tool version was restored into a working draft.",
    routingScope: "organization",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "tool.draft.updated",
    domain: "tools",
    aggregateType: "tool",
    label: "Tool draft updated",
    description: "Per-user private draft state. Not delivered externally.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },
  {
    type: "tool.draft.discarded",
    domain: "tools",
    aggregateType: "tool",
    label: "Tool draft discarded",
    description: "A member discarded their own unpublished Tool draft. Per-user private draft state, so it is not delivered externally.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },

  // --- Credentials -------------------------------------------------------------------
  {
    type: "credential.created",
    domain: "credentials",
    aggregateType: "credential",
    label: "Credential created",
    description: "An organization credential was created. Never carries secret material.",
    routingScope: "organization",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "credential.deleted",
    domain: "credentials",
    aggregateType: "credential",
    label: "Credential deleted",
    description: "An organization credential was deleted.",
    routingScope: "organization",
    visibility: "customer",
    webhookDeliverable: true,
  },

  // --- Files -------------------------------------------------------------------------
  /**
   * `file.created` is internal on purpose. It means "an upload was initiated", which is a
   * claim about a client's intention, not about anything durable: the upload may be
   * abandoned and reaped without a byte ever landing. `file.uploaded` is the first fact a
   * customer integration can act on, because by then the content is stored and verified.
   */
  {
    type: "file.created",
    domain: "files",
    aggregateType: "file",
    label: "File upload initiated",
    description: "A File record was created and an upload was initiated. Internal: the upload may never complete.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },
  {
    type: "file.uploaded",
    domain: "files",
    aggregateType: "file",
    label: "File uploaded",
    description: "File content was stored and verified against its declared size and checksum.",
    routingScope: "organization",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "file.processing.started",
    domain: "files",
    aggregateType: "file",
    label: "File processing started",
    description: "Ingestion began parsing and chunking a File. Internal worker mechanics.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },
  {
    type: "file.ready",
    domain: "files",
    aggregateType: "file",
    label: "File ready",
    description: "A File was parsed and chunked and can be added to a Knowledge Base.",
    routingScope: "organization",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "file.failed",
    domain: "files",
    aggregateType: "file",
    label: "File failed",
    description: "Ingestion failed. Carries the classified error code only, never document content.",
    routingScope: "organization",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "file.deleted",
    domain: "files",
    aggregateType: "file",
    label: "File deleted",
    description: "A File was deleted, removing it from every Knowledge Base that contained it.",
    routingScope: "organization",
    visibility: "customer",
    webhookDeliverable: true,
  },

  /**
   * There are deliberately no `knowledge_base.*` events.
   *
   * A Knowledge Base is a named set of file ids inside a Query Tool's configuration, not a
   * resource with its own lifecycle. Changing one IS a Tool change, which `tool.updated`
   * already reports; adding a parallel event for the same state change would leave
   * subscribers double-counting it or guessing which of the two is authoritative. The
   * durable things -- the Files themselves -- have their own events above.
   */

  // --- Calls: public lifecycle -------------------------------------------------------
  {
    type: "call.queued",
    domain: "calls",
    aggregateType: "call",
    label: "Call queued",
    description: "A Call was accepted and queued for dispatch.",
    routingScope: "assistant",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "call.scheduled",
    domain: "calls",
    aggregateType: "call",
    label: "Call scheduled",
    description: "A Call was accepted with a future schedule window.",
    routingScope: "assistant",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "call.status.updated",
    domain: "calls",
    aggregateType: "call",
    label: "Call status updated",
    description: "A Call moved between lifecycle states. This is the authoritative customer-facing Call signal.",
    routingScope: "assistant",
    visibility: "customer",
    webhookDeliverable: true,
  },

  // --- Calls: dispatcher internals (never customer-visible) ---------------------------
  {
    type: "call.dispatch.leased",
    domain: "calls",
    aggregateType: "call",
    label: "Dispatch lease acquired",
    description: "Internal dispatcher ownership mechanics.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },
  {
    type: "call.dispatch.acknowledged",
    domain: "calls",
    aggregateType: "call",
    label: "Dispatch acknowledged",
    description: "Internal dispatch boundary between Acalys and a transport provider.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },
  {
    type: "call.dispatch.completed",
    domain: "calls",
    aggregateType: "call",
    label: "Dispatch work completed",
    description:
      "Internal: the dispatcher finished its orchestration work. This is NOT 'the voice Call completed' -- customers observe that through call.status.updated.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },
  {
    type: "call.dispatch.retry_scheduled",
    domain: "calls",
    aggregateType: "call",
    label: "Dispatch retry scheduled",
    description: "Internal dispatcher retry/backoff mechanics.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },
  {
    type: "call.dispatch.dead_lettered",
    domain: "calls",
    aggregateType: "call",
    label: "Dispatch dead-lettered",
    description:
      "Internal: the dispatcher exhausted its attempt budget. The customer-facing consequence surfaces as a terminal call.status.updated.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },
  {
    type: "call.dispatch.lease_expired",
    domain: "calls",
    aggregateType: "call",
    label: "Dispatch lease expired",
    description: "Internal dispatcher crash-recovery mechanics.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },
  {
    type: "call.dispatch.cancelled",
    domain: "calls",
    aggregateType: "call",
    label: "Dispatch cancelled",
    description: "Internal dispatcher cancellation mechanics.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },

  // --- Campaigns ---------------------------------------------------------------------
  /**
   * Every campaign lifecycle fact is registered, and NONE of them is webhookDeliverable.
   *
   * That is not an oversight and it is not a downgrade. Campaigns carry their own customer
   * delivery contract: a per-campaign `serverMessages` selection, sent to a per-campaign
   * destination, both FROZEN onto the campaign at launch. This catalog's delivery path
   * resolves its destination and its audience from CURRENT organization configuration, which
   * is the opposite policy -- a campaign's destination must keep meaning what it meant when
   * the operator agreed to it, however the org's defaults move afterwards.
   *
   * Delivering the same fact down both paths would leave a subscriber double-counting it and
   * guessing which one is authoritative. That is exactly the reasoning recorded above for
   * knowledge-base changes, applied to a case where the two paths would also disagree about
   * where to send.
   *
   * So these exist here for what this catalog is actually for -- completeness, compile-time
   * safety, observability, audit, recovery and internal consumers -- and customer delivery
   * happens in `campaign_server_messages`.
   *
   * Routing is `organization`: a campaign is an organization-level resource that may target a
   * Squad, so it has no single authoritative Assistant identity to route by.
   */
  {
    type: "campaign.created",
    domain: "campaigns",
    aggregateType: "campaign",
    label: "Campaign created",
    description: "A Campaign and its complete audience were created in one transaction.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },
  {
    type: "campaign.started",
    domain: "campaigns",
    aggregateType: "campaign",
    label: "Campaign started",
    description: "A Campaign became in-progress and its contacts became eligible to dial.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },
  {
    type: "campaign.ended",
    domain: "campaigns",
    aggregateType: "campaign",
    label: "Campaign ended",
    description: "Every contact reached a terminal status and no Campaign-owned Call is still outstanding.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },
  {
    type: "campaign.cancelled",
    domain: "campaigns",
    aggregateType: "campaign",
    label: "Campaign cancelled",
    description: "A Campaign was cancelled. Contacts that had not crossed the Call-creation boundary will never produce one; Calls already placed continue.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },
  {
    type: "campaign.archived",
    domain: "campaigns",
    aggregateType: "campaign",
    label: "Campaign archived",
    description: "A Campaign was soft-archived. History, contacts, Call links and metrics source data are preserved.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },
  {
    type: "campaign.contact.dispatched",
    domain: "campaigns",
    aggregateType: "campaign_contact",
    label: "Campaign contact dispatched",
    description: "A Campaign Contact produced exactly one ordinary Call. Emitted in the same commit as the Call insert and the contact's call_id.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },
  {
    type: "campaign.contact.completed",
    domain: "campaigns",
    aggregateType: "campaign_contact",
    label: "Campaign contact completed",
    description: "A Campaign Contact's Call reached a terminal state having actually been placed.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },
  {
    type: "campaign.contact.failed",
    domain: "campaigns",
    aggregateType: "campaign_contact",
    label: "Campaign contact failed",
    description: "A Campaign Contact could not be dialed, or its Call never reached the network.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },
  {
    type: "campaign.contact.skipped",
    domain: "campaigns",
    aggregateType: "campaign_contact",
    label: "Campaign contact skipped",
    description: "A pre-dial decision declined this contact. No Call was created.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },
  {
    type: "campaign.contact.predial_failed",
    domain: "campaigns",
    aggregateType: "campaign_contact",
    label: "Campaign contact pre-dial failed",
    description: "A pre-dial decision was unavailable or ambiguous, so the contact was failed closed. No Call was created.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },

  // --- Structured Outputs -------------------------------------------------------------
  /**
   * Definition lifecycle, registered for audit, recovery and internal consumers.
   *
   * Deliberately NOT customer-deliverable. Customers observe structured outputs through the
   * Call artifact, which is where the reference platform surfaces them too; a webhook fired
   * because somebody renamed a definition would be noise on a subscription that exists to
   * carry call outcomes. The payloads carry identifiers and counts only -- never a schema, a
   * prompt, or anything extracted.
   */
  {
    type: "structured_output.created",
    domain: "structured_outputs",
    aggregateType: "structured_output",
    label: "Structured Output created",
    description: "A structured-output definition was created.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },
  {
    type: "structured_output.updated",
    domain: "structured_outputs",
    aggregateType: "structured_output",
    label: "Structured Output updated",
    description: "A structured-output definition changed. A change to the executable definition also mints a new immutable revision.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },
  /**
   * The one customer-visible structured-output event.
   *
   * The reference platform delivers extracted VALUES inline in its end-of-call report. Acalys
   * notifies that they are ready and leaves the values to be read from the Call, for a reason
   * that is not stylistic: an outbox payload is durable and replayed, so putting extracted
   * content in one would store it in a second place -- and a result the organization's
   * compliance mode says must not be stored would be stored there anyway. Identifiers and
   * counts carry the signal without carrying the conversation.
   */
  {
    type: "call.structured_outputs.completed",
    domain: "structured_outputs",
    aggregateType: "call",
    label: "Call structured outputs completed",
    description: "Every structured output planned for a Call has finished. Read the Call to get the extracted values.",
    routingScope: "assistant",
    visibility: "customer",
    webhookDeliverable: true,
  },
  {
    type: "structured_output.deleted",
    domain: "structured_outputs",
    aggregateType: "structured_output",
    label: "Structured Output deleted",
    description: "A structured-output definition was deleted. Historical Call results and their frozen revisions survive.",
    routingScope: "organization",
    visibility: "internal",
    webhookDeliverable: false,
  },
] as const satisfies readonly PlatformEventDefinition[];

/** Every registered platform event type. Emitters accept only these, enforced at compile time. */
export type PlatformEventType = (typeof PLATFORM_EVENTS)[number]["type"];

const BY_TYPE: ReadonlyMap<string, PlatformEventDefinition> = new Map(
  PLATFORM_EVENTS.map((event) => [event.type, event]),
);

/** Canonical catalog order, used to normalize stored subscriptions into a stable shape. */
const CANONICAL_ORDER: ReadonlyMap<string, number> = new Map(
  PLATFORM_EVENTS.map((event, index) => [event.type, index]),
);

export function isPlatformEventType(value: unknown): value is PlatformEventType {
  return typeof value === "string" && BY_TYPE.has(value);
}

export function platformEvent(type: PlatformEventType): PlatformEventDefinition {
  const event = BY_TYPE.get(type);
  // Unreachable through the typed emitter; reachable only via a cast or `unknown` input.
  if (!event) throw new Error(`Unregistered platform event type: ${type}`);
  return event;
}

/**
 * The customer-facing subscription catalog. This is the ONLY source the webhook settings
 * API may expose -- internal events must never reach the dashboard checklist.
 */
export function webhookDeliverableEvents(): readonly PlatformEventDefinition[] {
  return PLATFORM_EVENTS.filter((event) => event.webhookDeliverable);
}

/**
 * Whether an org may receive this event over a webhook. Takes `string` rather than
 * `PlatformEventType` because the publisher reads event types back out of the database,
 * where an older/corrupted row could hold something no longer registered. Unknown types
 * are not deliverable, so the publisher fails closed instead of throwing.
 */
export function isWebhookDeliverable(type: string): boolean {
  return BY_TYPE.get(type)?.webhookDeliverable === true;
}

export function compareCanonicalEventOrder(a: string, b: string): number {
  const left = CANONICAL_ORDER.get(a);
  const right = CANONICAL_ORDER.get(b);
  if (left === undefined || right === undefined) return a.localeCompare(b);
  return left - right;
}

/** Event types whose destination may be owned by an Assistant-level override. */
export type AssistantScopedEventType = Extract<
  (typeof PLATFORM_EVENTS)[number],
  { routingScope: "assistant" }
>["type"];

/** Event types that always route at the organization layer. */
export type OrganizationScopedEventType = Extract<
  (typeof PLATFORM_EVENTS)[number],
  { routingScope: "organization" }
>["type"];

export function eventRoutingScope(type: string): EventRoutingScope | undefined {
  return BY_TYPE.get(type)?.routingScope;
}

/**
 * Whether this event may consult an Assistant-level destination override.
 *
 * Takes `string` because the publisher reads the type back from a historical row. An
 * unrecognized type is not Assistant-scoped, so routing falls back to the organization
 * rather than guessing.
 */
export function isAssistantScopedEvent(type: string): boolean {
  return BY_TYPE.get(type)?.routingScope === "assistant";
}
