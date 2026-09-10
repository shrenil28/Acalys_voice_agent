import { ulid } from "ulid";

const PREFIX = {
  user: "usr",
  phoneNumber: "pn",
  organization: "org",
  session: "sess",
  apiKey: "key",
  assistant: "asst",
  assistantFolder: "fld",
  assistantVersion: "asstv",
  assistantDraft: "asstd",
  assistantDraftTool: "asdt",
  credential: "cred",
  tool: "tool",
  toolPart: "tlp",
  toolVersion: "toolv",
  toolVersionHeader: "tvh",
  toolDraft: "toold",
  toolDraftHeader: "tdh",
  squad: "squad",
  squadMember: "sqm",
  squadHandoffTool: "sqht",
  squadHandoffDestination: "sqhd",
  audit: "audit",
  event: "evt",
  idempotency: "idem",
  call: "call",
  callBatch: "callb",
  callTransition: "calltr",
  callRuntimeResolution: "callrr",
  callRuntimeSquadGraph: "callsg",
  callDispatchJob: "calldj",
  callDispatchAttempt: "callda",
  callConcurrencyLease: "callcl",
  runtimeSession: "rts",
  durableJob: "djob",
  webhookDelivery: "whd",
  webhookReplay: "whr",
  file: "file",
  knowledgeBase: "kb",
  providerUsageEvent: "usage",
  inboundAdmission: "inadm",
  livekitSipBinding: "lksip",
} as const;

export type IdKind = keyof typeof PREFIX;

export function newId(kind: IdKind): string {
  return `${PREFIX[kind]}_${ulid().toLowerCase()}`;
}
