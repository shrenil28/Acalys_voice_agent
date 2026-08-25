# Vapi product surface — Acalys gap ledger

Purpose: give the orchestrator an accurate, verified basis for choosing the next slice.

This is **analysis only**. Nothing here was implemented, and it starts no feature area.

- Vapi surface enumerated from `docs.vapi.ai/llms.txt`, the official documentation index
  (retrieved 2026-08-25). Not from memory.
- Acalys state read from the repository: `backend/src/modules/*`, every `@Controller` route
  prefix, `frontend/src/app/**/page.tsx`, `frontend/src/features/*`, and which frontend
  files import `@/lib/api`.

The governing rule: **Vapi's useful capability surface is the minimum floor; Vapi's schema is
not Acalys' architecture.** See `RUNTIME_SERVER_PARITY_LEDGER.md` for how that is applied in
practice.

---

## The headline finding

The dashboard is far ahead of the backend, and the gap is not evenly distributed.

```text
35   dashboard pages exist
18   frontend feature areas exist
 4   feature areas actually reach the API (assistants, auth, logs/calls, settings/webhooks)
14   feature areas have no API client at all
```

**This is the same defect class Phase 2C.4 just closed for one card**: a surface that
renders, accepts input, and discards it. 2C.4 fixed the Webhook Server card. The pattern is
repeated across most of the product.

Three distinct kinds of gap, which need very different amounts of work:

| Kind | Meaning | Cost |
|---|---|---|
| **A — Wiring** | Backend domain exists and is tested; the UI simply does not call it | Small, per surface |
| **B — Missing domain** | No management domain; UI is fixture-backed. Some (Phone Numbers, Squads) already have storage and read paths, which reduces the cost materially | Large, per resource |
| **C — Missing runtime** | Needs the voice runtime / telephony that does not exist | Largest |

---

## Resource-by-resource

Legend: ✅ implemented · ⚠️ partial · 🔌 backend exists, UI unwired · ❌ absent

| Vapi resource | Acalys backend | Acalys dashboard | Gap kind |
|---|---|---|---|
| Assistants | ✅ deep (drafts, versions, diff, restore, publish, tool bindings, Runtime Server) | ⚠️ partial — Advanced tab mostly inert apart from Webhook Server + platform events | A |
| Calls | ✅ dispatcher, state machine, capacity, logs, filters | ✅ logs/detail wired | ⚠️ C for real calls |
| Tools | ✅ full domain + versions + encrypted headers | 🔌 not wired | **A** |
| API keys | ✅ full domain, scoping, origin policy, audit | ✅ **wired** — real keys, one-time disclosure, revoke | — |
| Credentials | ✅ domain (OAuth2, encrypted secret, rotation, soft delete) | 🔌 not wired | **A** |
| Providers | ✅ `provider_catalog_entries` + `/catalog/providers` | 🔌 partially used | A |
| Webhooks (platform) | ✅ outbox, subscriptions, delivery log, replay, per-Assistant routing | ✅ wired | — |
| Squads | ⚠️ `squads` table + schema; read for Call filtering; **no CRUD controller/service** | ❌ fixture-backed | B (reduced) |
| **Phone Numbers** | ⚠️ `phone_numbers` table (provider/number/sipUri/name/soft-delete); `calls.phone_number_id` FK; read for Call filter hydration; **no CRUD controller/service** | ❌ fixture-backed | B (reduced) |
| Files | ❌ none (only Assistant file *bindings*) | ❌ fixture-backed | B |
| Knowledge Bases | ❌ none | ❌ none | B |
| Sessions / Chats | ❌ none | ❌ none | B |
| Campaigns | ❌ none | ❌ fixture-backed | B |
| Structured Outputs | ❌ none | ❌ fixture-backed | B |
| Simulations | ❌ none | ❌ fixture-backed | B |
| Evals | ❌ none | ❌ fixture-backed | B |
| Boards / Insights / Analytics | ❌ none | ❌ fixture-backed (`metrics`, `boards`, `monitoring`) | B |
| Scorecards | ❌ none | ❌ none | B |
| Voice Library | ❌ none | ❌ fixture-backed | B |
| Runtime message delivery | ❌ configuration only | n/a | **C** |

---

## What blocks what

```text
Phone Numbers (storage exists; no management domain)
   ├─ blocks 2C.3B  Phone Number webhook destination layer
   ├─ blocks        Vapi Server URL precedence: Tool → Assistant → [Phone Number] → Account
   ├─ blocks        inbound calls
   └─ blocks        Campaigns (outbound needs numbers)

Voice runtime (does not exist)
   ├─ blocks        runtime message DELIVERY (2C.4 built the configuration it will consume)
   ├─ blocks        real Calls rather than dispatch records
   ├─ blocks        transcripts, recordings, end-of-call reports
   └─ blocks        Insights / Analytics / Scorecards, which measure real calls

Tool runtime execution boundary
   └─ blocks        Tool-level Server URL precedence (the 4th layer)
```

