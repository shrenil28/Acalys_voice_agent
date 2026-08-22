# Integration Notes

## Dashboard API boundary

The browser uses `/api/acalys/*` on the Next.js application. The route handler maps that path to `/dashboard/v1/*` on the control-plane backend. It forwards only an explicit header allowlist, including the HttpOnly session cookie, and propagates `Set-Cookie` back to the browser for login/logout/session rotation.

The gateway rejects browser access to `/runtime/*` paths and rejects unsafe cross-origin/cross-site mutations before contacting the backend. The backend independently enforces its configured dashboard `Origin` in production.

## Calls

The current Call slice is a durable control-plane implementation. Call creation persists the request, immutable Assistant runtime selection when required, initial state history, audit/outbox data and dispatch work. The media/provider execution plane is not yet implemented and is not simulated as success.

Scheduled Calls without an explicit Assistant version intentionally resolve the current published version at dispatch eligibility time. Explicitly pinned versions remain pinned.

## Runtime truth

Private Assistant or Tool drafts are editor state. Runtime resolution uses only published immutable versions plus separately stored runtime secrets. Decrypted runtime configuration is ephemeral and must not be persisted into Call rows, audit events, outbox payloads, logs or public API responses.

## Frontend truthfulness

When a backend domain is real, the UI must render only authoritative data. Missing future artifacts such as transcripts, recordings or analysis are shown as unavailable rather than filled with fixtures.
