import type { LiveKitSipAdminPort } from "../../src/modules/telephony/livekit-sip-admin.port.js";
import { ownsSipObject, type LiveKitSipDesiredSpec, type LiveKitSipObservation } from "../../src/modules/telephony/livekit-sip-spec.js";

export type Mutable<T> = { -readonly [K in keyof T]: T[K] };
export type Trunk = Mutable<NonNullable<LiveKitSipObservation["trunk"]>> & { password: string };
export type Rule = Mutable<NonNullable<LiveKitSipObservation["dispatchRule"]>>;

/** One LiveKit project's SIP objects, found by ownership claim like the real adapter. */
export class FakeSip implements LiveKitSipAdminPort {
  trunks: Trunk[] = [];
  rules: Rule[] = [];
  log: string[] = [];
  private next = 0;

  async observe(ownerId: string): Promise<LiveKitSipObservation> {
    const trunk = this.trunks.find((entry) => ownsSipObject(entry.metadata, ownerId)) ?? null;
    const rule = this.rules.find((entry) => ownsSipObject(entry.metadata, ownerId)) ?? null;
    return { trunk: trunk ? { ...trunk } : null, dispatchRule: rule ? { ...rule, trunkIds: [...rule.trunkIds] } : null };
  }

  async createInboundTrunk(spec: LiveKitSipDesiredSpec, authPassword: string) {
    this.log.push("createTrunk");
    const id = `ST_${++this.next}`;
    this.trunks.push({
      id, name: spec.trunk.name, metadata: spec.trunk.metadata, numbers: [...spec.trunk.numbers],
      allowedAddresses: [...spec.trunk.allowedAddresses], authUsername: spec.trunk.authUsername, password: authPassword,
    });
    return { trunkId: id };
  }

  async updateInboundTrunk(trunkId: string, spec: LiveKitSipDesiredSpec, authPassword: string) {
    this.log.push("updateTrunk");
    Object.assign(this.trunks.find((entry) => entry.id === trunkId)!, {
      name: spec.trunk.name, allowedAddresses: [...spec.trunk.allowedAddresses], authUsername: spec.trunk.authUsername, password: authPassword,
    });
  }

  async deleteInboundTrunk(trunkId: string) {
    this.log.push("deleteTrunk");
    this.trunks = this.trunks.filter((entry) => entry.id !== trunkId);
  }

  async createDispatchRule(spec: LiveKitSipDesiredSpec, trunkId: string) {
    this.log.push("createRule");
    const id = `SDR_${++this.next}`;
    this.rules.push({
      id, name: spec.dispatchRule.name, metadata: spec.dispatchRule.metadata, type: "callee", roomPrefix: spec.dispatchRule.roomPrefix,
      randomize: spec.dispatchRule.randomize, trunkIds: [trunkId], hidePhoneNumber: spec.dispatchRule.hidePhoneNumber,
      agentName: spec.dispatchRule.agentName, agentDeployment: spec.dispatchRule.agentDeployment,
      agentMetadata: spec.dispatchRule.agentMetadata,
    });
    return { dispatchRuleId: id };
  }

  async deleteDispatchRule(dispatchRuleId: string) {
    this.log.push("deleteRule");
    this.rules = this.rules.filter((entry) => entry.id !== dispatchRuleId);
  }
}
