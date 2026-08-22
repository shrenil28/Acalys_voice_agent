# Acalys Web

Production web dashboard for the Acalys voice-AI platform.

## Stack

- Next.js 16 App Router
- React 19
- TypeScript strict mode
- Tailwind CSS 4
- Base UI / shadcn-compatible primitives

## Structure

```text
src/
  app/            Next.js routes and same-origin API gateway
  features/       Acalys product features
  components/ui/  reusable low-level UI primitives
  hooks/          cross-feature React utilities only
  lib/            dashboard API and shared runtime utilities
  types/          frontend domain contracts
public/
  assets/         product UI assets
  brand/          Acalys brand assets
```

Feature code is organized by Acalys domain. Product-specific state, stores, components and feature helpers stay with their owning feature; only genuinely cross-cutting utilities live in shared directories.

## Environment

```bash
cp .env.example .env.local
```

`NEXT_PUBLIC_ACALYS_DASHBOARD_API_URL` defaults to the same-origin `/api/acalys` gateway. `ACALYS_DASHBOARD_INTERNAL_URL` is server-only and tells that gateway where the Acalys control plane is reachable.

## Development

```bash
npm ci
npm run dev
```

## Quality gates

```bash
npm run lint
npm run typecheck
npm run build
npm run check
```

Use Node.js 24.19.x. The committed lockfile is authoritative for CI and release builds.

## Security boundary

Browser requests should normally stay same-origin through `/api/acalys`. The gateway:

- allowlists request/response headers;
- forwards the HttpOnly dashboard session cookie and backend `Set-Cookie`;
- rejects cross-origin/cross-site mutations before proxying;
- never exposes private `/runtime/*` callback routes;
- returns `no-store` responses.

Secrets must never use a `NEXT_PUBLIC_` environment variable.
