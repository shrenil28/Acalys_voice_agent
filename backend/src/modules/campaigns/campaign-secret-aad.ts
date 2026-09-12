/**
 * Additional authenticated data for campaign-owned ciphertext.
 *
 * AAD is what stops a ciphertext being lifted out of one row and replayed into another. It
 * binds the encrypted header value to the organization AND the campaign, so a value stolen
 * from one campaign cannot be pasted into another's row -- not even inside the same
 * organization, and not by anyone with direct database access.
 *
 * It deliberately does NOT include the header name. A rename is a delete plus an insert, and
 * binding to the name would make a legitimate rename indistinguishable from a replay, so the
 * rewrite path would have to either fail or re-encrypt on every reorder.
 *
 * Key rotation reproduces this string exactly from stored columns (see the encrypted-domain
 * registry). Changing its shape after any row exists would make every existing header
 * undecryptable, so it is frozen once written.
 */
export function campaignServerHeaderAad(orgId: string, campaignId: string): string {
  return `acalys:campaign-server-header:v1:${orgId}:${campaignId}`;
}
