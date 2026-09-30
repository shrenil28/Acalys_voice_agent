import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.NODE_ENV = "test";
process.env.PORT = process.env.PORT ?? "4100";
process.env.HOST = process.env.HOST ?? "127.0.0.1";
/**
 * The integration suites DROP AND RECREATE the schema, so pointing them at a database
 * somebody is using destroys its contents. Falling back to DATABASE_URL made that a single
 * `set -a; . .env` away, and it happened: a full run against a developer's `acalys_local`
 * deleted their organization, Assistants and session.
 *
 * TEST_DATABASE_URL is therefore preferred, and an inherited DATABASE_URL is only accepted
 * when it names an obviously disposable database. Anything else fails loudly with the fix,
 * rather than quietly wiping real data.
 */
const DISPOSABLE_DATABASE = /\/(acalys_test|acalys_ci|[A-Za-z0-9_]*_test|[A-Za-z0-9_]*_probe|[A-Za-z0-9_]*_upgrade)(\?|$)/;
const DEFAULT_TEST_DATABASE_URL = "postgres://acalys:acalys@127.0.0.1:5432/acalys_test";

function resolveTestDatabaseUrl(): string {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
  const inherited = process.env.DATABASE_URL;
  if (!inherited) return DEFAULT_TEST_DATABASE_URL;
  if (DISPOSABLE_DATABASE.test(inherited)) return inherited;
  throw new Error(
    `Refusing to run destructive integration tests against ${inherited.replace(/:[^:@/]*@/, ":***@")}.\n` +
    "These suites drop and recreate the schema. Set TEST_DATABASE_URL to a disposable database, e.g.\n" +
    `  TEST_DATABASE_URL=${DEFAULT_TEST_DATABASE_URL} npm run test:integration`,
  );
}

process.env.DATABASE_URL = resolveTestDatabaseUrl();
process.env.REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";
process.env.DASHBOARD_ORIGIN = process.env.DASHBOARD_ORIGIN ?? "http://localhost:3000";
process.env.SESSION_COOKIE_NAME = "acalys_session";
process.env.SESSION_TTL_SECONDS = "3600";
process.env.SESSION_IDLE_TTL_SECONDS = "900";
process.env.SESSION_TOUCH_INTERVAL_SECONDS = "60";
process.env.SESSION_MAX_ACTIVE_PER_USER = "5";
process.env.SESSION_REAPER_INTERVAL_SECONDS = "300";
process.env.SESSION_REVOKED_RETENTION_DAYS = "90";
process.env.AUTH_LOGIN_FAILURE_LIMIT = "5";
process.env.AUTH_LOGIN_FAILURE_WINDOW_SECONDS = "600";
process.env.AUTH_LOGIN_THROTTLE_KEY_SECRET = "test-login-throttle-secret-at-least-32-bytes";
process.env.CREDENTIAL_MASTER_KEY_BASE64 = process.env.CREDENTIAL_MASTER_KEY_BASE64 ?? Buffer.alloc(32, 7).toString("base64");
process.env.TRUST_PROXY_HOPS = "0";
/**
 * Object storage for the suite: a filesystem root under the OS temp directory, unique per
 * run. Uploaded bytes are real files written through the real adapter -- the tests exercise
 * the same storage path production does -- but they cannot collide between concurrent runs
 * and nothing is written inside the repository.
 */
process.env.FILE_STORAGE_PROVIDER = "filesystem";
process.env.FILE_STORAGE_FILESYSTEM_ROOT = process.env.FILE_STORAGE_FILESYSTEM_ROOT
  ?? mkdtempSync(join(tmpdir(), "acalys-object-store-"));
/** The deterministic embedder: real retrieval, no network, no provider credentials. */
process.env.EMBEDDING_PROVIDER = "deterministic";
process.env.EMBEDDING_MODEL = "acalys-hash-v1";
process.env.EMBEDDING_DIMENSIONS = "256";
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? "silent";

/**
 * A LiveKit deployment with more than one served project.
 *
 * Needed so the per-organization project tests can exercise the case that actually matters:
 * two organizations holding DIFFERENT key/secret pairs for the SAME server. A deployment that
 * serves one project cannot express that, and the cross-tenant aliasing it guards against
 * would go undetected.
 */
process.env.RUNTIME_REALTIME_PROVIDER = process.env.RUNTIME_REALTIME_PROVIDER ?? "livekit";
process.env.LIVEKIT_URL = process.env.LIVEKIT_URL ?? "wss://platform.livekit.cloud";
process.env.LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY ?? "APIplatformkey";
/**
 * The test platform project is stated to be in India, so the suites that provision Indian numbers
 * (Exotel, Vobiz, Vonage) exercise their own behaviour; the India media rule is tested with an
 * organization project that says it is elsewhere.
 */
process.env.LIVEKIT_MEDIA_REGION = process.env.LIVEKIT_MEDIA_REGION ?? "in";
process.env.LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET ?? "platform-signing-secret";
process.env.LIVEKIT_ADDITIONAL_SERVED_PROJECT_URLS =
  process.env.LIVEKIT_ADDITIONAL_SERVED_PROJECT_URLS
  ?? "wss://shared.livekit.cloud,wss://p1.livekit.cloud,wss://p2.livekit.cloud,wss://acme.livekit.cloud"
    // A project no other suite provisions into, so a test can revoke the credential that
    // administers its SIP binding without disturbing another test's binding. SIP bindings are
    // keyed by SERVER, so two suites sharing a URL share one binding.
    + ",wss://revoked.livekit.cloud"
    // Two more projects a single suite can own outright. Bindings are keyed by SERVER, so a
    // test that rotates a credential or fails a project needs one no other test depends on.
    + ",wss://rotate.livekit.cloud,wss://crashed.livekit.cloud";

/**
 * The public URL a carrier signs against.
 *
 * Deployment configuration rather than anything derived per request: a carrier signature covers
 * the URL, and reconstructing it from `Host`/`X-Forwarded-*` would let the party being
 * authenticated choose the message being verified.
 */
process.env.TELEPHONY_PUBLIC_BASE_URL =
  process.env.TELEPHONY_PUBLIC_BASE_URL ?? "https://carrier.acalys.test";
