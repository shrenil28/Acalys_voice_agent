import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { newId } from "../../src/common/security/ids.js";
import type { DispatcherHarness, DispatcherTenant } from "../helpers/dispatcher-phase1b21.js";
import {
  allocationUsage,
  assertNoPlaintextLeaseToken,
  closeDispatcherHarness,
  createDispatcherHarness,
  createScheduledCall,
  createTenant,
  createWebCall,
  currentFairnessTurn,
  dispatchJobIdFor,
  dispatcherState,
  setConcurrencyLimit,
} from "../helpers/dispatcher-phase1b21.js";

async function publishedAssistantVersion(harness: DispatcherHarness, assistantId: string) {
  const rows = await harness.sql<{ id: string; label: string }[]>`
    SELECT v.id, v.label
    FROM assistants a
    JOIN assistant_versions v ON v.id = a.published_version_id
    WHERE a.id = ${assistantId}
  `;
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

async function createInboundQueuedFixture(harness: DispatcherHarness, tenant: DispatcherTenant): Promise<string> {
  const callId = `call_phase1b21_inbound_${Date.now()}`;
  const transitionId = `calltr_phase1b21_inbound_${Date.now()}`;
  const runtimeId = `callrr_phase1b21_inbound_${Date.now()}`;
  const version = await publishedAssistantVersion(harness, tenant.assistantId);
  const now = new Date().toISOString();
  const sipBindingId = `lksip_phase1b21_inbound_${Date.now()}`;
  await harness.sql.begin(async (tx) => {
    // An inbound Call is admitted against a media binding and freezes its carrier snapshot
    // (0107), so the fixture carries a complete one rather than a shape the database refuses.
    await tx`
      INSERT INTO livekit_sip_bindings (
        id, org_id, project_source, project_credential_id, project_server_url,
        sip_endpoint_host, sip_username, sip_password_ciphertext, sip_password_iv,
        sip_password_tag, sip_password_key_version, desired_revision,
        remote_inbound_trunk_id, remote_dispatch_rule_id, observed_revision,
        secret_generation, remote_secret_generation, status
      ) VALUES (
        ${sipBindingId}, NULL, 'platform', NULL, ${`wss://${sipBindingId}.livekit.test`},
        'platform.sip.livekit.test', ${`acalys-inbound-${Date.now()}`}, 'c', 'i', 't', 1,
        'fixture-revision', 'ST_fixture', 'SDR_fixture', 'fixture-revision', 1, 1, 'ready'
      )
    `;
    await tx`
      INSERT INTO calls (
        id, org_id, created_by_actor_type, type, status, assistant_id,
        resolved_assistant_version_id, resolved_assistant_version_label,
        customer, assistant_overrides, phone_number_id,
        telephony_snapshot_version, telephony_provider, telephony_credential_source,
        caller_number, telephony_sip_binding_id, created_at, updated_at
      ) VALUES (
        ${callId}, ${tenant.orgId}, 'system', 'inboundPhoneCall', 'queued', ${tenant.assistantId},
        ${version.id}, ${version.label}, ${tx.json({ number: "+14155554000" })},
        '{}'::jsonb, ${tenant.phoneNumberId},
        1, 'twilio', 'legacy_phone_number', '+14155554000', ${sipBindingId}, ${now}, ${now}
      )
    `;
    await tx`
      INSERT INTO call_runtime_resolutions (
        id, org_id, call_id, assistant_id, assistant_version_id, assistant_version_label,
        selected_by, tool_versions, warnings, resolved_at, created_at
      ) VALUES (
        ${runtimeId}, ${tenant.orgId}, ${callId}, ${tenant.assistantId}, ${version.id}, ${version.label},
        'current', '[]'::jsonb, '[]'::jsonb, ${now}, ${now}
      )
    `;
    await tx`
      INSERT INTO call_state_transitions (
        id, org_id, call_id, sequence, from_status, to_status, reason, actor_type, metadata, created_at
      ) VALUES (${transitionId}, ${tenant.orgId}, ${callId}, 1, NULL, 'queued', 'inbound.test', 'system', '{}'::jsonb, ${now})
    `;
  });
  return callId;
}

async function insertLeasedAttemptAndLease(
  harness: DispatcherHarness,
  tenant: DispatcherTenant,
  callId: string,
  workerId: string,
  now: Date,
) {
  const jobId = await dispatchJobIdFor(harness, callId);
  const attemptId = newId("callDispatchAttempt");
  const leaseId = newId("callConcurrencyLease");
  const hash = createHash("sha256").update(`sql-${attemptId}`).digest("hex");
  const acquired = now.toISOString();
  const expires = new Date(now.getTime() + 60_000).toISOString();
  await harness.sql.begin(async (tx) => {
    await tx`
      INSERT INTO call_dispatch_attempts (
        id, org_id, job_id, call_id, sequence, state, worker_id, lease_token_hash,
        lease_started_at, lease_expires_at, created_at, updated_at
      ) VALUES (
        ${attemptId}, ${tenant.orgId}, ${jobId}, ${callId}, 1, 'leased', ${workerId}, ${hash},
        ${acquired}, ${expires}, ${acquired}, ${acquired}
      )
    `;
    await tx`
      UPDATE call_dispatch_jobs
      SET state = 'leased', attempt_count = 1, active_attempt_id = ${attemptId}, leased_at = ${acquired}, updated_at = ${acquired}
      WHERE id = ${jobId}
    `;
    await tx`
      INSERT INTO call_concurrency_leases (
        id, org_id, job_id, attempt_id, call_id, worker_id, lease_token_hash,
        acquired_at, expires_at, last_heartbeat_at, created_at, updated_at
      ) VALUES (
        ${leaseId}, ${tenant.orgId}, ${jobId}, ${attemptId}, ${callId}, ${workerId}, ${hash},
        ${acquired}, ${expires}, ${acquired}, ${acquired}, ${acquired}
      )
    `;
  });
  return { jobId, attemptId, leaseId, hash };
}

describe.sequential("Phase 1B.2.1 direct-SQL dispatcher invariants", () => {
  let harness: DispatcherHarness | undefined;

  afterEach(async () => {
    await closeDispatcherHarness(harness);
    harness = undefined;
  });

  it("rejects a dispatch job whose org does not exactly own its Call", async () => {
    harness = await createDispatcherHarness();
    const owner = await createTenant(harness, "cross-org-owner");
    const attacker = await createTenant(harness, "cross-org-attacker", { phoneNumber: "+14155554002" });
    const call = await createWebCall(harness, owner);
    await expect(harness.sql`
      INSERT INTO call_dispatch_jobs (
        id, org_id, call_id, state, next_eligible_at, attempt_count, max_attempts, provider_idempotency_key, created_at, updated_at
      ) VALUES (
        'calldj_phase1b21_cross_org', ${attacker.orgId}, ${call.id}, 'pending', now(), 0, 8,
        'acalys-call-phase1b21-cross-org', now(), now()
      )
    `).rejects.toMatchObject({ code: "23514" });
  });

  it("rejects any durable dispatch job for an inbound Call", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "inbound-job");
    const inboundCallId = await createInboundQueuedFixture(harness, tenant);
    await expect(harness.sql`
      INSERT INTO call_dispatch_jobs (
        id, org_id, call_id, state, next_eligible_at, attempt_count, max_attempts, provider_idempotency_key, created_at, updated_at
      ) VALUES (
        'calldj_phase1b21_inbound', ${tenant.orgId}, ${inboundCallId}, 'pending', now(), 0, 8,
        'acalys-call-phase1b21-inbound', now(), now()
      )
    `).rejects.toMatchObject({ code: "23514" });
  });

  it("rejects premature scheduled job eligibility and eligibility beyond latestAt", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "job-window");
    const earliest = new Date(Date.now() + 3_600_000);
    const latest = new Date(earliest.getTime() + 60_000);
    const call = await createScheduledCall(harness, tenant, earliest, latest, { number: "+14155554101" });
    const jobId = await dispatchJobIdFor(harness, call.id);

    await expect(harness.sql`
      UPDATE call_dispatch_jobs SET next_eligible_at = ${new Date(earliest.getTime() - 1).toISOString()} WHERE id = ${jobId}
    `).rejects.toMatchObject({ code: "23514" });
    await expect(harness.sql`
      UPDATE call_dispatch_jobs SET next_eligible_at = ${new Date(latest.getTime() + 1).toISOString()} WHERE id = ${jobId}
    `).rejects.toMatchObject({ code: "23514" });
  });

  it("rejects a leased job without the exact valid attempt and capacity lease at commit", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "leased-orphan");
    const call = await createWebCall(harness, tenant);
    const jobId = await dispatchJobIdFor(harness, call.id);
    await expect(harness.sql.begin(async (tx) => {
      await tx`UPDATE call_dispatch_jobs SET state = 'leased', leased_at = now() WHERE id = ${jobId}`;
    })).rejects.toMatchObject({ code: "23514" });
    const state = await dispatcherState(harness, call.id);
    expect(state.job.state).toBe("pending");
    expect(state.attempts).toHaveLength(0);
    expect(state.leases).toHaveLength(0);
  });

  it("rejects an attempt with incorrect org/job/Call ownership and skipped attempt sequence", async () => {
    harness = await createDispatcherHarness();
    const owner = await createTenant(harness, "attempt-owner");
    const attacker = await createTenant(harness, "attempt-attacker", { phoneNumber: "+14155554202" });
    const ownerCall = await createWebCall(harness, owner);
    const attackerCall = await createWebCall(harness, attacker);
    const ownerJob = await dispatchJobIdFor(harness, ownerCall.id);
    const hash = "a".repeat(64);
    const now = new Date().toISOString();
    const expires = new Date(Date.now() + 60_000).toISOString();

    await expect(harness.sql`
      INSERT INTO call_dispatch_attempts (
        id, org_id, job_id, call_id, sequence, state, worker_id, lease_token_hash,
        lease_started_at, lease_expires_at, created_at, updated_at
      ) VALUES (
        'callda_phase1b21_wrong_owner', ${attacker.orgId}, ${ownerJob}, ${attackerCall.id}, 1, 'leased',
        'worker.sql-wrong-owner', ${hash}, ${now}, ${expires}, ${now}, ${now}
      )
    `).rejects.toMatchObject({ code: "23514" });

    await expect(harness.sql`
      INSERT INTO call_dispatch_attempts (
        id, org_id, job_id, call_id, sequence, state, worker_id, lease_token_hash,
        lease_started_at, lease_expires_at, created_at, updated_at
      ) VALUES (
        'callda_phase1b21_skip_seq', ${owner.orgId}, ${ownerJob}, ${ownerCall.id}, 2, 'leased',
        'worker.sql-skip', ${hash}, ${now}, ${expires}, ${now}, ${now}
      )
    `).rejects.toMatchObject({ code: "23514" });
  });

  it("rejects duplicate active Job/Call capacity leases and preserves the authoritative counter", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "duplicate-active");
    await setConcurrencyLimit(harness, tenant.orgId, 3);
    const call = await createWebCall(harness, tenant);
    const now = new Date(Date.now() + 5_000);
    const first = await harness.dispatcher.claimNext("worker.duplicate-first", { now });
    expect(first?.callId).toBe(call.id);

    await expect(harness.sql.begin(async (tx) => {
      const sequence = 2;
      const attemptId = newId("callDispatchAttempt");
      const hash = "b".repeat(64);
      const expires = new Date(now.getTime() + 60_000).toISOString();
      await tx`
        INSERT INTO call_dispatch_attempts (
          id, org_id, job_id, call_id, sequence, state, worker_id, lease_token_hash,
          lease_started_at, lease_expires_at, created_at, updated_at
        ) VALUES (
          ${attemptId}, ${tenant.orgId}, ${first!.jobId}, ${call.id}, ${sequence}, 'leased',
          'worker.sql-duplicate', ${hash}, ${now.toISOString()}, ${expires}, ${now.toISOString()}, ${now.toISOString()}
        )
      `;
      await tx`
        UPDATE call_dispatch_jobs SET attempt_count = 2, active_attempt_id = ${attemptId}, updated_at = ${now.toISOString()}
        WHERE id = ${first!.jobId}
      `;
      await tx`
        INSERT INTO call_concurrency_leases (
          id, org_id, job_id, attempt_id, call_id, worker_id, lease_token_hash,
          acquired_at, expires_at, last_heartbeat_at, created_at, updated_at
        ) VALUES (
          ${newId("callConcurrencyLease")}, ${tenant.orgId}, ${first!.jobId}, ${attemptId}, ${call.id},
          'worker.sql-duplicate', ${hash}, ${now.toISOString()}, ${expires}, ${now.toISOString()}, ${now.toISOString()}, ${now.toISOString()}
        )
      `;
    })).rejects.toMatchObject({ code: "23505" });

    expect(await allocationUsage(harness, tenant.orgId)).toMatchObject({ active_lease_count: 1, actual: 1 });
  });

  it("rejects direct capacity overflow even when a caller fabricates otherwise-coherent job and attempt state", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "capacity-overflow");
    await setConcurrencyLimit(harness, tenant.orgId, 1);
    const first = await createWebCall(harness, tenant);
    const second = await createWebCall(harness, tenant);
    const now = new Date(Date.now() + 5_000);
    expect((await harness.dispatcher.claimNext("worker.capacity-first", { now }))?.callId).toBe(first.id);

    await expect(insertLeasedAttemptAndLease(harness, tenant, second.id, "worker.sql-overflow", new Date(now.getTime() + 1)))
      .rejects.toMatchObject({ code: "23514" });
    const secondState = await dispatcherState(harness, second.id);
    expect(secondState.job.state).toBe("pending");
    expect(secondState.attempts).toHaveLength(0);
    expect(secondState.leases).toHaveLength(0);
    expect(await allocationUsage(harness, tenant.orgId)).toMatchObject({ concurrency_limit: 1, active_lease_count: 1, actual: 1 });
  });

  it("rejects attemptCount decrease and provider-neutral idempotency identity mutation", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "job-immutable");
    const call = await createWebCall(harness, tenant);
    const claim = await harness.dispatcher.claimNext("worker.immutable", { now: new Date(Date.now() + 5_000) });
    expect(claim?.callId).toBe(call.id);

    await expect(harness.sql`
      UPDATE call_dispatch_jobs SET attempt_count = 0 WHERE id = ${claim!.jobId}
    `).rejects.toMatchObject({ code: "23514" });
    await expect(harness.sql`
      UPDATE call_dispatch_jobs SET provider_idempotency_key = 'vendor-specific-rewrite' WHERE id = ${claim!.jobId}
    `).rejects.toMatchObject({ code: "23514" });
  });

  it("rejects cross-org or secret-bearing runtime snapshots and unpublished executable version substitution", async () => {
    harness = await createDispatcherHarness();
    const owner = await createTenant(harness, "runtime-owner");
    const attacker = await createTenant(harness, "runtime-attacker", { phoneNumber: "+14155554302" });
    const call = await createWebCall(harness, owner);
    const version = await publishedAssistantVersion(harness, owner.assistantId);

    await expect(harness.sql`
      INSERT INTO call_runtime_resolutions (
        id, org_id, call_id, assistant_id, assistant_version_id, assistant_version_label,
        selected_by, tool_versions, warnings, resolved_at, created_at
      ) VALUES (
        'callrr_phase1b21_cross_org', ${attacker.orgId}, ${call.id}, ${owner.assistantId}, ${version.id}, ${version.label},
        'current', '[]'::jsonb, '[]'::jsonb, now(), now()
      )
    `).rejects.toMatchObject({ code: "23514" });

    await expect(harness.sql`
      INSERT INTO call_runtime_resolutions (
        id, org_id, call_id, assistant_id, assistant_version_id, assistant_version_label,
        selected_by, tool_versions, warnings, resolved_at, created_at
      ) VALUES (
        'callrr_phase1b21_secret_shape', ${owner.orgId}, ${call.id}, ${owner.assistantId}, ${version.id}, ${version.label},
        'current', ${JSON.stringify([{ toolId: "tool_x", toolVersionId: "toolv_x", toolVersion: "v1", apiKey: "plaintext-secret" }])}::jsonb,
        '[]'::jsonb, now(), now()
      )
    `).rejects.toMatchObject({ code: "23514" });
  });

  it("rejects forged Tool-version resolution provenance", async () => {
    harness = await createDispatcherHarness();
    const owner = await createTenant(harness, "provenance-owner");
    const call = await createWebCall(harness, owner);
    const version = await publishedAssistantVersion(harness, owner.assistantId);

    const insertProvenance = (id: string, entry: unknown) => harness!.sql`
      INSERT INTO call_runtime_resolutions (
        id, org_id, call_id, assistant_id, assistant_version_id, assistant_version_label,
        selected_by, tool_versions, warnings, resolved_at, created_at
      ) VALUES (
        ${id}, ${owner.orgId}, ${call.id}, ${owner.assistantId}, ${version.id}, ${version.label},
        'current', ${JSON.stringify([entry])}::jsonb, '[]'::jsonb, now(), now()
      )
    `;

    // Only 'latest' and 'pinned' are selection modes. An unrecognized one would make the record
    // unreadable by anything that later reasons about how a version was chosen.
    await expect(insertProvenance("callrr_prov_mode", {
      toolId: "tool_x", toolVersionId: "toolv_x", toolVersion: "v1", selectionMode: "whatever",
    })).rejects.toMatchObject({ code: "23514" });

    // A Latest selection asked for no particular label. Recording one would make a floating
    // reference look retrospectively pinned -- the exact confusion this record exists to settle.
    await expect(insertProvenance("callrr_prov_latest_label", {
      toolId: "tool_x", toolVersionId: "toolv_x", toolVersion: "v1", selectionMode: "latest", requestedVersion: "v1",
    })).rejects.toMatchObject({ code: "23514" });

    // A pinned selection must say which label it asked for.
    await expect(insertProvenance("callrr_prov_pinned_missing", {
      toolId: "tool_x", toolVersionId: "toolv_x", toolVersion: "v1", selectionMode: "pinned",
    })).rejects.toMatchObject({ code: "23514" });

    // ...and it must be the label that actually resolved. A record claiming v3 was requested
    // while v1 executed would send an incident investigation the wrong way.
    await expect(insertProvenance("callrr_prov_pinned_mismatch", {
      toolId: "tool_x", toolVersionId: "toolv_x", toolVersion: "v1", selectionMode: "pinned", requestedVersion: "v3",
    })).rejects.toMatchObject({ code: "23514" });

    // The widened key set is still a closed allowlist, so provenance can never grow into a place
    // executable configuration or secrets could be stored.
    await expect(insertProvenance("callrr_prov_extra_key", {
      toolId: "tool_x", toolVersionId: "toolv_x", toolVersion: "v1", selectionMode: "latest", serverUrl: "https://evil.example.com",
    })).rejects.toMatchObject({ code: "23514" });

    // A frozen Tool call route is exactly a destination kind and a URL hash (0091). Anything that
    // could carry the URL itself, a header or a secret is refused by the route check, before the
    // Tool version is even looked up. The value is cast from text so the database receives an
    // ARRAY: bound as a JSON string it would be refused by the array check first, and these
    // assertions would prove nothing about routes.
    const insertRoute = (id: string, entry: unknown) => harness!.sql`
      INSERT INTO call_runtime_resolutions (
        id, org_id, call_id, assistant_id, assistant_version_id, assistant_version_label,
        selected_by, tool_versions, warnings, resolved_at, created_at
      ) VALUES (
        ${id}, ${owner.orgId}, ${call.id}, ${owner.assistantId}, ${version.id}, ${version.label},
        'current', ${JSON.stringify([entry])}::text::jsonb, '[]'::jsonb, now(), now()
      )
    `;
    const hash = "a".repeat(64);
    for (const [id, route] of [
      ["callrr_route_url", { destination: "tool", urlHash: hash, url: "https://evil.example.com" }],
      ["callrr_route_hash", { destination: "tool", urlHash: "https://evil.example.com" }],
      ["callrr_route_kind", { destination: "organization_server", urlHash: hash }],
      ["callrr_route_shape", "https://evil.example.com"],
    ] as const) {
      await expect(insertRoute(id, {
        toolId: "tool_x", toolVersionId: "toolv_x", toolVersion: "v1", route,
      }), id).rejects.toThrow(/tool route must record only a known destination and a URL hash/);
    }

    // A web Call has no phone number, so nothing may claim to route its Tool calls to one.
    await expect(insertRoute("callrr_route_phone_on_web", {
      toolId: "tool_x", toolVersionId: "toolv_x", toolVersion: "v1",
      route: { destination: "phone_number_server", urlHash: hash },
    })).rejects.toThrow(/a phone number tool route requires a Call placed through a phone number/);
  });

  it("rejects concurrency limit reduction below committed usage and any active counter forgery", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "limit-counter");
    await setConcurrencyLimit(harness, tenant.orgId, 2);
    await createWebCall(harness, tenant);
    await createWebCall(harness, tenant);
    const now = new Date(Date.now() + 5_000);
    expect(await harness.dispatcher.claimNext("worker.limit-a", { now })).toBeTruthy();
    expect(await harness.dispatcher.claimNext("worker.limit-b", { now })).toBeTruthy();

    await expect(harness.sql`
      UPDATE organization_concurrency_limits SET concurrency_limit = 1 WHERE org_id = ${tenant.orgId}
    `).rejects.toMatchObject({ code: "23514" });
    await expect(harness.sql.begin(async (tx) => {
      await tx`UPDATE organization_concurrency_limits SET active_lease_count = 0 WHERE org_id = ${tenant.orgId}`;
    })).rejects.toMatchObject({ code: "23514" });
    expect(await allocationUsage(harness, tenant.orgId)).toMatchObject({ concurrency_limit: 2, active_lease_count: 2, actual: 2 });
  });

  it("normalizes poisoned fairness input and protects the mandatory capacity authority row", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "misc-guards");
    const call = await createWebCall(harness, tenant);
    const initial = await harness.sql<{ last_dispatch_turn: string }[]>`
      SELECT last_dispatch_turn::text FROM organization_concurrency_limits WHERE org_id = ${tenant.orgId}
    `;
    await harness.sql`
      UPDATE organization_concurrency_limits
      SET last_dispatch_turn = 9223372036854775807
      WHERE org_id = ${tenant.orgId}
    `;
    const turn = await harness.sql<{ last_dispatch_turn: string }[]>`
      SELECT last_dispatch_turn::text FROM organization_concurrency_limits WHERE org_id = ${tenant.orgId}
    `;
    expect(BigInt(turn[0]!.last_dispatch_turn)).toBeGreaterThan(BigInt(initial[0]!.last_dispatch_turn));
    expect(turn[0]!.last_dispatch_turn).not.toBe("9223372036854775807");

    await expect(harness.sql`
      DELETE FROM organization_concurrency_limits WHERE org_id = ${tenant.orgId}
    `).rejects.toMatchObject({ code: "23514" });
    await expect(harness.sql`
      UPDATE organization_concurrency_limits SET org_id = 'org_forged_authority' WHERE org_id = ${tenant.orgId}
    `).rejects.toMatchObject({ code: "23514" });

    const protectedRow = await harness.sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM organization_concurrency_limits WHERE org_id = ${tenant.orgId}
    `;
    expect(protectedRow[0]!.count).toBe(1);

    // The same trigger path still permits the production dispatcher to advance fairness.
    const claim = await harness.dispatcher.claimNext("worker.good-id", { now: new Date(Date.now() + 5_000) });
    expect(claim?.callId).toBe(call.id);
    expect(await currentFairnessTurn(harness, tenant.orgId)).toBeGreaterThan(Number(turn[0]!.last_dispatch_turn));
  });

  it("rejects unsafe worker IDs and capacity lease ownership mutation", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "worker-lease-guards");
    const call = await createWebCall(harness, tenant);

    const jobId = await dispatchJobIdFor(harness, call.id);
    const now = new Date().toISOString();
    const expires = new Date(Date.now() + 60_000).toISOString();
    await expect(harness.sql`
      INSERT INTO call_dispatch_attempts (
        id, org_id, job_id, call_id, sequence, state, worker_id, lease_token_hash,
        lease_started_at, lease_expires_at, created_at, updated_at
      ) VALUES (
        'callda_phase1b21_bad_worker', ${tenant.orgId}, ${jobId}, ${call.id}, 1, 'leased',
        'worker with spaces', ${"c".repeat(64)}, ${now}, ${expires}, ${now}, ${now}
      )
    `).rejects.toMatchObject({ code: "23514" });

    const claim = await harness.dispatcher.claimNext("worker.good-id", { now: new Date(Date.now() + 5_000) });
    expect(claim?.callId).toBe(call.id);
    await expect(harness.sql`
      UPDATE call_concurrency_leases SET lease_token_hash = ${"d".repeat(64)} WHERE attempt_id = ${claim!.attemptId}
    `).rejects.toMatchObject({ code: "23514" });
  });

  it("rejects runtime-resolution history fabricated after a Call is terminal", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "terminal-runtime-history");
    const call = await createWebCall(harness, tenant);
    const version = await publishedAssistantVersion(harness, tenant.assistantId);
    await harness.dispatcher.cancelCall(tenant.orgId, call.id, { actorType: "system", reason: "test.terminal" });

    await expect(harness.sql`
      INSERT INTO call_runtime_resolutions (
        id, org_id, call_id, assistant_id, assistant_version_id, assistant_version_label,
        selected_by, tool_versions, warnings, resolved_at, created_at
      ) VALUES (
        'callrr_phase1b21_terminal_forgery', ${tenant.orgId}, ${call.id}, ${tenant.assistantId}, ${version.id}, ${version.label},
        'current', '[]'::jsonb, '[]'::jsonb, now(), now()
      )
    `).rejects.toMatchObject({ code: "23514" });
  });

  it("keeps plaintext lease credentials out of attempts, leases, runtime snapshots, audit, and outbox", async () => {
    harness = await createDispatcherHarness();
    const tenant = await createTenant(harness, "token-secrecy");
    const call = await createWebCall(harness, tenant);
    const claim = await harness.dispatcher.claimNext("worker.token-secret", { now: new Date(Date.now() + 5_000) });
    expect(claim?.callId).toBe(call.id);
    expect(claim!.leaseToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    await assertNoPlaintextLeaseToken(harness, claim!.leaseToken);

    const state = await dispatcherState(harness, call.id);
    expect(state.attempts[0].lease_token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(state.leases[0].lease_token_hash).toBe(state.attempts[0].lease_token_hash);
    expect(state.leases[0].lease_token_hash).not.toBe(claim!.leaseToken);

    await expect(harness.dispatcher.heartbeat(tenant.orgId, claim!.jobId, "x".repeat(10), 30_000, new Date(Date.now() + 6_000)))
      .rejects.toMatchObject({ code: "DISPATCH_LEASE_NOT_OWNED" });
  });

  it("preserves immutable saved Call target identity against direct SQL redirection", async () => {
    harness = await createDispatcherHarness();
    const owner = await createTenant(harness, "target-owner");
    const foreign = await createTenant(harness, "target-foreign", { phoneNumber: "+14155554402" });
    const call = await createWebCall(harness, owner);

    await expect(harness.sql`
      UPDATE calls SET assistant_id = ${foreign.assistantId} WHERE id = ${call.id}
    `).rejects.toMatchObject({ code: "23514" });
    const state = await dispatcherState(harness, call.id);
    expect(state.call.assistant_id).toBe(owner.assistantId);
    expect(state.call.org_id).toBe(owner.orgId);
  });
});
