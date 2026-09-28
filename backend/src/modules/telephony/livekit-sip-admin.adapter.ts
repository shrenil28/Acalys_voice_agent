import {
  RoomAgentDispatch, RoomConfiguration, SIPInboundTrunkInfo, SipClient,
  type SIPDispatchRuleInfo,
} from "livekit-server-sdk";
import type { AppEnv } from "../../config/env.js";
import { ownsSipObject, type LiveKitSipDesiredSpec, type LiveKitSipObservation } from "./livekit-sip-spec.js";
import { SipAdminAmbiguityError, type LiveKitSipAdminPort } from "./livekit-sip-admin.port.js";

/**
 * LiveKit's SIP administration API, for exactly one project.
 *
 * Bound to one server and one signing pair for its whole life, like `LiveKitRoomAdapter` and
 * for the same reason: a client that could point anywhere is a client that can point at the
 * wrong tenant's project. SIP administration needs the `sip` admin grant, which the project's
 * own API key carries -- so which key this is built from decides which project gets a trunk.
 */
export class LiveKitSipAdminAdapter implements LiveKitSipAdminPort {
  private readonly sip: SipClient;

  constructor(
    config: AppEnv,
    project: { url: string; apiKey: string; apiSecret: string },
  ) {
    this.sip = new SipClient(project.url, project.apiKey, project.apiSecret, {
      requestTimeout: config.LIVEKIT_REQUEST_TIMEOUT_SECONDS,
    });
  }

  /**
   * What this binding owns in the project.
   *
   * Filtered by ownership metadata rather than by remembered id. That is what makes recovery
   * from a crash between `createSipInboundTrunk` and the local commit possible: the trunk is
   * found and adopted instead of being created a second time, which on a project that permits
   * exactly one wildcard trunk would break every inbound call.
   *
   * Two owned objects of one kind is not something to pick a winner from. It means an earlier
   * pass created a duplicate, and guessing which one the dispatch rule points at would leave
   * the other live and matching calls.
   */
  async observe(bindingId: string): Promise<LiveKitSipObservation> {
    const trunks = (await this.sip.listSipInboundTrunk())
      .filter((trunk) => ownsSipObject(trunk.metadata, bindingId));
    if (trunks.length > 1) {
      throw new SipAdminAmbiguityError("more than one inbound trunk carries this binding's ownership metadata");
    }
    const trunk = trunks[0];

    const rules = (await this.sip.listSipDispatchRule())
      .filter((rule) => ownsSipObject(rule.metadata, bindingId));
    if (rules.length > 1) {
      throw new SipAdminAmbiguityError("more than one dispatch rule carries this binding's ownership metadata");
    }
    const rule = rules[0];

    return {
      trunk: trunk ? readTrunk(trunk) : null,
      dispatchRule: rule ? readDispatchRule(rule) : null,
    };
  }

  async createInboundTrunk(spec: LiveKitSipDesiredSpec, authPassword: string): Promise<{ trunkId: string }> {
    const created = await this.sip.createSipInboundTrunk(spec.trunk.name, [...spec.trunk.numbers], {
      metadata: spec.trunk.metadata,
      allowedAddresses: [...spec.trunk.allowedAddresses],
      authUsername: spec.trunk.authUsername,
      authPassword,
    });
    return { trunkId: created.sipTrunkId };
  }

  async updateInboundTrunk(
    trunkId: string,
    spec: LiveKitSipDesiredSpec,
    authPassword: string,
  ): Promise<void> {
    // A whole-object update rather than a field patch. Converging means the remote object ends
    // up as the desired spec describes it, and a patch leaves anything it does not mention --
    // an `allowedNumbers` list somebody added, a stale header map -- silently in place.
    await this.sip.updateSipInboundTrunk(trunkId, new SIPInboundTrunkInfo({
      sipTrunkId: trunkId,
      name: spec.trunk.name,
      metadata: spec.trunk.metadata,
      numbers: [...spec.trunk.numbers],
      allowedAddresses: [...spec.trunk.allowedAddresses],
      authUsername: spec.trunk.authUsername,
      authPassword,
    }));
  }

