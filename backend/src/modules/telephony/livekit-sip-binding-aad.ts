/**
 * The SIP password is bound to the binding row that owns it.
 *
 * Not to the organization: the platform binding has no organization, and an AAD that had to
 * cope with a null tenant would be a different string for the two cases and therefore a
 * different security argument for each. The binding id is unique across both.
 */
export function livekitSipBindingSecretAad(bindingId: string): string {
  return `acalys:livekit-sip-binding:${bindingId}:sip-password`;
}
