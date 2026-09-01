import { z } from "zod";
import { parseKeyring } from "../common/crypto/encryption-keyring.js";

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4100),
  HOST: z.string().default("0.0.0.0"),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1).default("redis://localhost:6379"),
  DASHBOARD_ORIGIN: z.string().url(),
  DASHBOARD_GATEWAY_SHARED_SECRET: z.string().default(""),
  EDGE_RATE_LIMIT_MAX: z.coerce.number().int().min(10).max(100_000).default(300),
  AUTH_SIGNUP_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(10_000).default(10),
  SESSION_COOKIE_NAME: z.string().min(1).default("__Host-acalys_session"),
  SESSION_TTL_SECONDS: z.coerce.number().int().min(300).max(60 * 60 * 24 * 365).default(60 * 60 * 24 * 30),
  SESSION_IDLE_TTL_SECONDS: z.coerce.number().int().min(300).max(60 * 60 * 24 * 90).default(60 * 60 * 24 * 7),
  SESSION_TOUCH_INTERVAL_SECONDS: z.coerce.number().int().min(30).max(60 * 60).default(300),
  SESSION_MAX_ACTIVE_PER_USER: z.coerce.number().int().min(1).max(100).default(20),
  SESSION_REAPER_INTERVAL_SECONDS: z.coerce.number().int().min(30).max(86_400).default(300),
  SESSION_REVOKED_RETENTION_DAYS: z.coerce.number().int().min(7).max(3650).default(90),
  AUTH_LOGIN_FAILURE_LIMIT: z.coerce.number().int().min(5).max(1000).default(20),
  AUTH_LOGIN_FAILURE_WINDOW_SECONDS: z.coerce.number().int().min(60).max(86_400).default(600),
  AUTH_LOGIN_THROTTLE_KEY_SECRET: z.string().default(""),
  CREDENTIAL_MASTER_KEY_BASE64: z.string().min(1),
  /**
   * Additional decryption keys as `version:base64key` pairs, comma separated.
   *
   * Empty for a deployment that has never rotated: the master key above is version 1, which is
   * what every existing row already records.
   */
  CREDENTIAL_KEYRING: z.string().default(""),
  /**
   * Which version CREDENTIAL_MASTER_KEY_BASE64 holds. 1 unless a rotation has completed and the
   * old key has been retired, at which point the new material moves into that variable under
   * its own version and the old one stops existing.
   */
  CREDENTIAL_MASTER_KEY_VERSION: z.coerce.number().int().min(1).max(99_999).default(1),
  /** Which version new ciphertext is written under. Must be present in the keyring. */
  CREDENTIAL_ACTIVE_KEY_VERSION: z.coerce.number().int().min(1).max(99_999).default(1),
  DISPATCH_ORCHESTRATOR_ENABLED: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  DISPATCH_ORCHESTRATOR_POLL_INTERVAL_MS: z.coerce.number().int().min(100).max(60_000).default(2_000),
  DISPATCH_ORCHESTRATOR_MAX_CLAIMS_PER_TICK: z.coerce.number().int().min(1).max(200).default(10),
  DISPATCH_ORCHESTRATOR_MAX_LOCAL_IN_FLIGHT: z.coerce.number().int().min(1).max(10_000).default(200),
  DISPATCH_ORCHESTRATOR_MAX_CONCURRENT_PER_TICK: z.coerce.number().int().min(1).max(500).default(20),
  DISPATCH_ORCHESTRATOR_CLAIM_LEASE_MS: z.coerce.number().int().min(1_000).max(300_000).default(30_000),
  DISPATCH_ORCHESTRATOR_HEARTBEAT_EXTENSION_MS: z.coerce.number().int().min(1_000).max(300_000).default(30_000),
  DISPATCH_ORCHESTRATOR_NOT_FOUND_THRESHOLD: z.coerce.number().int().min(1).max(100).default(3),
  DISPATCH_ORCHESTRATOR_MAX_UNCONFIRMED_DWELL_MS: z.coerce.number().int().min(1_000).max(86_400_000).default(300_000),
  RUNTIME_REALTIME_PROVIDER: z.enum(["disabled", "livekit"]).default("disabled"),
  LIVEKIT_URL: z.string().trim().default(""),
  LIVEKIT_API_KEY: z.string().default(""),
  LIVEKIT_API_SECRET: z.string().default(""),
  LIVEKIT_PARTICIPANT_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(900).default(300),
  LIVEKIT_ROOM_EMPTY_TIMEOUT_SECONDS: z.coerce.number().int().min(60).max(3_600).default(300),
  LIVEKIT_ROOM_DEPARTURE_TIMEOUT_SECONDS: z.coerce.number().int().min(0).max(600).default(60),
  LIVEKIT_REQUEST_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(30).default(10),
  RUNTIME_AGENT_NAME: z.string().trim().min(1).max(63).default("acalys-web-runtime"),
  RUNTIME_AGENT_DEPLOYMENT: z.string().trim().max(63).default(""),
  RUNTIME_EXECUTION_LEASE_SECONDS: z.coerce.number().int().min(15).max(300).default(45),
  RUNTIME_EXECUTION_HEARTBEAT_SECONDS: z.coerce.number().int().min(2).max(60).default(10),
  RUNTIME_PARTICIPANT_WAIT_SECONDS: z.coerce.number().int().min(15).max(900).default(120),
  RUNTIME_WORKER_START_TIMEOUT_SECONDS: z.coerce.number().int().min(15).max(900).default(60),
  /**
   * Deployment assertion, not an application shortcut. When true, the runtime worker's
   * network namespace MUST already route outbound Tool traffic through Acalys-owned fixed
   * egress. Tool admission refuses static-egress configurations while this is false.
   */
  RUNTIME_STATIC_EGRESS_AVAILABLE: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  DEEPGRAM_API_KEY: z.string().default(""),
  OPENAI_API_KEY: z.string().default(""),
  ACALYS_MANAGED_VOICE_MODEL: z.string().trim().min(1).max(160).default("aura-2-orion-en"),
  OUTBOX_PUBLISHER_ENABLED: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(8).default(0),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
}).superRefine((value, ctx) => {
  if (value.SESSION_IDLE_TTL_SECONDS > value.SESSION_TTL_SECONDS) {
    ctx.addIssue({
      code: "custom",
      path: ["SESSION_IDLE_TTL_SECONDS"],
      message: "Session idle lifetime cannot exceed the absolute session lifetime.",
    });
  }
  if (value.SESSION_TOUCH_INTERVAL_SECONDS * 2 > value.SESSION_IDLE_TTL_SECONDS) {
    ctx.addIssue({
      code: "custom",
      path: ["SESSION_TOUCH_INTERVAL_SECONDS"],
      message: "Session touch interval must be at most half of the idle lifetime.",
    });
  }
  if (value.RUNTIME_REALTIME_PROVIDER === "livekit") {
    let parsedUrl: URL | undefined;
    try {
      parsedUrl = new URL(value.LIVEKIT_URL);
    } catch {
      ctx.addIssue({ code: "custom", path: ["LIVEKIT_URL"], message: "LIVEKIT_URL must be an absolute LiveKit WebSocket URL." });
    }
    if (parsedUrl && (
      !["wss:", "ws:"].includes(parsedUrl.protocol)
      || parsedUrl.username !== ""
      || parsedUrl.password !== ""
      || parsedUrl.search !== ""
      || parsedUrl.hash !== ""
    )) {
      ctx.addIssue({ code: "custom", path: ["LIVEKIT_URL"], message: "LIVEKIT_URL must use ws/wss without credentials, query parameters, or a fragment." });
    }
    if (value.NODE_ENV === "production" && parsedUrl?.protocol !== "wss:") {
      ctx.addIssue({ code: "custom", path: ["LIVEKIT_URL"], message: "Production LiveKit transport must use wss." });
    }
    if (value.LIVEKIT_API_KEY.length < 3 || value.LIVEKIT_API_KEY.length > 256) {
      ctx.addIssue({ code: "custom", path: ["LIVEKIT_API_KEY"], message: "LIVEKIT_API_KEY must be 3-256 characters when LiveKit is enabled." });
    }
    if (value.LIVEKIT_API_SECRET.length < 16 || value.LIVEKIT_API_SECRET.length > 512) {
      ctx.addIssue({ code: "custom", path: ["LIVEKIT_API_SECRET"], message: "LIVEKIT_API_SECRET must be 16-512 characters when LiveKit is enabled." });
    }
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/.test(value.RUNTIME_AGENT_NAME)) {
      ctx.addIssue({ code: "custom", path: ["RUNTIME_AGENT_NAME"], message: "RUNTIME_AGENT_NAME must be a safe 1-63 character dispatch name." });
    }
    if (value.RUNTIME_AGENT_DEPLOYMENT && !/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/.test(value.RUNTIME_AGENT_DEPLOYMENT)) {
      ctx.addIssue({ code: "custom", path: ["RUNTIME_AGENT_DEPLOYMENT"], message: "RUNTIME_AGENT_DEPLOYMENT must be empty or a safe 1-63 character deployment name." });
    }
    if (value.RUNTIME_EXECUTION_HEARTBEAT_SECONDS * 2 >= value.RUNTIME_EXECUTION_LEASE_SECONDS) {
      ctx.addIssue({
        code: "custom",
        path: ["RUNTIME_EXECUTION_HEARTBEAT_SECONDS"],
        message: "Runtime execution heartbeat must be less than half of the execution lease.",
      });
    }
  }
  if (value.NODE_ENV !== "production") return;
  if (!value.SESSION_COOKIE_NAME.startsWith("__Host-")) {
    ctx.addIssue({
      code: "custom",
      path: ["SESSION_COOKIE_NAME"],
      message: "Production session cookies must use the __Host- prefix.",
    });
  }
  if (value.DASHBOARD_GATEWAY_SHARED_SECRET.length < 32) {
    ctx.addIssue({
      code: "custom",
      path: ["DASHBOARD_GATEWAY_SHARED_SECRET"],
      message: "Production dashboard gateway shared secret must be at least 32 characters.",
    });
  }
  if (value.AUTH_LOGIN_THROTTLE_KEY_SECRET.length < 32) {
    ctx.addIssue({
      code: "custom",
      path: ["AUTH_LOGIN_THROTTLE_KEY_SECRET"],
      message: "Production login-throttle key secret must be at least 32 characters.",
    });
  }
  if (!value.DASHBOARD_ORIGIN.startsWith("https://")) {
    ctx.addIssue({
      code: "custom",
      path: ["DASHBOARD_ORIGIN"],
      message: "Production dashboard origin must use HTTPS.",
    });
  }
});

