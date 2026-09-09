import { Injectable } from "@nestjs/common";
import { env } from "../../config/env.js";
import { LiveKitRoomAdapter } from "./adapters/livekit-room-adapter.js";
import { UnavailableRuntimeRoomAdapter } from "./adapters/unavailable-room-adapter.js";
import {
  LiveKitProjectResolver,
  type FrozenLiveKitProject,
  type ResolvedLiveKitProject,
} from "./livekit-project-resolver.service.js";
import type { RuntimeRoomAdapter } from "./runtime-room-adapter.js";

/**
 * The room adapter for one organization's project.
 *
 * Adapters are cached so a handful of gRPC clients are reused rather than rebuilt per Call.
 *
 * ## The key is the ACCOUNT, not the address
 *
 * Keying on the URL alone was a cross-tenant defect. Two organizations can legitimately hold
 * different LiveKit key/secret pairs for the SAME server -- a self-hosted deployment serving
 * several tenants, or two keys issued on one project -- and whichever populated the cache first
 * would then supply its signing pair, its RoomServiceClient and its AgentDispatchClient to the
 * other. One customer's rooms created and signed with another customer's credential.
 *
 * So the key carries the full identity: source, credential id, and `secretVersion`. No secret
 * material goes into it. `secretVersion` advances on every rotation and only on a rotation --
 * migration 0057's trigger enforces both directions -- so a rotated credential yields a new
 * adapter without the secret itself ever being part of the key.
 *
 * Resolution runs BEFORE the cache lookup and always costs its query and decrypt, so the cache
 * never avoided that work. An earlier version of this comment claimed it did, and used that to
 * justify requiring a worker restart after a rotation. Both were wrong: the cache saves client
 * construction only, and a rotation now takes effect on the next admission.
 */
@Injectable()
export class LiveKitRoomAdapterFactory {
  private readonly byProject = new Map<string, RuntimeRoomAdapter>();

  constructor(private readonly projects: LiveKitProjectResolver) {}

  async forOrganization(orgId: string): Promise<RuntimeRoomAdapter> {
    const config = env();
    if (config.RUNTIME_REALTIME_PROVIDER !== "livekit") {
      // Not an error here. A deployment with realtime transport disabled has one honest
      // answer for every organization, and it is the adapter that refuses on use.
      return new UnavailableRuntimeRoomAdapter();
    }

    return this.adapterFor(await this.projects.forOrganization(orgId));
  }

  /**
   * The identity two adapters must share before one may be reused for the other.
   *
   * Deliberately not the URL. Two organizations on one server with different key pairs are two
   * accounts, and an adapter holds a signing pair -- reusing one across them signs a room with
   * a credential that has no authority over it.
   */
  private cacheKey(project: ResolvedLiveKitProject): string {
    return [
      project.source,
      project.credentialId ?? "platform",
      project.secretVersion,
      project.url,
    ].join("\u0000");
  }

  private adapterFor(project: ResolvedLiveKitProject): RuntimeRoomAdapter {
    const key = this.cacheKey(project);
    const cached = this.byProject.get(key);
    if (cached) return cached;

    const adapter = new LiveKitRoomAdapter(env(), {
      url: project.url,
      apiKey: project.apiKey,
      apiSecret: project.apiSecret,
    });
    this.byProject.set(key, adapter);
    return adapter;
  }

  /**
   * The adapter for a room that already exists, addressed by the project it was created in.
   *
   * Used on every path that reaches an EXISTING session -- a reconnect, a re-fetch of browser
   * connection details, a dispatcher retry. It goes through the organization's resolution and
   * then checks the answer against what the session froze, because a room cannot move: if the
   * organization's project has changed since, reaching for the new one would look in a server
   * the room was never created on and find nothing.
   */
  /** The project a NEW session should be provisioned into. */
  async projectFor(orgId: string): Promise<ResolvedLiveKitProject> {
    return this.projects.forOrganization(orgId);
  }

  async forFrozenProject(orgId: string, frozen: FrozenLiveKitProject): Promise<RuntimeRoomAdapter> {
    if (env().RUNTIME_REALTIME_PROVIDER !== "livekit") return new UnavailableRuntimeRoomAdapter();
    // Resolves the EXACT account the session froze rather than the organization's current
    // default, and fails explicitly on every way that account can have become unusable.
    return this.adapterFor(await this.projects.forFrozenProject(orgId, frozen));
  }
}
