/**
 * Telnyx certification checks that need only the Telnyx API -- run against a REAL account.
 *
 *   TELNYX_API_KEY=...  TELNYX_PUBLIC_KEY=...  TELNYX_TEST_NUMBER=+1...  npm run telnyx:certify
 *   ... npm run telnyx:certify -- --mutate          also checks detaching a number (see below)
 *   ... npm run telnyx:certify -- --usage-shape     also captures the usage report's shape
 *
 * Credentials come from the environment only, so they never appear in the command itself.
 * Nothing printed or written contains the API key, the public key, a phone number or a cost:
 * the usage report is reduced to its field names and value TYPES before it is saved.
 *
 * `--mutate` changes the test number for a few seconds: it sets `connection_id` to "" (what
 * Acalys does when a number is released), reads it back, then restores the original value
 * with a request that touches nothing else. Calls to the number during those seconds are not
 * delivered. Use a number that is not live.
 *
 * The live-call checks (connecting a ringing call, SIP transfer without an outbound profile,
 * hangup propagation) need a deployed Acalys and a phone; see docs/TELNYX_CERTIFICATION.md.
 */
import { writeFile } from "node:fs/promises";
import { TelnyxCredentialsV1Schema } from "../src/modules/telephony/providers/telnyx/telnyx-credentials.js";
import { TelnyxCredentialValidationAdapter } from "../src/modules/telephony/providers/telnyx/telnyx-credential-validation.adapter.js";
import { TelnyxNumberAdminAdapter } from "../src/modules/telephony/providers/telnyx/telnyx-number-admin.adapter.js";
import { TelnyxApi, TelnyxApiError } from "../src/modules/telephony/providers/telnyx/telnyx-api.js";
import { shapeOf } from "./lib/value-shape.js";

type Verdict = "PASS" | "FAIL" | "SKIPPED" | "MANUAL";
const results: Array<{ check: string; verdict: Verdict; note: string }> = [];
const record = (check: string, verdict: Verdict, note: string) => {
  results.push({ check, verdict, note });
  console.log(`${verdict.padEnd(7)} ${check}${note ? ` -- ${note}` : ""}`);
};

const flags = new Set(process.argv.slice(2));

async function main(): Promise<void> {
  const parsed = TelnyxCredentialsV1Schema.safeParse({
    apiKey: process.env.TELNYX_API_KEY ?? "",
    publicKey: process.env.TELNYX_PUBLIC_KEY ?? "",
  });
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))].join(", ");
    record("credentials have the shape Acalys stores", "FAIL", `invalid: ${fields} (values not shown)`);
    return;
  }
  record("credentials have the shape Acalys stores", "PASS", "API v2 key, 32-byte Ed25519 public key");
  const credentials = parsed.data;

  const verdict = await new TelnyxCredentialValidationAdapter(credentials).verify();
  if (verdict.outcome !== "valid") {
    record("API key reads the account (balance probe)", "FAIL", verdict.failureCode);
    return;
  }
  record("API key reads the account (balance probe)", "PASS", "");
  record("public key belongs to this account", "MANUAL",
    "Telnyx has no API for it; proven by the first signed event (runbook step 2)");

  const number = process.env.TELNYX_TEST_NUMBER ?? "";
  if (!/^\+[1-9][0-9]{6,14}$/.test(number)) {
    record("test number", "SKIPPED", "set TELNYX_TEST_NUMBER to an E.164 number on this account");
  } else {
    const numbers = new TelnyxNumberAdminAdapter(credentials.apiKey);
    const before = await numbers.observe(number).catch(() => undefined);
    if (before === undefined) {
      record("test number is on the account", "FAIL", "Telnyx could not be read");
    } else if (before === null) {
      record("test number is on the account", "FAIL", "not found on this account");
    } else {
      record("test number is on the account", before.status === "active" ? "PASS" : "FAIL", `status ${before.status}`);
      const diverted = (before.forwarding.enabled && before.forwarding.forwardsTo !== "") || before.translatedNumber !== "";
      record("nothing on the number diverts calls", diverted ? "FAIL" : "PASS",
        diverted ? "call forwarding or translated_number is set; Acalys clears these when it provisions" : "");

      // Assumption 3: `connection_id: ""` detaches a number.
      if (!flags.has("--mutate")) {
        record("assumption 3: connection_id \"\" detaches a number", "SKIPPED", "run with --mutate on a number that is not live");
      } else if (before.connectionId === "") {
        record("assumption 3: connection_id \"\" detaches a number", "SKIPPED",
          "the number has no connection to detach; assign it to any connection first");
      } else {
        const original = before.connectionId;
        const api = new TelnyxApi(credentials.apiKey);
        try {
          await numbers.apply(before, { connectionId: "" });
          const detached = await numbers.observe(number);
          record("assumption 3: connection_id \"\" detaches a number", detached?.connectionId === "" ? "PASS" : "FAIL",
            detached?.connectionId === "" ? "" : `read back ${detached?.connectionId === original ? "unchanged" : "a different connection"}`);
        } finally {
          // Restore exactly the original connection, touching nothing else on the number.
          await api.request("PATCH", `/phone_numbers/${encodeURIComponent(before.id)}`, { body: { connection_id: original } })
            .catch(() => undefined);
          const restored = await numbers.observe(number).catch(() => null);
          if (restored?.connectionId !== original) {
            console.error(`!!! Could not restore the number's connection. Set it back in the Telnyx portal to connection ${original}.`);
            process.exitCode = 1;
          } else {
            console.log("        (the number's original connection is restored)");
          }
        }
      }
    }
  }

  // Slice 5c: the usage report's real shape, so its adapter is written against facts.
  if (!flags.has("--usage-shape")) {
    record("usage report shape captured", "SKIPPED", "run with --usage-shape");
  } else {
    const end = new Date();
    const start = new Date(end.getTime() - 24 * 3_600_000);
    try {
      const body = await new TelnyxApi(credentials.apiKey, { timeoutMs: 180_000 }).request("GET", "/reports/cdr_usage_reports/sync", {
        query: {
          start_date: start.toISOString(),
          end_date: end.toISOString(),
          aggregation_type: "NO_AGGREGATION",
          product_breakdown: "NO_BREAKDOWN",
        },
      });
      const file = "telnyx-usage-report-shape.json";
      await writeFile(file, `${JSON.stringify(shapeOf(body), null, 2)}\n`, "utf8");
      record("usage report shape captured", "PASS", `field names and types only, in ${file}`);
    } catch (error) {
      record("usage report shape captured", "FAIL", `Telnyx answered ${error instanceof TelnyxApiError ? error.status ?? "nothing" : "nothing"}`);
    }
  }

  for (const [assumption, step] of [
    ["assumption 1: a ringing call connects without `answer` first", "runbook step 3"],
    ["assumption 2: a SIP-URI transfer needs no outbound voice profile", "runbook step 3"],
    ["assumption 4: the LiveKit side hanging up ends the caller's leg", "runbook step 5"],
  ] as const) {
    record(assumption, "MANUAL", `needs a live call: ${step} of docs/TELNYX_CERTIFICATION.md`);
  }
}

main()
  .catch((error: unknown) => {
    // Never the error's message: a provider error can quote the request that produced it.
    record("certification run", "FAIL", error instanceof Error ? error.name : "unknown error");
  })
  .finally(() => {
    if (results.some((result) => result.verdict === "FAIL")) process.exitCode = 1;
  });
