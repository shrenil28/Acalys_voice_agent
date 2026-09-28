import { Injectable } from "@nestjs/common";
import { ApiError } from "../../common/errors/api-error.js";
import { env } from "../../config/env.js";
import {
  LiveKitProjectResolver, type ResolvedLiveKitProject,
} from "../runtime/livekit-project-resolver.service.js";
import { LiveKitSipAdminAdapter } from "./livekit-sip-admin.adapter.js";
import type { LiveKitSipAdminPort } from "./livekit-sip-admin.port.js";
import { LiveKitSipRoomAdapter, type LiveKitSipRoomPort } from "./livekit-sip-room.port.js";
import { LiveKitOutboundTrunkAdapter } from "./outbound/livekit-outbound-trunk.adapter.js";
import type { LiveKitOutboundTrunkPort } from "./outbound/outbound-trunk.port.js";

/** The project identity a binding names, in the shape the resolver freezes. */
export type SipBindingProjectIdentity = {
  readonly orgId: string | null;
  readonly projectSource: "platform" | "organization";
  readonly projectCredentialId: string | null;
  readonly projectServerUrl: string;
};

/**
 * A SIP administration client for the EXACT project a binding names.
 *
 * Not the deployment's default project, and not the organization's current one. SIP
 * administration creates and deletes trunks, and creating a customer's trunk in the wrong
 * project is not a recoverable mistake: the trunk that answers their calls would live
 * somewhere they cannot see, signed with a key that has no authority over the calls they can.
 *
 * The cache key is the ACCOUNT -- source, credential, secret generation, url -- for the same
 * reason `LiveKitRoomAdapterFactory` learned it: two organizations can hold different key pairs
 * for one server, and a client keyed on the address alone would sign one tenant's trunk with
 * the other's credential. No secret material goes into the key.
 */
@Injectable()
export class LiveKitSipAdminFactory {
  private readonly byProject = new Map<string, LiveKitSipAdminPort>();
  private readonly outboundByProject = new Map<string, LiveKitOutboundTrunkPort>();
  private readonly roomsByProject = new Map<string, LiveKitSipRoomPort>();

  constructor(private readonly projects: LiveKitProjectResolver) {}

  /** The outbound-trunk client for the exact project an outbound binding names. */
  async outboundForBinding(binding: SipBindingProjectIdentity): Promise<LiveKitOutboundTrunkPort> {
    const project = await this.resolve(binding);
    const key = this.cacheKey(project);
    const cached = this.outboundByProject.get(key);
    if (cached) return cached;
    const adapter = new LiveKitOutboundTrunkAdapter(env(), {
      url: project.url,
      apiKey: project.apiKey,
      apiSecret: project.apiSecret,
    });
    this.outboundByProject.set(key, adapter);
    return adapter;
  }

  /** The room client for the exact project a binding names, for trunk-first admission. */
  async roomsForBinding(binding: SipBindingProjectIdentity): Promise<LiveKitSipRoomPort> {
    const project = await this.resolve(binding);
    const key = this.cacheKey(project);
    const cached = this.roomsByProject.get(key);
    if (cached) return cached;
    const adapter = new LiveKitSipRoomAdapter(env(), {
      url: project.url,
      apiKey: project.apiKey,
      apiSecret: project.apiSecret,
    });
    this.roomsByProject.set(key, adapter);
    return adapter;
  }

  async forBinding(binding: SipBindingProjectIdentity): Promise<LiveKitSipAdminPort> {
    return this.adapterFor(await this.resolve(binding));
  }

  private async resolve(binding: SipBindingProjectIdentity): Promise<ResolvedLiveKitProject> {
    if (env().RUNTIME_REALTIME_PROVIDER !== "livekit") {
      throw new ApiError(
        503,
        "LIVEKIT_SIP_TRANSPORT_DISABLED",
        "This deployment has LiveKit transport disabled, so it cannot administer SIP configuration.",
      );
    }
    /**
     * Resolved through the frozen path, which fails explicitly on every way an account can
     * have become unusable -- deleted, revoked, undecryptable, moved, or no longer served.
     * None of those falls back to the deployment's project.
     *
     * `orgId` is empty only for the platform binding, where the frozen path never reads it;
     * `livekit_sip_bindings_platform_identity_chk` is what makes that safe rather than assumed.
     */
    return this.projects.forFrozenProject(binding.orgId ?? "", {
      serverUrl: binding.projectServerUrl,
      source: binding.projectSource,
      credentialId: binding.projectCredentialId,
    });
  }

  private cacheKey(project: ResolvedLiveKitProject): string {
    return [
      project.source,
      project.credentialId ?? "platform",
      project.secretVersion,
      project.url,
    ].join("\u0000");
  }

  private adapterFor(project: ResolvedLiveKitProject): LiveKitSipAdminPort {
    const key = this.cacheKey(project);
    const cached = this.byProject.get(key);
    if (cached) return cached;
    const adapter = new LiveKitSipAdminAdapter(env(), {
      url: project.url,
      apiKey: project.apiKey,
      apiSecret: project.apiSecret,
    });
    this.byProject.set(key, adapter);
    return adapter;
  }
}
