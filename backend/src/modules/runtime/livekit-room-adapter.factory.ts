import { Injectable } from "@nestjs/common";
import { env } from "../../config/env.js";
import { LiveKitRoomAdapter } from "./adapters/livekit-room-adapter.js";
import { UnavailableRuntimeRoomAdapter } from "./adapters/unavailable-room-adapter.js";
import { LiveKitProjectResolver } from "./livekit-project-resolver.service.js";
import type { RuntimeRoomAdapter } from "./runtime-room-adapter.js";

/**
 * The room adapter for one organization's project.
 *
 * Adapters are cached per project URL rather than built per Call. Each holds two gRPC clients,
 * and constructing them per admission would make every Call pay for connection setup to serve
 * a handful of distinct projects. The cache is keyed on the URL because that is what identifies
 * a project; the credentials behind it are fixed for that project's lifetime here.
 *
 * A rotated LiveKit secret therefore needs a worker restart to take effect. That is stated
 * rather than worked around: the alternative is re-reading the credential on every Call, which
 * costs a decrypt and a query per admission to serve a rotation that happens rarely and is
 * already accompanied by a deployment change (the worker fleet must be re-registered too).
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

    const project = await this.projects.forOrganization(orgId);
    const cached = this.byProject.get(project.url);
    if (cached) return cached;

    const adapter = new LiveKitRoomAdapter(config, {
      url: project.url,
      apiKey: project.apiKey,
      apiSecret: project.apiSecret,
    });
    this.byProject.set(project.url, adapter);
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
  async forFrozenProject(orgId: string, frozenUrl: string | null): Promise<RuntimeRoomAdapter> {
    const adapter = await this.forOrganization(orgId);
    // A session predating per-organization projects froze nothing; it lives in the
    // deployment's project, which is what resolution returns for an organization with no
    // credential of its own.
    if (frozenUrl === null || adapter.serverUrl === frozenUrl) return adapter;

    throw new Error(
      "This runtime session's room was created in a different LiveKit project than the "
        + "organization now resolves to, so it cannot be reached.",
    );
  }
}
