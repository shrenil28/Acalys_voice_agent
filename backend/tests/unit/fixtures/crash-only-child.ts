import "reflect-metadata";
import { installCrashOnlyHandlers } from "../../../src/common/process/crash-only.js";

/**
 * A real process for the R12 crash-only spec: installs the handlers, then fails the way the mode says.
 * The error carries a credential, so the spec can prove the final line is redacted.
 */
const SECRET = "Bearer sk_live_crash_only_fixture_1234567890";
const mode = process.argv[2];

const first = installCrashOnlyHandlers({ component: "crash_fixture" });
const second = installCrashOnlyHandlers({ component: "crash_fixture_again" });
process.stdout.write(`installed first=${first} second=${second}\n`);

if (mode === "rejection") {
  void Promise.reject(new Error(`upstream said ${SECRET}`));
} else if (mode === "exception") {
  setTimeout(() => {
    throw new TypeError(`upstream said ${SECRET}`);
  }, 0);
} else if (mode === "twice") {
  void Promise.reject(new Error(`first ${SECRET}`));
  void Promise.reject(new Error(`second ${SECRET}`));
} else if (mode === "top-level-await") {
  await Promise.reject(new Error(`boot said ${SECRET}`));
}

// Keeps the process alive long enough that only the handler can end it.
setTimeout(() => {
  process.stdout.write("still alive\n");
}, 5_000);
