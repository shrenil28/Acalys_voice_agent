# Acalys Architecture

## System boundary

Acalys is split into a control plane and a voice data plane.

```text
Web / Desktop / CLI / SDKs
            |
            v
      API / Edge layer
            |
     +------+------+
     |             |
     v             v
Control Plane   Voice Runtime
     |             |
 PostgreSQL      LiveKit
 Redis           STT / LLM / TTS
 Object Store    SIP / PSTN / Tools
     |             |
     +------Events-+
            |
 Webhooks / Analytics / Billing / Monitoring
```

## Control plane

The NestJS/Fastify backend owns identity, organizations, RBAC, API keys, credentials, Assistants and versions, Tools and versions, Calls, Files, Knowledge Bases, Phone Numbers, Squads, Campaigns, Evals, Simulations, Structured Outputs, monitoring, analytics, webhooks, usage and billing.

## Voice data plane

LiveKit is the selected media/session layer. Acalys remains authoritative for call identity, version selection, status, billing, audit and artifacts. Provider integrations are adapters around Acalys contracts rather than domain-specific business logic.

## Persistence

- PostgreSQL: authoritative transactional state and immutable history.
- Redis: queues, coordination, rate limiting and short-lived state; never authoritative business truth.
- S3-compatible object storage: uploaded files, recordings, transcripts, exports and large artifacts.
- Analytics store: introduced when high-volume logs/metrics require it; PostgreSQL remains the source of record.

## Frontend organization

The Next.js application is feature-first:

```text
src/
  app/                   route composition
  features/              product/domain UI
  components/ui/         reusable low-level UI primitives
  hooks/                 cross-feature React utilities only
  lib/                   API and shared runtime utilities
  types/                 shared frontend contracts
```

Legacy extraction namespaces and tool-specific scaffolding are excluded from the production tree.

## Transport

Browser dashboard traffic defaults to the same-origin Next.js route handler under `/api/acalys`. That gateway forwards only allowlisted headers, preserves the HttpOnly session cookie and `Set-Cookie`, blocks browser access to private runtime callback paths, and proxies to `/dashboard/v1/*` on the control plane.

Public developer APIs remain separate from dashboard routes and use scoped API keys.
