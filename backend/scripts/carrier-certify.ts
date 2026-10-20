/**
 * Certification checks that need only a carrier's API -- run against a REAL account.
 *
 *   CARRIER_CREDENTIALS_FILE=./vonage.json  CARRIER_TEST_NUMBER=+91...  npm run carrier:certify -- vonage
 *   ... CARRIER_APPLICATION_ID=tcapp_...  TELEPHONY_PUBLIC_BASE_URL=https://...  also reads the
 *       application Acalys created and reports each setting that has drifted
 *
 * Carriers: vonage, plivo, vobiz, exotel, cloudonix, asterisk. (Telnyx has its own kit:
 * `npm run telnyx:certify`.)
 *
 * The credentials file holds exactly the JSON document Acalys stores for that carrier's account
 * (see the carrier's `*-credentials.ts`), so the run also proves the document has the shape Acalys
 * accepts. It is read from a file, never from the command line, and nothing printed contains a
 * credential, a phone number, an address or a carrier identifier: only PASS/FAIL, closed codes
 * and counts.
 *
 * Every check is READ-ONLY. Nothing here creates, changes or deletes anything at the carrier.
 * The live-call checks -- the ones that decide the "certification owed" lists in
 * docs/TELEPHONY_PLATFORM_IMPLEMENTATION.md -- need a deployed Acalys and a phone; see
 * docs/CARRIER_CERTIFICATION.md.
 */
import { readFile } from "node:fs/promises";
import { lookup } from "node:dns/promises";
import { carrierApplicationSpec } from "../src/modules/telephony/carrier-application/carrier-application.port.js";
import {
  applicationRoutedNumberAdminFactory,
  carrierApplicationBinding,
  carrierCredentialValidationFactory,
} from "../src/modules/telephony/providers/telephony-provider-adapters.js";
import {
  cloudonixCredentials,
  parseTelephonyCredentials,
  telephonyCredentialSpec,
  vonageCredentials,
} from "../src/modules/telephony/providers/telephony-provider-specs.js";
import { CloudonixSipTerminationAdapter } from "../src/modules/telephony/providers/cloudonix/cloudonix-sip-termination.adapter.js";
import { vonageTrunkTarget } from "../src/modules/telephony/providers/vonage/vonage-credentials.js";

type Verdict = "PASS" | "FAIL" | "SKIPPED" | "MANUAL";
const results: Array<{ check: string; verdict: Verdict }> = [];
const record = (check: string, verdict: Verdict, note = "") => {
  results.push({ check, verdict });
  console.log(`${verdict.padEnd(7)} ${check}${note ? ` -- ${note}` : ""}`);
};

const CARRIERS = ["vonage", "plivo", "vobiz", "exotel", "cloudonix", "asterisk"] as const;
type Carrier = (typeof CARRIERS)[number];

/**
 * What only a live call can decide, from each carrier's "certification owed" list in the ledger.
 * `step` names the section of docs/CARRIER_CERTIFICATION.md that says how.
 */
