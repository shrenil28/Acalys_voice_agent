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
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? "silent";
