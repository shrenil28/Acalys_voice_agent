/**
 * C.4D upgrade rehearsal.
 *
 * "Fresh database green" says nothing about upgrading a database that already holds Calls. This
 * builds a pre-C.4D schema, populates it with the shapes 0049-0051 have to survive, applies the
 * three migrations the way the real runner does, and then checks that nothing historical was
 * rewritten and that the new constraints accept old rows.
 */
import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import postgres from "postgres";

const MIGRATIONS = new URL("file:///home/shrenil/Music/Acalys_voice_agent-main/backend/migrations/");
const ADMIN = process.env.ADMIN_URL;
const DB = "acalys_upgrade_rehearsal";
const TARGET = `${ADMIN.replace(/\/[^/]*$/, "")}/${DB}`;

const checksum = (contents) => createHash("sha256").update(contents, "utf8").digest("hex");

async function applyRange(sql, files, predicate) {
  await sql.unsafe(`CREATE TABLE IF NOT EXISTS schema_migrations (
    filename text PRIMARY KEY, checksum_sha256 text, applied_at timestamptz NOT NULL DEFAULT now())`);
  let applied = 0;
  for (const filename of files.filter(predicate)) {
    const contents = await readFile(new URL(filename, MIGRATIONS), "utf8");
    await sql.begin(async (tx) => {
      await tx.unsafe(contents);
      await tx`INSERT INTO schema_migrations (filename, checksum_sha256)
               VALUES (${filename}, ${checksum(contents)})`;
    });
    applied += 1;
  }
  return applied;
}

const admin = postgres(ADMIN, { max: 1 });
await admin.unsafe(`DROP DATABASE IF EXISTS ${DB}`);
await admin.unsafe(`CREATE DATABASE ${DB}`);
await admin.end();

const sql = postgres(TARGET, { max: 1, onnotice: () => {} });
const files = (await readdir(new URL(MIGRATIONS))).filter((f) => f.endsWith(".sql")).sort();

// --- 1. the schema as it stood immediately before C.4D -------------------------------------
const before = await applyRange(sql, files, (f) => f < "0049_");
console.log(`pre-C.4D schema: ${before} migrations applied`);