const MANUAL: Readonly<Record<Carrier, ReadonlyArray<readonly [string, string]>>> = {
  vonage: [
    ["a real signed callback verifies (signature secret, payload_hash as hex SHA-256, application_id claim)", "Vonage 2"],
    ["Vonage's INVITE to the NCCO's SIP URI comes from the trusted subnets and LiveKit accepts it", "Vonage 2"],
    ["a 403 from the answer URL drops the call unanswered and unbilled", "Vonage 3"],
    ["`from` set to the called number is accepted on the connect", "Vonage 2"],
    ["the connect leg reports `answered` with the caller's conversation_uuid; the caller's `completed` has duration", "Vonage 2"],
    ["outbound through the SIP trunk: digest realm/username, caller ID must be on the trunk, TCP 5060 (TLS 5061?)", "Vonage 5"],
    ["`price` is on both legs' `completed` events, in euros", "Vonage 6"],
  ],
  plivo: [
    ["`app_id: \"\"` detaches a number", "Plivo 3"],
    ["how Plivo handles a 503 from the answer URL", "Plivo 3"],
    ["`<Dial><User>` to a SIP URI with `;transport=tcp`", "Plivo 2"],
    ["Zentrunk outbound: the per-generation trunk and credential, rotation", "Plivo 4"],
  ],
  vobiz: [
    ["signature headers present with console credentials set, and whether a retry reuses its nonce", "Vobiz 2"],
    ["live-call API returns 404 promptly after hangup; `<Hangup>` first is unbilled", "Vobiz 2"],
    ["LiveKit selects the address trunk for Vobiz's IPs; `<User>` with `;transport=tcp` accepted", "Vobiz 2"],
    ["outbound: UDP to the trunk domain, credential authenticates, caller ID must be a Vobiz DID, India anchoring", "Vobiz 4"],
  ],
  exotel: [
    ["the Connect applet `sip:<trunk_sid>` delivers the ExoPhone in `sip.trunkPhoneNumber`", "Exotel 2"],
    ["LiveKit keeps a trunk-first caller ringing until agent audio; removing it rejects the INVITE", "Exotel 3"],
    ["LiveKit picks the Exotel address trunk for Exotel's source IPs; TCP 5060 accepted", "Exotel 2"],
    ["outbound: digest over TCP 5070 at in.voip.exotel.com, caller ID must be a mapped ExoPhone, India anchoring", "Exotel 4"],
    ["per-call cost needs the CallSid on the SIP leg", "Exotel 5"],
  ],
  cloudonix: [
    ["the session object's fields (url, direction, destination, callerId, endTime) and `Session` equals the token", "Cloudonix 2"],
    ["JSON versus form body on POST; `<Sip>` digest to LiveKit over TCP; `<Reject>` first is unbilled", "Cloudonix 2"],
    ["outbound alias: TCP versus UDP, caller ID from LiveKit's From, refused without the two domain settings", "Cloudonix 3"],
  ],
  asterisk: [
    ["a PJSIP `outbound_auth` answers LiveKit's challenge (address plus digest) over UDP, TCP and TLS", "Asterisk 2"],
    ["`sip.trunkPhoneNumber` carries the E.164 the dialplan sends", "Asterisk 2"],
    ["outbound: LiveKit's digest accepted by PJSIP, caller ID in `From`, a PBX behind NAT", "Asterisk 3"],
  ],
};

