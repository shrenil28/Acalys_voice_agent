import { normalizeProjectUrl } from "../runtime/livekit-project.js";

/**
 * Where a carrier sends the SIP INVITE for one LiveKit project.
 *
 * A different address from the project's WebSocket URL, and not interchangeable with it: the
 * media plane a worker connects to and the SIP gateway a carrier dials are separate endpoints.
 * Getting this wrong is not a loud failure -- the carrier dials a host that does not answer and
 * the caller hears nothing -- which is why an undetermined host refuses provisioning instead of
 * producing a plausible guess.
 */

const HOSTNAME_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

export type SipEndpointResolution =
  | { readonly kind: "resolved"; readonly host: string; readonly origin: "configured" | "derived" }
  | { readonly kind: "unknown" };

/**
 * Parse `<project ws url>=<sip host>` pairs.
 *
 * Keyed by the NORMALIZED project url, so a mapping written with a trailing slash still
 * matches the credential that omitted one -- otherwise a deployment would configure the host
 * correctly and watch provisioning claim it was never configured.
 */
export function parseSipEndpointHosts(raw: string): ReadonlyMap<string, string> {
  const mapping = new Map<string, string>();
  for (const entry of raw.split(",")) {
    const separator = entry.indexOf("=");
    if (separator < 0) continue;
    const url = normalizeProjectUrl(entry.slice(0, separator));
    const host = entry.slice(separator + 1).trim().toLowerCase();
    if (url === "" || !HOSTNAME_PATTERN.test(host)) continue;
    mapping.set(url, host);
  }
  return mapping;
}

/**
 * The SIP host for a project.
 *
 * An explicit mapping always wins. LiveKit Cloud publishes a project's SIP endpoint as
 * `<project>.sip.livekit.cloud` alongside `<project>.livekit.cloud`, so that one case is
 * derived -- it is a documented, stable rule rather than a guess. Anything else, including
 * every self-hosted deployment, must be stated: there is no rule to apply, and inventing one
 * would hand a carrier a hostname that does not answer.
 */
export function resolveSipEndpointHost(
  projectUrl: string,
  configured: ReadonlyMap<string, string>,
): SipEndpointResolution {
  const normalized = normalizeProjectUrl(projectUrl);
  if (normalized === "") return { kind: "unknown" };

  const explicit = configured.get(normalized);
  if (explicit) return { kind: "resolved", host: explicit, origin: "configured" };

  const host = new URL(normalized).hostname.toLowerCase();
  const cloud = /^([a-z0-9][a-z0-9-]*)\.livekit\.cloud$/.exec(host);
  if (cloud) {
    // Already a SIP host that was handed to us as a project URL. Deriving again would produce
    // `<project>.sip.sip.livekit.cloud`.
    if (host.includes(".sip.")) return { kind: "unknown" };
    return { kind: "resolved", host: `${cloud[1]}.sip.livekit.cloud`, origin: "derived" };
  }
  return { kind: "unknown" };
}

/** The trunk's source-address allow-list, as configuration states it. */
export function parseSipAllowedAddresses(raw: string): readonly string[] {
  return [...new Set(
    raw.split(",").map((entry) => entry.trim()).filter((entry) => entry !== ""),
  )].sort();
}
