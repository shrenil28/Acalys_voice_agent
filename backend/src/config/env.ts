import { z } from "zod";
import { parseKeyring } from "../common/crypto/encryption-keyring.js";
import { parseStaticEgressConfiguration } from "../common/security/static-egress.js";
import { parseTrustedProxies } from "../common/security/trusted-proxies.js";

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4100),
  HOST: z.string().default("0.0.0.0"),
  /**
   * Swagger UI (`/docs`) and the OpenAPI document (`/openapi.json`). Unset means on in development and test,
   * and off in production; an explicit value wins in any environment (production readiness R13).
   */
  API_DOCS_ENABLED: z.enum(["true", "false"]).optional().transform((v) => (v === undefined ? undefined : v === "true")),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1).default("redis://localhost:6379"),
  DASHBOARD_ORIGIN: z.string().url(),
  DASHBOARD_GATEWAY_SHARED_SECRET: z.string().default(""),
  EDGE_RATE_LIMIT_MAX: z.coerce.number().int().min(10).max(100_000).default(300),
  CARRIER_WEBHOOK_RATE_LIMIT_MAX: z.coerce.number().int().min(300).max(1_000_000).default(6_000),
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
  /**
   * Transactional email (production readiness R3). `log` reaches nobody and is refused in production; `smtp`
   * is the generic transport the owner chose. The publisher is off by default, so a process only sends mail
   * when a deployment says it is the one that should.
   */
  EMAIL_TRANSPORT: z.enum(["log", "smtp"]).default("log"),
  EMAIL_OUTBOX_PUBLISHER_ENABLED: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  EMAIL_FROM_ADDRESS: z.string().default(""),
  EMAIL_FROM_NAME: z.string().max(200).default("Acalys"),
  EMAIL_SEND_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(15_000),
  SMTP_HOST: z.string().default(""),
  SMTP_PORT: z.coerce.number().int().min(1).max(65_535).default(587),
  /** True for implicit TLS (port 465). False still requires STARTTLS on a non-local server. */
  SMTP_SECURE: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  SMTP_USERNAME: z.string().default(""),
  SMTP_PASSWORD: z.string().default(""),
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
  /**
   * Whether this process decides trunk-first SIP arrivals (Exotel, later a customer's PBX). One
   * or more API processes run it; claims are `SKIP LOCKED`, so several never decide one caller.
   */
  TRUNK_FIRST_ADMISSION_ENABLED: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  /** A caller rings while this waits, so it is short. */
  TRUNK_FIRST_ADMISSION_POLL_INTERVAL_MS: z.coerce.number().int().min(50).max(5_000).default(200),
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
  /**
   * Where the platform LiveKit project's media servers are (`in`, `us`, `eu`, `ap`, `other`), or
   * empty when nobody has said. Indian PSTN numbers are carried only by a project in `in`.
   */
  LIVEKIT_MEDIA_REGION: z.enum(["", "in", "us", "eu", "ap", "other"]).default(""),
  LIVEKIT_REQUEST_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(30).default(10),
  /**
   * Additional LiveKit projects this deployment runs a media worker for, comma-separated.
   *
   * An organization may bring its own LiveKit project, but a room in that project is only
   * answerable if an Acalys worker is REGISTERED with it -- the worker connects outward to one
   * server at startup (`ServerOptions.wsURL`), so it cannot join a project it was not started
   * against. Routing a Call to an unserved project would produce a room nothing ever joins:
   * a call that rings forever rather than failing.
   *
   * This list is therefore the deployment's honest answer to "whose projects can I serve".
   * `LIVEKIT_URL` is always served and does not need listing.
   */
  LIVEKIT_ADDITIONAL_SERVED_PROJECT_URLS: z.string().trim().default(""),
  /**
   * The PUBLIC base URL a carrier reaches this deployment on, e.g. `https://api.acalys.com`.
   *
   * Carrier signatures cover the URL that was requested, so verification needs to know it --
   * and it may NOT be reconstructed from `Host`, `X-Forwarded-Host` or `X-Forwarded-Proto`.
   * Those are attacker-controlled on any deployment that does not strip them, and letting a
   * request choose the message we verify hands an attacker the ability to forge one. Behind a
   * reverse proxy the request also arrives as `http://backend:4100/...` while the carrier
   * signed `https://api.acalys.com/...`, so trusting the request would break every valid call.
   *
   * This is the same value written into the carrier's webhook configuration, which is why it
   * is deployment configuration rather than anything derived per request.
   */
  TELEPHONY_PUBLIC_BASE_URL: z.string().trim().default(""),
  /**
   * How long an authenticated carrier webhook stays in the event ledger, in days.
   *
   * The ledger is forensic evidence (which event arrived, how often, what Acalys did with it),
   * redacted by construction, so it follows the log retention class: 30 days by default.
   */
  CARRIER_EVENT_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
  /**
   * Whether this deployment can carry an inbound call's media.
   *
   * `disabled` by DEFAULT, and that default is the safety property. Until a SIP bridge exists
   * there is no media path, and a deployment that answered anyway would connect a caller to
   * silence and bill them for it. Enabling this is a deliberate act by an operator who has one.
   */
  INBOUND_TELEPHONY_TRANSPORT: z.enum(["disabled", "livekit-sip"]).default("disabled"),
  /**
   * Where a carrier sends the SIP INVITE for a LiveKit project, when it cannot be derived.
   *
   * A comma-separated list of `<project ws url>=<sip host>` pairs. LiveKit Cloud publishes a
   * SIP host derived from the project host, and that derivation is applied automatically; a
   * self-hosted project has no such rule, so its host must be stated. A project with neither
   * a mapping nor a derivable host cannot be provisioned, and its binding says so rather than
   * guessing a hostname and handing it to a carrier.
   */
  LIVEKIT_SIP_ENDPOINT_HOSTS: z.string().trim().default(""),
  /**
   * The source addresses an inbound SIP trunk accepts, as CIDR masks or hostnames.
   *
   * The second factor on a shared trunk. Trunk selection ignores credentials entirely -- it
   * matches on called number, calling number and SOURCE ADDRESS -- so pinning this to the
   * carrier's published egress ranges means a stolen SIP password is not on its own enough to
   * reach the trunk. Empty means no address restriction, which is why a deployment that shares
   * one project across tenants should set it.
   */
  LIVEKIT_SIP_ALLOWED_ADDRESSES: z.string().trim().default(""),
  /** How often the telephony worker takes a tick. */
  TELEPHONY_WORKER_POLL_INTERVAL_MS: z.coerce.number().int().min(250).max(60_000).default(2_000),

  /**
   * How often the Campaign worker ticks.
   *
   * Two seconds rather than something tighter because every tick is bounded work over indexed,
   * partial-index-backed queries: campaigns with slots free, contacts still pending. Polling
   * faster would not dial sooner -- the limit is campaign and organization concurrency, not
   * how often we look.
   */
  CAMPAIGN_WORKER_POLL_INTERVAL_MS: z.coerce.number().int().min(250).max(60_000).default(2_000),
  /** Campaigns one tick will dispatch for, so a hundred live campaigns cannot starve the tail. */
  CAMPAIGN_WORKER_MAX_CAMPAIGNS_PER_TICK: z.coerce.number().int().min(1).max(500).default(25),
  CAMPAIGN_WORKER_MAX_MESSAGES_PER_TICK: z.coerce.number().int().min(1).max(500).default(50),
  /**
   * How long a stopping worker waits for its tick in progress before exiting anyway.
   *
   * 25 seconds sits inside the common 30-second orchestrator termination grace, so the drain
   * finishes before a SIGKILL would. Correctness never depends on it: an unfinished claim is a
   * lease another worker recovers.
   */
  CAMPAIGN_WORKER_SHUTDOWN_GRACE_MS: z.coerce.number().int().min(0).max(120_000).default(25_000),
  /**
   * The Campaign worker's probe port: `/livez` and `/readyz`. 0, the default, serves nothing --
   * a worker takes no traffic, so it opens no socket unless an operator asks for probes.
   */
  CAMPAIGN_WORKER_HEALTH_PORT: z.coerce.number().int().min(0).max(65_535).default(0),
  /** Where the probe port binds. An orchestrator probes the pod address, not loopback. */
  CAMPAIGN_WORKER_HEALTH_HOST: z.string().min(1).default("0.0.0.0"),
  /**
   * The request body ceiling for Campaign create, which is the only route allowed past the
   * global 1 MiB limit.
   *
   * 16 MiB by default: enough for the contracted 10,000 contacts each carrying a name and a
   * realistic set of dynamic variables, and far below the File upload ceiling. See
   * `campaign-create-body.ts` for why the global limit is not raised instead.
   */
  CAMPAIGN_MAX_CREATE_BODY_BYTES: z.coerce.number().int().min(1_048_576).max(67_108_864).default(16_777_216),
  /**
   * Deployment switch for outbound PSTN calling (T3). Off by default: with it off, outbound phone
   * Calls are refused at admission exactly as before. Each organization must also be enabled.
   */
  TELEPHONY_OUTBOUND_ENABLED: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  /** How long an outbound dial may ring before it is settled as not answered. */
  TELEPHONY_OUTBOUND_RINGING_TIMEOUT_SECONDS: z.coerce.number().int().min(5).max(120).default(30),
  /** How stale a SIP binding's last observation may get before it is checked again. */
  TELEPHONY_SIP_RECONCILE_INTERVAL_MS: z.coerce.number().int().min(30_000).max(3_600_000).default(300_000),
  /**
   * How long an admission may sit in `answer_requested` before it is settled as NOT answered.
   *
   * A crash between committing `answer_requested` and the response leaving means the carrier
   * may never have been asked, so no callback is coming and the row would sit forever --
   * indistinguishable from a call still connecting. Longer than any carrier's own callback
   * latency, so a slow callback settles the row honestly rather than racing this sweep.
   */
  TELEPHONY_ANSWER_SETTLE_TIMEOUT_SECONDS: z.coerce.number().int().min(60).max(3_600).default(600),
  /**
   * The longest a fallback-forwarded inbound call may last (T7 slice 2a). Sent to the carrier as
   * the forward's time limit and reserved against the organization's daily outbound minutes until
   * the carrier reports the real duration. Bounded by Vonage's own 7200-second connect limit.
   */
  TELEPHONY_FALLBACK_MAX_SECONDS: z.coerce.number().int().min(60).max(7_200).default(1_800),
  /**
   * How long a call may sit answered-but-not-bridged before it is settled as a failure.
   *
   * Must exceed a healthy bridge: a SIP INVITE, LiveKit creating the room, the dispatch rule
   * bringing in the worker, and the worker claiming and joining. Shorter than that and a slow
   * call is failed while it is succeeding; much longer and a dead one stays indistinguishable
   * from a live one for as long as the deadline lasts.
   */
  TELEPHONY_BRIDGE_SETTLE_TIMEOUT_SECONDS: z.coerce.number().int().min(30).max(1_800).default(120),
  /**
   * How long an answered caller may wait with no runtime worker in the room before the number's
   * fallback takes them (T7 slice 2b, owner decision: 15 s). A healthy bridge takes a few seconds.
   * Numbers without a fallback still wait for the bridge settle timeout above.
   */
  TELEPHONY_FALLBACK_NO_WORKER_SECONDS: z.coerce.number().int().min(5).max(60).default(15),
  /**
   * Days an SMS body is kept before the telephony worker clears it (T7 4a). Transcript-class
   * content, so the transcript retention decision (production readiness R9: 90 days).
   */
  SMS_BODY_RETENTION_DAYS: z.coerce.number().int().min(1).max(3_650).default(90),
  /**
   * US SMS registration (phase 3A): until when senders that existed before enforcement (migration
   * 0148) may keep sending without a usable registration, every decision recording what they lack.
   * Unset: until an operator sets a date. An ISO date-time; senders created since are always enforced.
   */
  SMS_US_REGISTRATION_GRACE_UNTIL: z.string().trim().optional()
    .refine((value) => value === undefined || value === "" || Number.isFinite(Date.parse(value)), "must be an ISO date-time")
    .transform((value) => (value ? new Date(value) : null)),
  RUNTIME_AGENT_NAME: z.string().trim().min(1).max(63).default("acalys-web-runtime"),
  RUNTIME_AGENT_DEPLOYMENT: z.string().trim().max(63).default(""),
  RUNTIME_EXECUTION_LEASE_SECONDS: z.coerce.number().int().min(15).max(300).default(45),
  RUNTIME_EXECUTION_HEARTBEAT_SECONDS: z.coerce.number().int().min(2).max(60).default(10),
  RUNTIME_PARTICIPANT_WAIT_SECONDS: z.coerce.number().int().min(15).max(900).default(120),
  RUNTIME_WORKER_START_TIMEOUT_SECONDS: z.coerce.number().int().min(15).max(900).default(60),
  /** @deprecated Kept only to reject assertion-only deployments during migration. */
  RUNTIME_STATIC_EGRESS_AVAILABLE: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  /** CONNECT proxy whose infrastructure route owns the advertised fixed public addresses. */
  OUTBOUND_STATIC_EGRESS_PROXY_URL: z.string().trim().default(""),
  /** Comma-separated public IP literals/CIDRs customers may allowlist. */
  OUTBOUND_STATIC_EGRESS_PUBLIC_ADDRESSES: z.string().trim().default(""),
  DEEPGRAM_API_KEY: z.string().default(""),
  OPENAI_API_KEY: z.string().default(""),
  /**
   * The OpenAI-COMPATIBLE endpoint extraction talks to.
   *
   * Defaults to OpenAI itself. An operator may point it at Azure OpenAI or another
   * OpenAI-compatible gateway, which is also how a deployment without a direct OpenAI account
   * runs real extractions.
   *
   * Validated as an https URL and nothing more. This is deliberately NOT held to the
   * private-address rules that govern customer-supplied URLs: this value comes from the same
   * operator who supplies DATABASE_URL, so it is already inside the trust boundary, and a
   * self-hosted gateway on a private network is a legitimate deployment. No customer-supplied
   * input reaches it -- if that ever changes, it needs an egress guard first.
   */
  OPENAI_BASE_URL: z.string().trim().default("https://api.openai.com/v1"),
  ACALYS_MANAGED_VOICE_MODEL: z.string().trim().min(1).max(160).default("aura-2-orion-en"),
  /* --- TTS cache (runtime worker) ---------------------------------------------------- */
  /**
   * Whether the worker may serve synthesized chunks from Redis. On by default, as Vapi's
   * `cachingEnabled` is; the session still refuses it per voice, under HIPAA, for a privacy-mode
   * member and for voicemail. Entries are org-scoped, HMAC-keyed and AES-256-GCM encrypted.
   */
  TTS_CACHE_ENABLED: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
  /** How long an entry lives. Bounded: 60 seconds to 30 days; default 7 days. */
  TTS_CACHE_TTL_SECONDS: z.coerce.number().int().min(60).max(60 * 60 * 24 * 30).default(60 * 60 * 24 * 7),
  /** A chunk whose audio is larger than this is never stored. Default 1 MiB. */
  TTS_CACHE_MAX_ENTRY_BYTES: z.coerce.number().int().min(1_024).max(8 * 1_048_576).default(1_048_576),
  /** A cache read slower than this is a miss, so the cache can never be slower than synthesis. */
  TTS_CACHE_READ_BUDGET_MS: z.coerce.number().int().min(5).max(1_000).default(50),
  /* --- Files + Knowledge Bases ---------------------------------------------------- */
  /**
   * Where uploaded File content lives. "filesystem" is a real, supported deployment for a
   * single node with durable storage; "s3" covers AWS S3, R2, MinIO and other compatible
   * gateways. The Files domain never learns which one it got.
   */
  FILE_STORAGE_PROVIDER: z.enum(["filesystem", "s3"]).default("filesystem"),
  FILE_STORAGE_FILESYSTEM_ROOT: z.string().trim().default(".acalys-object-store"),
  FILE_STORAGE_S3_ENDPOINT: z.string().trim().default(""),
  FILE_STORAGE_S3_REGION: z.string().trim().default("us-east-1"),
  FILE_STORAGE_S3_BUCKET: z.string().trim().default(""),
  FILE_STORAGE_S3_ACCESS_KEY_ID: z.string().default(""),
  FILE_STORAGE_S3_SECRET_ACCESS_KEY: z.string().default(""),
  FILE_STORAGE_S3_FORCE_PATH_STYLE: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
  FILE_STORAGE_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(20_000),
  /**
   * Upload ceiling. Cannot exceed the 100 MiB `files_size_chk` database constraint, which
   * is the real backstop -- this is the policy limit the API enforces before reading a body.
   */
  FILE_MAX_UPLOAD_BYTES: z.coerce.number().int().min(1_024).max(104_857_600).default(26_214_400),
  /** How long an initiated upload may stay unfinalized before the reaper reclaims it. */
  FILE_UPLOAD_WINDOW_SECONDS: z.coerce.number().int().min(60).max(86_400).default(3_600),
  FILE_INGESTION_ENABLED: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  FILE_INGESTION_POLL_INTERVAL_MS: z.coerce.number().int().min(100).max(60_000).default(2_000),
  FILE_INGESTION_LEASE_MS: z.coerce.number().int().min(5_000).max(300_000).default(60_000),
  FILE_INGESTION_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
  /** Parser output ceiling. Bounds memory and stops a decompression bomb becoming chunks. */
  FILE_MAX_EXTRACTED_CHARACTERS: z.coerce.number().int().min(1_000).max(20_000_000).default(4_000_000),
  FILE_MAX_PDF_PAGES: z.coerce.number().int().min(1).max(10_000).default(2_000),
  FILE_MAX_CHUNKS_PER_FILE: z.coerce.number().int().min(1).max(100_000).default(20_000),
  /**
   * Website crawling limits.
   *
   * Bounded because the destination is chosen by an untrusted party: without a byte ceiling a
   * single page could exhaust the worker's memory, and without a wall-clock deadline a server
   * that dribbles bytes could hold an ingestion attempt open indefinitely.
   */
  WEBSITE_MAX_PAGE_BYTES: z.coerce.number().int().min(1_024).max(52_428_800).default(5_242_880),
  WEBSITE_FETCH_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(20_000),
  WEBSITE_MAX_REDIRECTS: z.coerce.number().int().min(0).max(10).default(5),
  /**
   * Embedding provider. "deterministic" is a real, self-contained hashing embedder used by
   * development and the test suite; it is NOT a stub -- retrieval genuinely works against
   * it -- but it has no semantic understanding, so production uses a model provider.
   */
  EMBEDDING_PROVIDER: z.enum(["deterministic", "openai"]).default("deterministic"),
  EMBEDDING_MODEL: z.string().trim().min(1).max(96).default("acalys-hash-v1"),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().min(8).max(8_192).default(256),
  EMBEDDING_API_BASE_URL: z.string().trim().default("https://api.openai.com/v1"),
  EMBEDDING_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
  EMBEDDING_MAX_BATCH: z.coerce.number().int().min(1).max(512).default(64),
  EMBEDDING_MAX_RESPONSE_BYTES: z.coerce.number().int().min(65_536).max(134_217_728).default(33_554_432),
  /**
   * Which vector-search backend to use. "auto" asks the database whether `pgvector` is
   * available and takes it if so -- the correct default, because the answer is a property
   * of the deployment rather than a preference. "pgvector" makes it mandatory and fails
   * boot if absent; "exact" forces the bounded scan.
   */
  VECTOR_INDEX: z.enum(["auto", "pgvector", "exact"]).default("auto"),
  /**
   * Malware scanning for uploaded content. "disabled" is a deliberate, visible choice --
   * production refuses to boot with it unless FILE_MALWARE_SCAN_ACKNOWLEDGE_DISABLED is
   * also set, so an unscanned deployment is never an accident.
   */
  FILE_MALWARE_SCAN_PROVIDER: z.enum(["disabled", "clamav"]).default("disabled"),
  FILE_MALWARE_SCAN_ACKNOWLEDGE_DISABLED: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  FILE_MALWARE_SCAN_HOST: z.string().trim().default("127.0.0.1"),
  FILE_MALWARE_SCAN_PORT: z.coerce.number().int().min(1).max(65535).default(3310),
  FILE_MALWARE_SCAN_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(300_000).default(30_000),
  /** Must not exceed clamd's own StreamMaxLength, or it abandons the stream mid-scan. */
  FILE_MALWARE_SCAN_MAX_BYTES: z.coerce.number().int().min(1_024).max(104_857_600).default(26_214_400),
  /** Direct-to-storage uploads, where the backend can express a signed URL. */
  FILE_PRESIGNED_UPLOAD_ENABLED: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  FILE_PRESIGNED_UPLOAD_TTL_SECONDS: z.coerce.number().int().min(60).max(900).default(300),
  KNOWLEDGE_BASE_MAX_FILES: z.coerce.number().int().min(1).max(1_000).default(200),
  /* --- Structured Outputs: post-call analysis ------------------------------------- */
  /**
   * Whether this deployment runs post-call structured-output analysis.
   *
   * Off by default, like file ingestion: a deployment with no worker running must not
   * accumulate scheduled analyses that nothing will ever claim. Turning it on is an operator
   * act with a worker behind it.
   */
  STRUCTURED_OUTPUT_ANALYSIS_ENABLED: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  /**
   * Which model execution backs AI extraction.
   *
   * "deterministic" is a real, self-contained executor used by development and the test suite:
   * it answers from the schema so the whole pipeline -- conditions, prompts, parsing,
   * validation, persistence -- runs for real with only the network replaced. It is NOT a
   * model, and production refuses to boot with it (see the check below), so it can never
   * quietly become the thing that answers a customer's extraction.
   */
  STRUCTURED_OUTPUT_MODEL_EXECUTION: z.enum(["deterministic", "openai"]).default("deterministic"),
  STRUCTURED_OUTPUT_WORKER_POLL_INTERVAL_MS: z.coerce.number().int().min(250).max(60_000).default(2_000),
  /** Runs one tick may claim in total. Bounds concurrent provider requests per worker. */
  STRUCTURED_OUTPUT_WORKER_MAX_RUNS_PER_TICK: z.coerce.number().int().min(1).max(200).default(10),
  /**
   * Runs one tick may claim for ONE organization.
   *
   * The fairness ceiling. Without it, an organization that ends a thousand calls at once fills
   * every tick and every other organization's extractions wait behind it.
   */
  STRUCTURED_OUTPUT_WORKER_MAX_RUNS_PER_ORG_PER_TICK: z.coerce.number().int().min(1).max(100).default(3),
  STRUCTURED_OUTPUT_WORKER_MAX_ANALYSES_PER_TICK: z.coerce.number().int().min(1).max(200).default(20),
  STRUCTURED_OUTPUT_WORKER_LEASE_MS: z.coerce.number().int().min(5_000).max(600_000).default(120_000),
  STRUCTURED_OUTPUT_WORKER_SHUTDOWN_GRACE_MS: z.coerce.number().int().min(0).max(120_000).default(25_000),
  STRUCTURED_OUTPUT_WORKER_HEALTH_PORT: z.coerce.number().int().min(0).max(65_535).default(0),
  STRUCTURED_OUTPUT_WORKER_HEALTH_HOST: z.string().min(1).default("0.0.0.0"),
  /**
   * The tool-execution worker: carries out accepted async Function Tool executions, independently
   * of the Calls that accepted them. The lease only has to outlast claiming and marking the one
   * dispatch; once dispatch begins it is extended past the execution's own deadline.
   */
  TOOL_EXECUTION_WORKER_POLL_INTERVAL_MS: z.coerce.number().int().min(100).max(60_000).default(500),
  TOOL_EXECUTION_WORKER_MAX_PER_TICK: z.coerce.number().int().min(1).max(200).default(20),
  TOOL_EXECUTION_WORKER_LEASE_MS: z.coerce.number().int().min(5_000).max(600_000).default(60_000),
  TOOL_EXECUTION_WORKER_SHUTDOWN_GRACE_MS: z.coerce.number().int().min(0).max(330_000).default(25_000),
  TOOL_EXECUTION_WORKER_HEALTH_PORT: z.coerce.number().int().min(0).max(65_535).default(0),
  TOOL_EXECUTION_WORKER_HEALTH_HOST: z.string().min(1).default("0.0.0.0"),
  /** Probe port serving /livez and /readyz for the telephony worker; 0 opens no socket (production readiness R8). */
  TELEPHONY_WORKER_HEALTH_PORT: z.coerce.number().int().min(0).max(65_535).default(0),
  TELEPHONY_WORKER_HEALTH_HOST: z.string().min(1).default("0.0.0.0"),
  /** Probe port serving /livez and /readyz for the files worker; 0 opens no socket (production readiness R8). */
  FILES_WORKER_HEALTH_PORT: z.coerce.number().int().min(0).max(65_535).default(0),
  FILES_WORKER_HEALTH_HOST: z.string().min(1).default("0.0.0.0"),
  /** Wall-clock ceiling on one provider request, shorter than the run lease that covers it. */
  STRUCTURED_OUTPUT_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(300_000).default(60_000),
  /** Bounds what a provider can make this worker read into memory. */
  STRUCTURED_OUTPUT_MAX_RESPONSE_BYTES: z.coerce.number().int().min(1_024).max(16_777_216).default(1_048_576),
  OUTBOX_PUBLISHER_ENABLED: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  /**
   * Retired. Fastify 5.12.1 disabled the numeric trustProxy form because a hop count never checks the
   * connecting address (GHSA-3m5p-2c4r-xxw2). Still parsed so a deployment that sets it fails at boot
   * with a pointer to TRUST_PROXY_ADDRESSES, rather than silently trusting nothing.
   */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(8).default(0),
  /** Comma-separated IPs, CIDR ranges or loopback/linklocal/uniquelocal allowed to set X-Forwarded-*. */
  TRUST_PROXY_ADDRESSES: z.string().trim().default(""),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
}).superRefine((value, ctx) => {
  if (value.TRUST_PROXY_HOPS > 0) {
    ctx.addIssue({
      code: "custom",
      path: ["TRUST_PROXY_HOPS"],
      message: "TRUST_PROXY_HOPS is no longer supported: fastify ignores a numeric trustProxy because a hop count "
        + "cannot tell a real proxy from a client spoofing X-Forwarded-For. Set TRUST_PROXY_ADDRESSES to the "
        + "proxy IPs or CIDR ranges instead, and set TRUST_PROXY_HOPS=0.",
    });
  }
  try {
    parseTrustedProxies(value.TRUST_PROXY_ADDRESSES);
  } catch (error) {
    ctx.addIssue({ code: "custom", path: ["TRUST_PROXY_ADDRESSES"], message: (error as Error).message });
  }
  let staticEgressConfigured = false;
  try {
    staticEgressConfigured = parseStaticEgressConfiguration({
      proxyUrl: value.OUTBOUND_STATIC_EGRESS_PROXY_URL,
      advertisedPublicAddresses: value.OUTBOUND_STATIC_EGRESS_PUBLIC_ADDRESSES,
    }) !== null;
  } catch (error) {
    ctx.addIssue({
      code: "custom",
      path: ["OUTBOUND_STATIC_EGRESS_PROXY_URL"],
      message: (error as Error).message,
    });
  }
  if (value.RUNTIME_STATIC_EGRESS_AVAILABLE && !staticEgressConfigured) {
    ctx.addIssue({
      code: "custom",
      path: ["RUNTIME_STATIC_EGRESS_AVAILABLE"],
      message: "A boolean assertion cannot provide static egress. Configure the shared outbound proxy and advertised public addresses.",
    });
  }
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
  if (value.FILE_STORAGE_PROVIDER === "s3") {
    let endpoint: URL | undefined;
    try {
      endpoint = new URL(value.FILE_STORAGE_S3_ENDPOINT);
    } catch {
      ctx.addIssue({ code: "custom", path: ["FILE_STORAGE_S3_ENDPOINT"], message: "FILE_STORAGE_S3_ENDPOINT must be an absolute URL when the S3 storage provider is selected." });
    }
    if (endpoint && !["https:", "http:"].includes(endpoint.protocol)) {
      ctx.addIssue({ code: "custom", path: ["FILE_STORAGE_S3_ENDPOINT"], message: "FILE_STORAGE_S3_ENDPOINT must be an http(s) endpoint." });
    }
    if (endpoint && value.NODE_ENV === "production" && endpoint.protocol !== "https:") {
      ctx.addIssue({ code: "custom", path: ["FILE_STORAGE_S3_ENDPOINT"], message: "Production object storage must use HTTPS." });
    }
    if (!/^[a-z0-9][a-z0-9.-]{1,62}$/.test(value.FILE_STORAGE_S3_BUCKET)) {
      ctx.addIssue({ code: "custom", path: ["FILE_STORAGE_S3_BUCKET"], message: "FILE_STORAGE_S3_BUCKET must be a valid bucket name when the S3 storage provider is selected." });
    }
    if (value.FILE_STORAGE_S3_ACCESS_KEY_ID.length < 3 || value.FILE_STORAGE_S3_SECRET_ACCESS_KEY.length < 8) {
      ctx.addIssue({ code: "custom", path: ["FILE_STORAGE_S3_ACCESS_KEY_ID"], message: "S3 storage credentials are required when the S3 storage provider is selected." });
    }
  }
  if (value.EMBEDDING_PROVIDER === "openai") {
    if (!value.OPENAI_API_KEY) {
      ctx.addIssue({ code: "custom", path: ["OPENAI_API_KEY"], message: "OPENAI_API_KEY is required when the OpenAI embedding provider is selected." });
    }
    // Outbound embedding traffic follows the same public-HTTPS rule as every other Acalys
    // egress; an operator-supplied base URL is not an exemption from it.
    if (!/^https:\/\//.test(value.EMBEDDING_API_BASE_URL)) {
      ctx.addIssue({ code: "custom", path: ["EMBEDDING_API_BASE_URL"], message: "EMBEDDING_API_BASE_URL must be an https URL." });
    }
  }
  if (value.FILE_MALWARE_SCAN_PROVIDER === "disabled"
      && value.NODE_ENV === "production"
      && !value.FILE_MALWARE_SCAN_ACKNOWLEDGE_DISABLED) {
    ctx.addIssue({
      code: "custom",
      path: ["FILE_MALWARE_SCAN_PROVIDER"],
      message: "Production refuses to accept uploads without malware scanning. Configure a scanner, "
        + "or set FILE_MALWARE_SCAN_ACKNOWLEDGE_DISABLED=true to accept the risk explicitly.",
    });
  }
  /**
   * The deterministic executor is a test double. It must never answer a customer's extraction.
   *
   * Checked at boot rather than at execution: a deployment that discovered this on the first
   * real call would already have written a fabricated result to a Call artifact.
   */
  if (value.NODE_ENV === "production"
      && value.STRUCTURED_OUTPUT_ANALYSIS_ENABLED
      && value.STRUCTURED_OUTPUT_MODEL_EXECUTION === "deterministic") {
    ctx.addIssue({
      code: "custom",
      path: ["STRUCTURED_OUTPUT_MODEL_EXECUTION"],
      message: "The deterministic structured-output executor is a test double and cannot run in production. Configure a real model provider, or disable STRUCTURED_OUTPUT_ANALYSIS_ENABLED.",
    });
  }
  // Parsed rather than prefix-matched: "https://" passes a regex test while being an unusable
  // URL, and the failure would surface as a confusing fetch error at extraction time instead
  // of at boot.
  let openAiBaseUrl: URL | null = null;
  try {
    openAiBaseUrl = new URL(value.OPENAI_BASE_URL);
  } catch {
    openAiBaseUrl = null;
  }
  if (!openAiBaseUrl || openAiBaseUrl.protocol !== "https:" || !openAiBaseUrl.hostname) {
    ctx.addIssue({
      code: "custom",
      path: ["OPENAI_BASE_URL"],
      message: "OPENAI_BASE_URL must be an absolute https URL.",
    });
  }
  if (value.STRUCTURED_OUTPUT_ANALYSIS_ENABLED
      && value.STRUCTURED_OUTPUT_MODEL_EXECUTION === "openai"
      && !value.OPENAI_API_KEY) {
    ctx.addIssue({
      code: "custom",
      path: ["OPENAI_API_KEY"],
      message: "OPENAI_API_KEY is required when structured-output analysis executes against OpenAI. Organizations may still bring their own credential; this is the platform account behind those that do not.",
    });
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
  // Production readiness R3: the log transport reaches nobody, so the process that DELIVERS the queue must
  // have a real one. This is scoped to that process on purpose: workers and API replicas that only enqueue
  // (or never touch email at all) must still boot on a deployment that has not configured SMTP yet. Mail
  // then waits in the outbox, visible as pending rows, instead of every process refusing to start.
  if (value.EMAIL_OUTBOX_PUBLISHER_ENABLED) {
    if (value.EMAIL_TRANSPORT !== "smtp") {
      ctx.addIssue({
        code: "custom",
        path: ["EMAIL_TRANSPORT"],
        message: "A production process that publishes the email outbox must send over SMTP. The log transport delivers nothing.",
      });
    }
    if (!value.SMTP_HOST) {
      ctx.addIssue({ code: "custom", path: ["SMTP_HOST"], message: "SMTP_HOST is required where the email outbox is published." });
    }
    if (!value.EMAIL_FROM_ADDRESS) {
      ctx.addIssue({ code: "custom", path: ["EMAIL_FROM_ADDRESS"], message: "EMAIL_FROM_ADDRESS is required where the email outbox is published." });
    }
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
