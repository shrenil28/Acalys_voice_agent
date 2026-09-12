import type { FastifyInstance } from "fastify";
import { env } from "../../config/env.js";

/**
 * Raises the request body limit for Campaign CREATE, and only for Campaign create.
 *
 * The application's global Fastify `bodyLimit` is 1 MiB and must stay there: it protects every
 * JSON route from an oversized body, and raising it globally to accommodate one endpoint would
 * remove that protection everywhere. The File upload route solves the same problem with a
 * content-type parser; that trick is unavailable here, because Campaign create is ordinary
 * `application/json` like every other route, so the limit is raised per ROUTE instead.
 *
 * ## Why it has to be raised at all
 *
 * The public contract says a campaign may contain up to 10,000 contacts. At 1 MiB it cannot:
 * ten thousand contacts carrying a name and a couple of variables each is right at the global
 * limit, and anything richer is refused with a 413. The ceiling would have been a promise the
 * API could not keep -- and it would have failed at exactly the size that matters most, on the
 * campaigns worth the most.
 *
 * ## Why this is not a new denial-of-service surface
 *
 * Both routes are authenticated and require `campaign:write`, so an anonymous request cannot
 * reach them at any size. Fastify enforces the limit while READING, so an oversized body is
 * refused before it is buffered rather than after. And the audience ceiling is still validated
 * after parsing, so a body under this limit carrying more than 10,000 contacts is rejected on
 * its contents rather than its size.
 *
 * Called from both `main.ts` and the integration-test harness. Shared rather than duplicated so
 * the tests cannot accidentally exercise a different limit from production.
 */
export function configureCampaignCreateBodyLimit(instance: FastifyInstance): void {
  const limit = env().CAMPAIGN_MAX_CREATE_BODY_BYTES;
  instance.addHook("onRoute", (route) => {
    if (route.method !== "POST" && !route.method.includes("POST")) return;
    // Exactly the two create routes. Matched on the full path so a future
    // `/v2/campaign/:id/something` cannot silently inherit the larger limit.
    if (route.url === "/v2/campaign" || route.url === "/dashboard/v1/campaigns") {
      route.bodyLimit = limit;
    }
  });
}
