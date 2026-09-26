/**
 * The outbound SIP password is bound to its tenant and binding. Unlike the inbound platform
 * binding, every outbound binding belongs to exactly one organization's carrier account.
 */
export function outboundTrunkSecretAad(orgId: string, bindingId: string): string {
  return `acalys:telephony-outbound-trunk:${orgId}:${bindingId}:sip-password`;
}
