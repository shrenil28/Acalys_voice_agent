import twilioSdk from "twilio";
import {
  classifyProviderFailure,
  OutboundTrunkAmbiguityError,
  OutboundTrunkObjectGoneError,
  type CarrierSipTerminationPort,
} from "../../outbound/outbound-trunk.port.js";
import type { OutboundTrunkObservation } from "../../outbound/outbound-trunk-spec.js";
import type { TwilioCredentials } from "./twilio-credentials.js";

const { Twilio } = twilioSdk;
const REQUEST_TIMEOUT_MS = 10_000;
const PAGE_SIZE = 1000;

/**
 * The slice of Twilio's API the termination adapter uses, so the mapping and ambiguity rules
 * can be proven without a network. `twilioTerminationClient` binds it to the real SDK.
 */
export interface TwilioTerminationClient {
  listTrunks(): Promise<Array<{ sid: string; friendlyName: string; domainName: string; transferMode: string }>>;
  createTrunk(input: { friendlyName: string; domainName: string; transferMode: string }): Promise<{ sid: string }>;
  updateTrunkTransferMode(trunkSid: string, transferMode: string): Promise<void>;
  removeTrunk(trunkSid: string): Promise<void>;
  listTrunkCredentialLists(trunkSid: string): Promise<Array<{ sid: string }>>;
  attachCredentialList(trunkSid: string, credentialListSid: string): Promise<void>;
  listCredentialLists(): Promise<Array<{ sid: string; friendlyName: string }>>;
  createCredentialList(friendlyName: string): Promise<{ sid: string }>;
  removeCredentialList(credentialListSid: string): Promise<void>;
  listCredentials(credentialListSid: string): Promise<Array<{ sid: string; username: string }>>;
  createCredential(credentialListSid: string, username: string, password: string): Promise<void>;
  removeCredential(credentialListSid: string, credentialSid: string): Promise<void>;
}

/**
 * Bounded, single-attempt requests: the SDK's own retries would turn one ambiguous write into
 * several, and the reconciler already retries by observing first.
 */
export function twilioTerminationClient(credentials: TwilioCredentials): TwilioTerminationClient {
  const client = new Twilio(credentials.accountSid, credentials.authToken, {
    timeout: REQUEST_TIMEOUT_MS,
    autoRetry: false,
  });
  const trunks = client.trunking.v1.trunks;
  const lists = client.api.v2010.account.sip.credentialLists;
  return {
    listTrunks: async () => (await trunks.list({ pageSize: PAGE_SIZE }))
      .map((trunk) => ({
        sid: trunk.sid, friendlyName: trunk.friendlyName ?? "", domainName: trunk.domainName ?? "",
        transferMode: trunk.transferMode ?? "disable-all",
      })),
    // A transferred caller presents the number they were already showing, not the trunk's.
    createTrunk: async (input) => ({
      sid: (await trunks.create({ ...input, transferMode: input.transferMode as never, transferCallerId: "from-transferee" as never })).sid,
    }),
    updateTrunkTransferMode: async (trunkSid, transferMode) => {
      await trunks(trunkSid).update({ transferMode: transferMode as never, transferCallerId: "from-transferee" as never });
    },
    removeTrunk: async (trunkSid) => { await trunks(trunkSid).remove(); },
    listTrunkCredentialLists: async (trunkSid) => (await trunks(trunkSid).credentialsLists.list({ pageSize: PAGE_SIZE }))
      .map((list) => ({ sid: list.sid })),
    attachCredentialList: async (trunkSid, credentialListSid) => {
      await trunks(trunkSid).credentialsLists.create({ credentialListSid });
    },
    listCredentialLists: async () => (await lists.list({ pageSize: PAGE_SIZE }))
      .map((list) => ({ sid: list.sid, friendlyName: list.friendlyName ?? "" })),
    createCredentialList: async (friendlyName) => ({ sid: (await lists.create({ friendlyName })).sid }),
    removeCredentialList: async (credentialListSid) => { await lists(credentialListSid).remove(); },
    listCredentials: async (credentialListSid) => (await lists(credentialListSid).credentials.list({ pageSize: PAGE_SIZE }))
      .map((credential) => ({ sid: credential.sid, username: credential.username ?? "" })),
    createCredential: async (credentialListSid, username, password) => {
      await lists(credentialListSid).credentials.create({ username, password });
    },
    removeCredential: async (credentialListSid, credentialSid) => {
      await lists(credentialListSid).credentials(credentialSid).remove();
    },
  };
}

