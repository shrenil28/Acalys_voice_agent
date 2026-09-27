/**
 * Job kinds, in a file with no dependencies.
 *
 * The Phone Number domain enqueues provisioning inside its own transaction, so it needs this
 * name -- but it must not import the telephony services to get it. Those hold LiveKit and
 * carrier clients, and a control-plane request handler has no business being able to reach
 * them: the whole design of this slice is that provisioning happens on a worker.
 */
export const TELEPHONY_NUMBER_PROVISION_JOB_KIND = "telephony.number.provision";
export const TELEPHONY_NUMBER_DEPROVISION_JOB_KIND = "telephony.number.deprovision";
export const TELEPHONY_OUTBOUND_TRUNK_APPLY_JOB_KIND = "telephony.outbound_trunk.apply";
export const TELEPHONY_OUTBOUND_TRUNK_DEPROVISION_JOB_KIND = "telephony.outbound_trunk.deprovision";
export const TELEPHONY_OUTBOUND_TRUNK_ENSURE_JOB_KIND = "telephony.outbound_trunk.ensure";
export const TELEPHONY_CARRIER_APPLICATION_APPLY_JOB_KIND = "telephony.carrier_application.apply";
export const TELEPHONY_CARRIER_APPLICATION_DEPROVISION_JOB_KIND = "telephony.carrier_application.deprovision";
