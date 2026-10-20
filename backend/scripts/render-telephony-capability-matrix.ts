import { writeFile } from "node:fs/promises";
import { renderTelephonyCapabilityMatrix } from "../src/modules/telephony/providers/telephony-provider-specs.js";

/** Regenerates the committed matrix from the registry. A unit test fails when the two differ. */
const target = new URL("../../docs/TELEPHONY_PROVIDER_CAPABILITY_MATRIX.md", import.meta.url);
await writeFile(target, renderTelephonyCapabilityMatrix(), "utf8");
process.stdout.write(`Wrote ${target.pathname}\n`);
