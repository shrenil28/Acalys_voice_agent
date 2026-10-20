import { SIPTransport } from "@livekit/protocol";
import { SIPOutboundTrunkInfo, SipClient } from "livekit-server-sdk";
import type { AppEnv } from "../../../config/env.js";
import {
  classifyProviderFailure,
  OutboundTrunkAmbiguityError,
  type LiveKitOutboundTrunkPort,
} from "./outbound-trunk.port.js";
import {
  ownsOutboundTrunkObject,
  type OutboundTrunkDesiredSpec,
  type OutboundTrunkObservation,
} from "./outbound-trunk-spec.js";

const TRANSPORT_NAMES: Readonly<Record<number, string>> = {
  [SIPTransport.SIP_TRANSPORT_AUTO]: "auto",
  [SIPTransport.SIP_TRANSPORT_UDP]: "udp",
  [SIPTransport.SIP_TRANSPORT_TCP]: "tcp",
  [SIPTransport.SIP_TRANSPORT_TLS]: "tls",
};

const TRANSPORTS: Readonly<Record<OutboundTrunkDesiredSpec["livekit"]["transport"], SIPTransport>> = {
  tcp: SIPTransport.SIP_TRANSPORT_TCP,
  udp: SIPTransport.SIP_TRANSPORT_UDP,
  tls: SIPTransport.SIP_TRANSPORT_TLS,
};

/**
 * LiveKit outbound SIP trunks, for exactly one project -- the same binding discipline as the
 * inbound adapter: built from one project's own key, never pointed anywhere else.
 */
export class LiveKitOutboundTrunkAdapter implements LiveKitOutboundTrunkPort {
  private readonly sip: SipClient;

  constructor(config: AppEnv, project: { url: string; apiKey: string; apiSecret: string }) {
    this.sip = new SipClient(project.url, project.apiKey, project.apiSecret, {
      requestTimeout: config.LIVEKIT_REQUEST_TIMEOUT_SECONDS,
    });
  }

  async observe(bindingId: string): Promise<OutboundTrunkObservation["livekit"]["trunk"]> {
    const owned = (await this.call(() => this.sip.listSipOutboundTrunk(), "livekit_list_refused"))
      .filter((trunk) => ownsOutboundTrunkObject(trunk.metadata, bindingId));
    if (owned.length > 1) {
      throw new OutboundTrunkAmbiguityError("more than one LiveKit outbound trunk carries this binding's claim");
    }
    const trunk = owned[0];
    if (!trunk) return null;
    return {
      id: trunk.sipTrunkId,
      name: trunk.name,
      metadata: trunk.metadata,
      address: trunk.address,
      transport: TRANSPORT_NAMES[trunk.transport] ?? "unknown",
      numbers: [...trunk.numbers],
      authUsername: trunk.authUsername,
      headers: { ...(trunk.headers ?? {}) },
    };
  }

  async create(spec: OutboundTrunkDesiredSpec, authPassword: string): Promise<{ id: string }> {
    const created = await this.call(() => this.sip.createSipOutboundTrunk(
      spec.livekit.name,
      spec.livekit.address,
      [...spec.livekit.numbers],
      {
        metadata: spec.livekit.metadata,
        transport: TRANSPORTS[spec.livekit.transport],
        authUsername: spec.livekit.authUsername,
        authPassword,
        headers: { ...spec.livekit.headers },
      },
    ), "livekit_trunk_create_refused");
    return { id: created.sipTrunkId };
  }

  async update(trunkId: string, spec: OutboundTrunkDesiredSpec, authPassword: string): Promise<void> {
    await this.call(() => this.sip.updateSipOutboundTrunk(trunkId, new SIPOutboundTrunkInfo({
      sipTrunkId: trunkId,
      name: spec.livekit.name,
      metadata: spec.livekit.metadata,
      address: spec.livekit.address,
      transport: TRANSPORTS[spec.livekit.transport],
      numbers: [...spec.livekit.numbers],
      authUsername: spec.livekit.authUsername,
      authPassword,
      headers: { ...spec.livekit.headers },
    })), "livekit_trunk_update_refused");
  }

  async delete(trunkId: string): Promise<void> {
    await this.call(() => this.sip.deleteSipTrunk(trunkId), "livekit_trunk_delete_refused");
  }

  private async call<T>(operation: () => Promise<T>, refusedCode: string): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      throw classifyProviderFailure("livekit", error, refusedCode);
    }
  }
}