// --- 2. populate it with the shapes the upgrade has to survive -----------------------------
await sql.unsafe(`
  INSERT INTO organizations (id, name, slug) VALUES ('org_old', 'Old Org', 'old-org'), ('org_other', 'Other', 'other');
  INSERT INTO assistants (id, org_id, name, transcriber, model, voice, analysis, advanced)
    VALUES ('as_old', 'org_old', 'Legacy', '{}', '{}', '{}', '{}', '{}'),
           ('as_other', 'org_other', 'Other', '{}', '{}', '{}', '{}', '{}');
  -- Squad and members in one transaction: the entry-assistant check is deferred to commit, so
  -- the pair is only ever valid together. A rehearsal has to satisfy that, not bypass it.
  INSERT INTO squads (id, org_id, name, entry_assistant_id)
    VALUES ('sq_old', 'org_old', 'Legacy Squad', 'as_old'),
           ('sq_reach', 'org_old', 'Reachable', 'as_old'),
           ('sq_dyn', 'org_old', 'Routed Later', 'as_old'),
           ('sq_other', 'org_other', 'Foreign Squad', 'as_other');
  INSERT INTO squad_members (id, org_id, squad_id, member_name, assistant_id)
    VALUES ('sqm_1', 'org_old', 'sq_old', 'entry', 'as_old'),
           ('sqm_2', 'org_old', 'sq_reach', 'entry', 'as_old'),
           ('sqm_4', 'org_old', 'sq_dyn', 'entry', 'as_old'),
           ('sqm_3', 'org_other', 'sq_other', 'entry', 'as_other');


  INSERT INTO assistant_versions
    (id, org_id, assistant_id, version_number, label, source_revision, snapshot, snapshot_hash, published_at)
    VALUES ('asstv_old', 'org_old', 'as_old', 1, 'v1', 1, '{}', repeat('a', 64), now()),
           ('asstv_other', 'org_other', 'as_other', 1, 'v1', 1, '{}', repeat('b', 64), now());
  UPDATE assistants SET published_version_id = 'asstv_old' WHERE id = 'as_old';
  UPDATE assistants SET published_version_id = 'asstv_other' WHERE id = 'as_other';

  -- Historical Calls with their append-only transition logs, in the state a real Call starts in.
  INSERT INTO calls (id, org_id, created_by_actor_type, type, status, assistant_id,
                     resolved_assistant_version_id, resolved_assistant_version_label)
    VALUES ('call_old', 'org_old', 'user', 'webCall', 'queued', 'as_old', 'asstv_old', 'v1'),
           ('call_other', 'org_other', 'user', 'webCall', 'queued', 'as_other', 'asstv_other', 'v1');
  INSERT INTO call_state_transitions (id, org_id, call_id, sequence, from_status, to_status, actor_type)
    VALUES ('cst_1', 'org_old', 'call_old', 1, NULL, 'queued', 'user'),
           ('cst_2', 'org_other', 'call_other', 1, NULL, 'queued', 'user');
  -- Ended, which is what a historical Call looks like and what frees it from owning a live
  -- dispatcher job. The transition log is append-only, so the Call walks there rather than
  -- being created in a state it could never have started in.
  UPDATE calls SET status = 'ended', ended_at = now(), ended_reason = 'customer-ended-call'
    WHERE id IN ('call_old', 'call_other');
  INSERT INTO call_state_transitions (id, org_id, call_id, sequence, from_status, to_status, actor_type)
    VALUES ('cst_1b', 'org_old', 'call_old', 2, 'queued', 'ended', 'user'),
           ('cst_2b', 'org_other', 'call_other', 2, 'queued', 'ended', 'user');

  -- Frozen Squad universe from C.4: an admitted node and a reachable one.
  INSERT INTO call_runtime_squad_graphs
    (id, org_id, call_id, squad_id, origin, entry_member_name, members_overrides, variables, policy, members, squad_revision)
    VALUES ('crsg_1', 'org_old', 'call_old', 'sq_old', 'admitted', 'entry', '{}', '[]', '{}', '[{\"memberName\":\"entry\",\"assistantId\":\"as_old\",\"assistantVersionId\":\"asstv_old\",\"transientAssistant\":null,\"assistantOverrides\":{},\"handoffTools\":[]}]', 1),
           ('crsg_2', 'org_old', 'call_old', 'sq_reach', 'reachable', 'entry', '{}', '[]', '{}', '[{\"memberName\":\"entry\",\"assistantId\":\"as_old\",\"assistantVersionId\":\"asstv_old\",\"transientAssistant\":null,\"assistantOverrides\":{},\"handoffTools\":[]}]', 1),
           ('crsg_3', 'org_other', 'call_other', 'sq_other', 'admitted', 'entry', '{}', '[]', '{}', '[{\"memberName\":\"entry\",\"assistantId\":\"as_old\",\"assistantVersionId\":\"asstv_old\",\"transientAssistant\":null,\"assistantOverrides\":{},\"handoffTools\":[]}]', 1);

  -- Structural history from 4D: one completed boundary and one that only ever prepared.
  INSERT INTO call_handoff_boundaries
    (id, org_id, call_id, state, handoff_number, from_member_name, to_member_name,
     context_plan_type, boundary_execution_attempt)
    VALUES ('chb_done', 'org_old', 'call_old', 'completed', 1, 'entry', 'specialist', 'last-n', 1),
           ('chb_prep', 'org_old', 'call_old', 'prepared', 2, 'specialist', 'entry', 'last-n', 1);
`);
const seeded = await sql`SELECT
  (SELECT count(*) FROM calls) AS calls,
  (SELECT count(*) FROM call_handoff_boundaries) AS boundaries,
  (SELECT count(*) FROM call_runtime_squad_graphs) AS graphs`;
console.log("seeded:", seeded[0]);

// --- 3. the upgrade under test -------------------------------------------------------------
const upgraded = await applyRange(sql, files, (f) => f >= "0049_");
console.log(`upgrade: ${upgraded} migrations applied`);

// --- 4. what must still be true --------------------------------------------------------------
const checks = [];
const check = (name, ok, detail = "") => checks.push({ name, ok, detail });

const boundaries = await sql`SELECT id, state, handoff_number, to_member_name, arrival_id
                             FROM call_handoff_boundaries ORDER BY handoff_number`;
check("historical boundaries survive", boundaries.length === 2);
check("old boundaries carry no arrival", boundaries.every((b) => b.arrival_id === null));
check("boundary states unchanged", boundaries[0].state === "completed" && boundaries[1].state === "prepared");
check("boundary member names unrewritten", boundaries[0].to_member_name === "specialist");

const graphs = await sql`SELECT id, squad_id, origin, transient_digest, squad_revision
                         FROM call_runtime_squad_graphs ORDER BY id`;