Two of the four layers in Vapi's Server URL precedence chain are blocked on domains that are
incomplete. Neither is faked, and the resolver was built so they can be inserted without
redesigning Assistant persistence.

Note this ledger's own first draft claimed Phone Numbers had "no backend"; the table, the
`calls` foreign key and the filter-hydration read path all already exist. The correction
came from grepping the schema rather than trusting the module listing — which is exactly the
check the closing section argues for.

---

## Where the cheapest real progress is

**Kind A gaps are the best value in the repository right now.** Tools, API keys and
Credentials each have a complete, tested backend domain and a dashboard that never calls it.
Closing one is a wiring slice of roughly the size of 2C.4's frontend portion — no new
domain, no new migration, no blocked dependency — and each one removes a surface that
currently lies to the user in exactly the way 2C.4 was created to fix.

**Kind B**: Phone Numbers is the highest-leverage domain to complete, because it unblocks
the most downstream work (see the diagram above) — and it is cheaper than it first appears.
It is **not** greenfield: the `phone_numbers` table already exists with provider, number,
SIP URI, name and soft-delete; `calls.phone_number_id` already references it with
ON DELETE RESTRICT; and it is already read by Call filter-option hydration. What is missing
is the management domain — create/list/update/delete, provider validation, ownership and
authorization — not the storage model.

Squads is in the same shape and is smaller still: table and schema exist and are read for
Call filtering, with only the controller/service layer absent.

**Kind C** is a genuine project, not a micro-slice, and should be scoped deliberately.

---

## Finding (CLOSED): the API Keys page minted fake credentials

Investigated as the first candidate wiring slice, and fixed. Recorded because the reasoning
matters for the remaining wiring gaps.

It was worse than inert.

`frontend/src/features/api-keys/use-api-keys.ts` generates keys locally with
`crypto.randomUUID()` and persists them to `localStorage`. It also seeds a private/public
pair on first visit. Nothing reaches the backend. A user can reveal and copy a token that
authenticates nothing, on a page whose entire purpose is issuing credentials.

The backend (`dashboard/v1/api-keys`) is complete and tested: list, create, patch, revoke,
with `api_key:read`/`api_key:write` permissions, scope validation, allowed-origin
normalization, assistant-allowlist ownership checks, expiry validated against database time,
and audit events.

**Wiring it is not a pure wiring task**, because the UI model contradicts the backend model
in two ways that cannot both be true:

| UI assumes | Backend does | Consequence |
|---|---|---|
| Every key's token is revealable and copyable at any time | Returns the token **once**, at creation; only `prefix` is stored | "Reveal token" cannot work for an existing key. Preserving the button means preserving a lie. |
| Keys are "private" or "public" | Keys carry a `scopes[]` array (`assistant:read`, `call:write`, …) plus origin and assistant allowlists | The two-section layout has nothing to bind to |

A correct implementation shows the full token exactly once on creation and the `prefix`
thereafter — which is what the backend was built for, and the only model that is honest
about a secret it deliberately cannot re-read.

That is a visible change to a Vapi-shaped surface, on a security page, and Vapi's own API
key documentation could not be reached to confirm their model (both
`/api-reference/api-keys/create` and `/api-reference/authentication` returned Page Not
Found on 2026-08-25). Designing it on an assumption would violate the verify-then-design
rule this repository works by, so it is left for explicit direction rather than guessed at.

**Resolved** by wiring the real resource and changing only what the one-time-secret model
forces: the full secret appears once, immediately after creation and only for that session;
every other card shows `prefix`; revoked keys stay listed so their audit history remains
explicable. The two-section layout is kept and driven by a real security property — a key is
presented as "public" only when it cannot mutate anything.

The Playwright coverage does not stop at "a row appeared": it reveals the issued secret and
authenticates with it against the public Bearer API, then proves a tampered secret and a
revoked key are both rejected. That is the assertion the localStorage implementation could
never have passed, and the reason component tests alone were not enough here.

---

## A caution worth carrying

Phase 2C.4's first acceptance shipped an OpenAPI document still advertising
`advanced.serverUrl` after the API had stopped accepting it, because the claim "there is no
Assistant OpenAPI document" was made from a directory listing without opening the file.

The general form: **a surface being absent from where you looked is not evidence it is
absent.** For every gap marked ❌ above, the check was a route/controller/API-client search
rather than an assumption — but the table should still be re-verified against the code
before a slice is planned from it, not trusted because it is written down.
