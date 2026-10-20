import { ApiError } from "../../common/errors/api-error.js";

/**
 * Which LiveKit project a Call's media lives in.
 *
 * An organization may bring its own project. The constraint that shapes everything here is
 * that a media worker connects OUTWARD to exactly one LiveKit server when it starts
 * (`ServerOptions.wsURL`), so it can only answer rooms in that server's project. Creating a
 * room in a project no Acalys worker is registered with produces a room nothing ever joins:
 * a Call that rings forever instead of failing, which is the worst available outcome.
 *
 * So a project is usable only if this deployment declares a worker for it. That declaration is
 * `LIVEKIT_URL` plus `LIVEKIT_ADDITIONAL_SERVED_PROJECT_URLS`, and it is checked when the
 * credential is SAVED rather than when a Call is admitted -- the customer finds out while
 * configuring, not when their calls stop.
 */

/** Comparison is on origin, not on the raw string. */
export function normalizeProjectUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "";
  }
  if (!["ws:", "wss:"].includes(parsed.protocol)) return "";
  // Credentials, a query or a fragment in a server URL are either a mistake or an attempt to
  // smuggle something; either way the value is not a project address.
  if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") {
    return "";
  }
  // A trailing slash is the same server. Leaving it in would make one project look like two
  // and silently un-serve a deployment that listed it the other way.
  return `${parsed.protocol}//${parsed.host}`;
}

/**
 * The projects this deployment can actually answer rooms in.
 *
 * `LIVEKIT_URL` is always included: that is the project the primary worker registers with.
 */
export function servedProjectUrls(config: {
  LIVEKIT_URL: string;
  LIVEKIT_ADDITIONAL_SERVED_PROJECT_URLS: string;
}): ReadonlySet<string> {
  const served = new Set<string>();
  for (const raw of [config.LIVEKIT_URL, ...config.LIVEKIT_ADDITIONAL_SERVED_PROJECT_URLS.split(",")]) {
    const normalized = normalizeProjectUrl(raw);
    if (normalized !== "") served.add(normalized);
  }
  return served;
}

/**
 * Refuse a project this deployment runs no worker for.
 *
 * Deliberately raised where the credential is SAVED. Admitting it and refusing later would let
 * a customer configure something that looks accepted and then discover, on their next Call,
 * that it never worked. Refusing here costs them one error message at the moment they can
 * still act on it.
 */
export function assertProjectIsServed(
  url: string,
  served: ReadonlySet<string>,
): void {
  const normalized = normalizeProjectUrl(url);
  if (normalized === "") {
    throw new ApiError(
      422,
      "LIVEKIT_PROJECT_URL_INVALID",
      "A LiveKit server URL must be an absolute ws or wss address with no credentials, query or fragment.",
    );
  }
  if (!served.has(normalized)) {
    throw new ApiError(
      422,
      "LIVEKIT_PROJECT_NOT_SERVED",
      // The deployment's own served list is NOT echoed back. It is operator configuration, and
      // naming other projects to a customer would disclose which other deployments exist.
      "This deployment runs no media worker for that LiveKit project, so a Call placed in it "
        + "would never be answered. Contact Acalys before configuring a project of your own.",
      { url: normalized },
    );
  }
}

/**
 * Where a LiveKit project's media servers are, in the coarse terms a rule can use.
 *
 * Indian regulation requires the media of Indian PSTN calls to be handled by servers in India
 * (Plivo refuses a violating call with hangup code 2070), so the one distinction Acalys enforces
 * is whether a project is in India. The others exist so a customer can state where their project
 * is without being forced to say it is Indian, and so the dashboard can show it.
 *
 * Unknown is `null`, never a default: a project whose region nobody stated is not assumed to be
 * anywhere.
 */
export const MEDIA_REGIONS = ["in", "us", "eu", "ap", "other"] as const;
export type MediaRegion = (typeof MEDIA_REGIONS)[number];

export function parseMediaRegion(value: unknown): MediaRegion | null {
  return typeof value === "string" && (MEDIA_REGIONS as readonly string[]).includes(value) ? value as MediaRegion : null;
}

/** An Indian PSTN number (country code 91). Country calling codes are prefix-free. */
export function isIndianNumber(e164: string | null | undefined): boolean {
  return typeof e164 === "string" && /^\+91[0-9]{6,13}$/.test(e164);
}

/**
 * Whether carrying a call between these numbers through a project in `region` would put Indian
 * PSTN media outside India. Any Indian number among them requires an Indian project; an unknown
 * region does not satisfy it.
 */
export function violatesIndiaMediaAnchoring(numbers: ReadonlyArray<string | null | undefined>, region: MediaRegion | null): boolean {
  return numbers.some(isIndianNumber) && region !== "in";
}
