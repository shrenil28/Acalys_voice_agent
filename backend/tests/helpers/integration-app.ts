import "reflect-metadata";
import cookie from "@fastify/cookie";
import { Test } from "@nestjs/testing";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { AppModule } from "../../src/app.module.js";
import { ApiExceptionFilter } from "../../src/common/errors/api-exception.filter.js";
import { runMigrations } from "../../src/bin/migrate.js";
import { configureCampaignCreateBodyLimit } from "../../src/modules/campaigns/campaign-create-body.js";
import { configureFileUploadBodyParser } from "../../src/modules/files/file-upload-body.js";
import { configureCarrierWebhookBodyParser } from "../../src/modules/calls/inbound/carrier-webhook-body.js";
import { env } from "../../src/config/env.js";
import { StubCallTransportProvider } from "../../src/modules/calls/adapters/stub-call-transport-provider.js";
import { CALL_TRANSPORT_PROVIDER, type CallTransportProvider } from "../../src/modules/calls/call-transport-provider.js";
import { LiveKitWebCallTransportProvider } from "../../src/modules/runtime/livekit-web-call-transport.provider.js";
import { RuntimeProvisioningService } from "../../src/modules/runtime/runtime-provisioning.service.js";
import { eq, sql } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { users } from "../../src/common/db/schema.js";
import { EmailVerificationService } from "../../src/modules/auth/email-verification.service.js";
import { TransactionalEmailService } from "../../src/modules/email/transactional-email.service.js";

export async function recreateTestDatabase(): Promise<void> {
  const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL or DATABASE_URL is required");
  const sql = postgres(url, { max: 1, prepare: false });
  try {
    // One statement, one implicit transaction. As two round trips, a run killed between
    // them (Ctrl+C, a timeout, an agent teardown) left the database with no `public`
    // schema at all, and every later run then failed on DROP with "schema public does not
    // exist" -- a wedged fixture that reads like a product bug. IF EXISTS makes the reset
    // self-healing from that state; the transaction stops it being reachable again.
    await sql.unsafe("BEGIN; DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public; COMMIT;");
  } finally {
    await sql.end({ timeout: 2 });
  }
  await runMigrations(url);
}

/**
 * The Call transport every integration app starts from: the one `CallModule` builds, able to dial.
 *
 * No transport in this build can dial an outbound phone number, so admission refuses outbound phone Calls
 * (production readiness R4). The Call and Campaign suites test admission, dispatch and reconciliation
 * mechanics that do not depend on a dialer, so they run against the REAL transport -- dispatch, status and
 * cancel delegate unchanged -- declared able to dial, standing in for the outbound transport a later round
 * builds. A suite that tests the refusal overrides this token with a transport that cannot dial.
 */
function dialingTransport(runtime: RuntimeProvisioningService): CallTransportProvider {
  const real: CallTransportProvider = env().RUNTIME_REALTIME_PROVIDER === "livekit"
    ? new LiveKitWebCallTransportProvider(runtime)
    : new StubCallTransportProvider();
  return {
    // Deliberately not spread: the real transport now also names where a caller ID must come
    // from, and these suites stand in for a dialer that accepts any registered number. The
    // outbound suite builds the real dialing transport itself.
    capabilities: { idempotentDispatch: real.capabilities.idempotentDispatch, outboundPhone: "supported" },
    dispatch: (input) => real.dispatch(input),
    getStatus: (input) => real.getStatus(input),
    cancel: (input) => real.cancel(input),
  };
}

/**
 * Signup here produces an account whose address is already confirmed.
 *
 * Production readiness R3 slice 2 refuses every mutating request from an unverified account, and a fresh
 * signup is unverified by definition. Without this, ninety-six suites would be exercising the verification
 * gate instead of the behaviour they name -- assistants, Calls, Squads, Tools, campaigns and the rest.
 *
 * It confirms the address the way a customer's click does: through the real service, in the same transaction
 * as the signup. The rule itself stays ON for the whole application, and is proven where it belongs -- the
 * gate's own decision-table unit spec, and the verification suite, which opts out with
 * `verifyNewAccounts: false` and drives real links end to end.
 */
class ConfirmedOnSignupVerificationService extends EmailVerificationService {
  constructor(private readonly connection: Database, emails: TransactionalEmailService) {
    super(connection, emails);
  }

  override async issue(
    input: Parameters<EmailVerificationService["issue"]>[0],
    tx?: Parameters<EmailVerificationService["issue"]>[1],
  ): Promise<ReturnType<EmailVerificationService["issue"]> extends Promise<infer R> ? R : never> {
    const issued = await super.issue(input, tx);
    await (tx ?? this.connection.db).update(users)
      .set({ emailVerifiedAt: sql`clock_timestamp()` })
      .where(eq(users.id, input.userId));
    return issued;
  }
}

export type IntegrationAppOptions = {
  /** Default true. Set false to test the verification gate itself against genuinely unverified accounts. */
  verifyNewAccounts?: boolean;
};

async function buildIntegrationApp(
  overrides: Array<{ token: unknown; value: unknown }>,
  options: IntegrationAppOptions = {},
): Promise<NestFastifyApplication> {
  let builder = Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(CALL_TRANSPORT_PROVIDER)
    .useFactory({ factory: dialingTransport, inject: [RuntimeProvisioningService] });
  if (options.verifyNewAccounts !== false) {
    builder = builder.overrideProvider(EmailVerificationService).useFactory({
      factory: (connection: Database, emails: TransactionalEmailService) =>
        new ConfirmedOnSignupVerificationService(connection, emails),
      inject: [Database, TransactionalEmailService],
    });
  }
  // Applied after the default, so a suite's own transport replaces it: overrides are keyed by token.
  for (const override of overrides) {
    builder = builder.overrideProvider(override.token as never).useValue(override.value);
  }
  const moduleRef = await builder.compile();
  const adapter = new FastifyAdapter({ logger: false, bodyLimit: 1024 * 1024 });
  const app = moduleRef.createNestApplication<NestFastifyApplication>(adapter, { logger: false });
  // Registered exactly as production does, from the same helper: an upload limit that
  // differed between the tests and the server would make the tests prove nothing.
  configureFileUploadBodyParser(app.getHttpAdapter().getInstance() as never);
  configureCarrierWebhookBodyParser(app);
  configureCampaignCreateBodyLimit(app.getHttpAdapter().getInstance() as never);
  await app.register(cookie as any);
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}

export async function createIntegrationApp(options: IntegrationAppOptions = {}): Promise<NestFastifyApplication> {
  return buildIntegrationApp([], options);
}

export function sessionCookie(setCookie: string | string[] | undefined): string {
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  if (!raw) throw new Error("Response did not set a session cookie");
  return raw.split(";", 1)[0]!;
}

/**
 * An integration app with specific providers replaced.
 *
 * Built for the Campaign worker, whose pre-dial step makes a blocking HTTPS request to a
 * customer's server. That destination cannot be faked with a local server, because the SSRF
 * guard correctly refuses localhost -- so proving "eligible false skips the contact" needs the
 * CLIENT swapped, not the network.
 *
 * Everything else is wired exactly as `createIntegrationApp` wires it, from the same AppModule
 * and the same body parser and exception filter, so a test that overrides one seam is still
 * exercising the real application around it.
 */
export async function createIntegrationAppWith(
  overrides: Array<{ token: unknown; value: unknown }>,
  options: IntegrationAppOptions = {},
): Promise<NestFastifyApplication> {
  return buildIntegrationApp(overrides, options);
}
