# Acalys Web Security

The dashboard is a browser client of the Acalys control plane. It must not become a secret store or a privileged backend.

## Rules

- Authentication uses an HttpOnly server-issued session cookie.
- Private API keys, provider credentials and webhook secrets must never be stored in browser localStorage/sessionStorage.
- Environment variables prefixed with `NEXT_PUBLIC_` are public browser configuration and must never contain secrets.
- Production browser traffic should use the same-origin `/api/acalys` gateway.
- Unsafe gateway mutations reject cross-origin/cross-site requests before forwarding.
- Private runtime callback routes are not exposed through the browser gateway.
- Responses containing dashboard data use `Cache-Control: no-store`.
- Error screens must not render stack traces or secret-bearing upstream payloads.

Repository-wide security requirements are documented in `../docs/SECURITY.md` and `../docs/ENGINEERING_CONSTITUTION.md`.
