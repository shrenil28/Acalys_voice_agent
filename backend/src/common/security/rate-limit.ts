import { normalizeIP } from "@fastify/rate-limit";

/**
 * Security throttles must not trust attacker-controlled Authorization/Cookie values when
 * choosing a bucket. An unauthenticated caller can vary those values on every request and
 * otherwise manufacture an unlimited number of rate-limit identities.
 *
 * Principal/org quotas are enforced separately after authentication. The shared edge limit
 * therefore uses the normalized network source only.
 */
export function edgeRateLimitIdentity(ip: string): string {
  return `ip:${normalizeIP(ip, 64)}`;
}