check("frozen graphs survive", graphs.length === 3);
check("old graphs keep their squad id", graphs.every((g) => g.squad_id !== null));
check("old graphs gain a null digest", graphs.every((g) => g.transient_digest === null));
check("old graph revisions unchanged", graphs.every((g) => g.squad_revision === 1));
check("old origins still accepted", graphs.some((g) => g.origin === "admitted") && graphs.some((g) => g.origin === "reachable"));

// The new constraints must accept a NEW row of each kind, on a populated database.
let ok = true, detail = "";
try {
  await sql.unsafe(`INSERT INTO call_runtime_squad_graphs
    (id, org_id, call_id, squad_id, transient_digest, origin, entry_member_name,
     members_overrides, variables, policy, members, squad_revision)
    VALUES ('crsg_t', 'org_old', 'call_old', NULL, 'tsq_digest', 'transient', 'entry', '{}', '[]', '{}', '[{"memberName":"entry","assistantId":"as_old","assistantVersionId":"asstv_old","transientAssistant":null,"assistantOverrides":{},"handoffTools":[]}]', NULL)`);
} catch (error) { ok = false; detail = error.message; }
check("a transient node inserts on populated data", ok, detail);

ok = true; detail = "";
try {
  await sql.unsafe(`INSERT INTO call_runtime_squad_graphs
    (id, org_id, call_id, squad_id, transient_digest, origin, entry_member_name,
     members_overrides, variables, policy, members, squad_revision)
    VALUES ('crsg_d', 'org_old', 'call_old', 'sq_dyn', NULL, 'dynamic', 'entry', '{}', '[]', '{}',
            '[{"memberName":"entry","assistantId":"as_old","assistantVersionId":"asstv_old","transientAssistant":null,"assistantOverrides":{},"handoffTools":[]}]', 1)`);
} catch (error) { ok = false; detail = error.message; }
check("a dynamic node inserts on populated data", ok, detail);

// Cross-org isolation must have survived the key-column split.
ok = false;
try {
  await sql.unsafe(`INSERT INTO call_runtime_arrivals
    (id, org_id, call_id, operation_id, origin, destination_kind, frozen_inputs,
     payload_fingerprint, created_by_execution_attempt)
    VALUES ('cra_x', 'org_old', 'call_other', 'cao_x', 'dynamic', 'squad', '{}', 'fp', 1)`);
} catch { ok = true; }
check("cross-org arrival still impossible", ok);

ok = false;
// Corrected mid-rehearsal: this probe assumed frozen graphs were writable. They are not -- C.4
// made them immutable, and widening their columns in 0050/0051 did not weaken that. A historical
// node cannot be relabelled `dynamic` after the fact.
try { await sql.unsafe(`UPDATE call_runtime_squad_graphs SET origin = 'dynamic' WHERE id = 'crsg_1'`); }
catch { ok = true; }
check("historical frozen graphs stay immutable through the upgrade", ok);
await sql.unsafe(`INSERT INTO call_runtime_arrivals
  (id, org_id, call_id, operation_id, origin, destination_kind, frozen_inputs,
   payload_fingerprint, created_by_execution_attempt)
  VALUES ('cra_ok', 'org_old', 'call_old', 'cao_ok', 'dynamic', 'squad', '{}', 'fp', 1)`);
ok = false;
try { await sql.unsafe(`UPDATE call_runtime_arrivals SET origin = 'transient' WHERE id = 'cra_ok'`); }
catch { ok = true; }
check("arrivals immutable on the upgraded database", ok);

// An old boundary can be linked to a new arrival; a foreign one cannot.
ok = true; detail = "";
try { await sql.unsafe(`UPDATE call_handoff_boundaries SET arrival_id = 'cra_ok' WHERE id = 'chb_done'`); }
catch (error) { ok = false; detail = error.message; }
check("an existing boundary can adopt an arrival", ok, detail);

ok = false;
try { await sql.unsafe(`UPDATE call_handoff_boundaries SET arrival_id = 'cra_ok' WHERE id = 'chb_prep'`); }
catch { ok = true; }
check("one arrival cannot authorize two boundaries", ok);

await sql.end();

let failed = 0;
for (const c of checks) {
  if (!c.ok) failed += 1;
  console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}${c.detail ? `  -- ${c.detail}` : ""}`);
}
console.log(failed === 0 ? "\nREHEARSAL GREEN" : `\nREHEARSAL FAILED (${failed})`);
process.exit(failed === 0 ? 0 : 1);