/**
 * Twilio Elastic SIP Trunking termination for one customer account.
 *
 * Only termination is configured. No origination URL and no phone-number association: either
 * would change how the customer's numbers receive calls, and inbound is served by the numbers'
 * own voice webhooks. Ownership is the exact friendly name, which is why every lookup lists and
 * compares rather than trusting a remembered sid.
 */
export class TwilioSipTerminationAdapter implements CarrierSipTerminationPort {
  constructor(private readonly client: TwilioTerminationClient) {}

  async observe(names: {
    trunkFriendlyName: string;
    credentialListFriendlyName: string;
  }): Promise<OutboundTrunkObservation["carrier"]> {
    const trunks = (await this.call(() => this.client.listTrunks(), "carrier_list_refused"))
      .filter((trunk) => trunk.friendlyName === names.trunkFriendlyName);
    if (trunks.length > 1) throw new OutboundTrunkAmbiguityError("more than one carrier trunk carries this binding's name");
    const lists = (await this.call(() => this.client.listCredentialLists(), "carrier_list_refused"))
      .filter((list) => list.friendlyName === names.credentialListFriendlyName);
    if (lists.length > 1) {
      throw new OutboundTrunkAmbiguityError("more than one carrier credential list carries this binding's name");
    }
    const trunk = trunks[0];
    const list = lists[0];
    const attached = trunk
      ? await this.call(() => this.client.listTrunkCredentialLists(trunk.sid), "carrier_list_refused")
      : [];
    const credentials = list
      ? await this.call(() => this.client.listCredentials(list.sid), "carrier_list_refused")
      : [];
    return {
      trunk: trunk
        ? {
            sid: trunk.sid,
            friendlyName: trunk.friendlyName,
            domainName: trunk.domainName,
            credentialListSids: attached.map((entry) => entry.sid),
            transferMode: trunk.transferMode,
          }
        : null,
      credentialList: list
        ? { sid: list.sid, friendlyName: list.friendlyName, usernames: credentials.map((entry) => entry.username) }
        : null,
    };
  }

  createTrunk(input: { friendlyName: string; domainName: string; transferMode: string }): Promise<{ sid: string }> {
    return this.call(() => this.client.createTrunk(input), "carrier_trunk_create_refused");
  }

  setTrunkTransferMode(trunkSid: string, transferMode: string): Promise<void> {
    return this.call(() => this.client.updateTrunkTransferMode(trunkSid, transferMode), "carrier_trunk_update_refused");
  }

  createCredentialList(friendlyName: string): Promise<{ sid: string }> {
    return this.call(() => this.client.createCredentialList(friendlyName), "carrier_credential_list_create_refused");
  }

  addCredential(credentialListSid: string, username: string, password: string): Promise<void> {
    return this.call(
      () => this.client.createCredential(credentialListSid, username, password),
      "carrier_credential_create_refused",
    );
  }

  async removeCredential(credentialListSid: string, username: string): Promise<void> {
    const matches = (await this.call(() => this.client.listCredentials(credentialListSid), "carrier_list_refused"))
      .filter((credential) => credential.username === username);
    for (const credential of matches) {
      await this.absentIsDone(() => this.client.removeCredential(credentialListSid, credential.sid), "carrier_credential_delete_refused");
    }
  }

  attachCredentialList(trunkSid: string, credentialListSid: string): Promise<void> {
    return this.call(() => this.client.attachCredentialList(trunkSid, credentialListSid), "carrier_credential_list_attach_refused");
  }

  deleteTrunk(trunkSid: string): Promise<void> {
    return this.absentIsDone(() => this.client.removeTrunk(trunkSid), "carrier_trunk_delete_refused");
  }

  deleteCredentialList(credentialListSid: string): Promise<void> {
    return this.absentIsDone(() => this.client.removeCredentialList(credentialListSid), "carrier_credential_list_delete_refused");
  }

  /** A delete that finds nothing left to delete has reached the state it asked for. */
  private async absentIsDone(operation: () => Promise<void>, refusedCode: string): Promise<void> {
    try {
      await this.call(operation, refusedCode);
    } catch (error) {
      if (error instanceof OutboundTrunkObjectGoneError) return;
      throw error;
    }
  }

  private async call<T>(operation: () => Promise<T>, refusedCode: string): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      throw classifyProviderFailure("carrier", error, refusedCode);
    }
  }
}