export type AppEnv = z.infer<typeof EnvSchema>;

export type RuntimeWorkerEnv = AppEnv & {
  RUNTIME_REALTIME_PROVIDER: "livekit";
  DEEPGRAM_API_KEY: string;
  OPENAI_API_KEY: string;
};

let cached: AppEnv | undefined;

export function env(): AppEnv {
  if (cached) return cached;
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const message = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "environment"}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid environment configuration:\n${message}`);
  }

  // Built at boot so a keyring that is missing its active key, holds a duplicate version or
  // carries unusable material fails before traffic arrives -- not later, on one row, under load.
  parseKeyring({
    masterKeyBase64: parsed.data.CREDENTIAL_MASTER_KEY_BASE64,
    masterKeyVersion: parsed.data.CREDENTIAL_MASTER_KEY_VERSION,
    additional: parsed.data.CREDENTIAL_KEYRING,
    activeVersion: parsed.data.CREDENTIAL_ACTIVE_KEY_VERSION,
  });

  cached = parsed.data;
  return cached;
}

/**
 * Validate deployment-only runtime secrets when the media worker starts, not when a
 * control-plane-only API process boots. This keeps the two deployables independent while the
 * worker still fails closed before accepting a single LiveKit job.
 */
export function runtimeWorkerEnv(): RuntimeWorkerEnv {
  const config = env();
  const issues: string[] = [];
  if (config.RUNTIME_REALTIME_PROVIDER !== "livekit") issues.push("RUNTIME_REALTIME_PROVIDER must be livekit");
  if (config.DEEPGRAM_API_KEY.trim().length < 16) issues.push("DEEPGRAM_API_KEY must be configured");
  if (config.OPENAI_API_KEY.trim().length < 16) issues.push("OPENAI_API_KEY must be configured");
  if (issues.length) throw new Error(`Invalid runtime worker configuration:\n${issues.join("\n")}`);
  return config as RuntimeWorkerEnv;
}