async function main(): Promise<void> {
  const carrier = process.argv[2] as Carrier | undefined;
  if (!carrier || !CARRIERS.includes(carrier)) {
    record("carrier", "FAIL", `name one of: ${CARRIERS.join(", ")}`);
    return;
  }
  const file = process.env.CARRIER_CREDENTIALS_FILE ?? "";
  if (file === "") {
    record("credentials file", "FAIL", "set CARRIER_CREDENTIALS_FILE to a file holding the account's credential JSON");
    return;
  }
  let document: unknown;
  try {
    document = JSON.parse(await readFile(file, "utf8"));
  } catch {
    record("credentials file", "FAIL", "unreadable or not JSON");
    return;
  }
  const spec = telephonyCredentialSpec(carrier);
  const shape = spec?.versions[spec.currentVersion]?.safeParse(document);
  if (!spec || !shape?.success) {
    const fields = shape && !shape.success ? [...new Set(shape.error.issues.map((issue) => issue.path.join(".")))].join(", ") : "";
    record("credentials have the shape Acalys stores", "FAIL", `invalid: ${fields} (values not shown)`);
    return;
  }
  record("credentials have the shape Acalys stores", "PASS");
  const credentials = parseTelephonyCredentials(carrier, spec.currentVersion, document);

  const verify = carrierCredentialValidationFactory(carrier);
  const verdict = verify ? await verify(credentials).verify() : null;
  if (!verdict || verdict.outcome !== "valid") {
    record("credentials are accepted by the carrier (read-only probe)", "FAIL", verdict && "failureCode" in verdict ? verdict.failureCode : "no probe");
    return;
  }
  record("credentials are accepted by the carrier (read-only probe)", "PASS");

  // Carrier-specific reads.
  if (carrier === "vonage") {
    const trunk = vonageCredentials(credentials).sipTrunk;
    if (!trunk) {
      record("outbound: the account declares its Vonage SIP trunk", "SKIPPED", "no sipTrunk in the credentials; inbound-only");
    } else {
      const host = vonageTrunkTarget(trunk).address.replace(/:5060$/, "");
      const resolved = await lookup(host, { all: true }).catch(() => []);
      record("outbound: the trunk's regional endpoint resolves", resolved.length > 0 ? "PASS" : "FAIL",
        resolved.length > 0 ? `${resolved.length} address(es)` : "domain or region wrong, or the trunk was not created");
    }
  }
  if (carrier === "cloudonix") {
    const alias = await new CloudonixSipTerminationAdapter(cloudonixCredentials(credentials)).inboundAlias().catch(() => undefined);
    record("outbound: the domain has one active auto alias", alias ? "PASS" : "FAIL",
      alias === undefined ? "Cloudonix could not be read" : alias === null ? "no auto alias; the domain cannot be dialled" : "(alias not shown: it admits calls by itself)");
  }

  // The test number: on the account, voice-capable, and what it is routed to.
  const numberAdmin = applicationRoutedNumberAdminFactory(carrier);
  const number = process.env.CARRIER_TEST_NUMBER ?? "";
  const binding = carrierApplicationBinding(carrier);
  let ownedApplicationId: string | null = null;

  const applicationId = process.env.CARRIER_APPLICATION_ID ?? "";
  const base = process.env.TELEPHONY_PUBLIC_BASE_URL ?? "";
  if (binding && applicationId !== "" && base !== "") {
    const desired = carrierApplicationSpec({ applicationId, provider: carrier, publicBaseUrl: base });
    const found = await binding.adapter(credentials).find(desired).catch(() => undefined);
    if (found === undefined) record("the application Acalys created is readable", "FAIL", "the carrier could not be read, or two share the name");
    else if (found === null) record("the application Acalys created is readable", "FAIL", "no application with Acalys' name in the account");
    else {
      ownedApplicationId = found.id;
      record("the application Acalys created has every required setting", found.drift.length === 0 ? "PASS" : "FAIL",
        found.drift.length === 0 ? "" : `drift: ${found.drift.join(", ")}`);
    }
  } else if (binding) {
    record("the application Acalys created", "SKIPPED", "set CARRIER_APPLICATION_ID (the tcapp_ id in Acalys) and TELEPHONY_PUBLIC_BASE_URL");
  }

  if (numberAdmin && /^\+[1-9][0-9]{6,14}$/.test(number)) {
    const observed = await numberAdmin(credentials).observe(number).catch(() => undefined);
    if (observed === undefined) record("test number is readable on the account", "FAIL", "the carrier could not be read");
    else if (observed === null) record("test number is on the account", "FAIL", "not found on this account (or owned by a subaccount)");
    else {
      record("test number is on the account and can take voice calls", observed.active ? "PASS" : "FAIL", `status ${observed.status}`);
      record("nothing on the number diverts calls", observed.diversions.length === 0 ? "PASS" : "FAIL",
        observed.diversions.length === 0 ? "" : `diverted by: ${observed.diversions.join(", ")}`);
      const routed = observed.connectionId === "" ? "not routed to any application"
        : ownedApplicationId !== null && observed.connectionId === ownedApplicationId ? "routed to Acalys' application" : "routed to another application";
      record("test number routing (information)", "PASS", routed);
    }
  } else if (numberAdmin) {
    record("test number", "SKIPPED", "set CARRIER_TEST_NUMBER to an E.164 number on this account");
  }

  for (const [check, step] of MANUAL[carrier]) record(check, "MANUAL", `needs a live call: ${step} of docs/CARRIER_CERTIFICATION.md`);
}

main()
  .catch((error: unknown) => {
    // Never the error's message: a carrier error can quote the request that produced it.
    record("certification run", "FAIL", error instanceof Error ? error.name : "unknown error");
  })
  .finally(() => {
    if (results.some((result) => result.verdict === "FAIL")) process.exitCode = 1;
  });