  async deleteInboundTrunk(trunkId: string): Promise<void> {
    await this.sip.deleteSipTrunk(trunkId);
  }

  /**
   * The rule that turns the SIP destination username into the room name.
   *
   * `callee`, scoped to exactly this binding's trunk: with no prefix and no randomisation for a
   * room-token trunk, or the trunk-first prefix and a random suffix for a trunk-first one. The
   * agent is dispatched by LiveKit at room creation through `roomConfig`, which is why the
   * ringing path never makes a dispatch call of its own.
   */
  async createDispatchRule(spec: LiveKitSipDesiredSpec, trunkId: string): Promise<{ dispatchRuleId: string }> {
    const created = await this.sip.createSipDispatchRule(
      { type: "callee", roomPrefix: spec.dispatchRule.roomPrefix, randomize: spec.dispatchRule.randomize },
      {
        name: spec.dispatchRule.name,
        metadata: spec.dispatchRule.metadata,
        trunkIds: [trunkId],
        hidePhoneNumber: spec.dispatchRule.hidePhoneNumber,
        roomConfig: new RoomConfiguration({
          agents: [new RoomAgentDispatch({
            agentName: spec.dispatchRule.agentName,
            ...(spec.dispatchRule.agentDeployment ? { deployment: spec.dispatchRule.agentDeployment } : {}),
            ...(spec.dispatchRule.agentMetadata ? { metadata: spec.dispatchRule.agentMetadata } : {}),
          })],
        }),
      },
    );
    return { dispatchRuleId: created.sipDispatchRuleId };
  }

  async deleteDispatchRule(dispatchRuleId: string): Promise<void> {
    await this.sip.deleteSipDispatchRule(dispatchRuleId);
  }
}

function readTrunk(trunk: SIPInboundTrunkInfo): NonNullable<LiveKitSipObservation["trunk"]> {
  return {
    id: trunk.sipTrunkId,
    name: trunk.name,
    metadata: trunk.metadata,
    numbers: [...trunk.numbers],
    allowedAddresses: [...trunk.allowedAddresses],
    authUsername: trunk.authUsername,
  };
}

/**
 * The rule as Acalys compares it, including which SHAPE it is.
 *
 * The type is read from the protobuf oneof rather than assumed. A rule silently switched to
 * `individual` would still be a rule on the right trunk, and it would name every room after
 * the CALLER's phone number -- a room the worker was never told to join, carrying a person's
 * number into LiveKit's logs.
 */
function readDispatchRule(rule: SIPDispatchRuleInfo): NonNullable<LiveKitSipObservation["dispatchRule"]> {
  const inner = rule.rule?.rule;
  const agent = rule.roomConfig?.agents[0];
  const shape = inner?.case === "dispatchRuleCallee"
    ? { type: "callee", roomPrefix: inner.value.roomPrefix, randomize: inner.value.randomize }
    : inner?.case === "dispatchRuleIndividual"
      ? { type: "individual", roomPrefix: inner.value.roomPrefix, randomize: !inner.value.noRandomness }
      : inner?.case === "dispatchRuleDirect"
        ? { type: "direct", roomPrefix: "", randomize: false }
        : { type: "unknown", roomPrefix: "", randomize: false };
  return {
    id: rule.sipDispatchRuleId,
    name: rule.name,
    metadata: rule.metadata,
    type: shape.type,
    roomPrefix: shape.roomPrefix,
    randomize: shape.randomize,
    trunkIds: [...rule.trunkIds],
    hidePhoneNumber: rule.hidePhoneNumber,
    agentName: agent?.agentName ?? "",
    agentDeployment: agent?.deployment ?? "",
    agentMetadata: agent?.metadata ?? "",
  };
}
