import { describe, expect, it } from "vitest";
import {
  type AsteriskCredentials,
  AsteriskCredentialsV1Schema,
  isAcceptablePbxHost,
  isAcceptableSignallingAddress,
} from "../../src/modules/telephony/providers/asterisk/asterisk-credentials.js";
import { AsteriskCredentialValidationAdapter } from "../../src/modules/telephony/providers/asterisk/asterisk-credential-validation.adapter.js";
import {
  asteriskCredentials,
  cloudonixCredentials,
  parseTelephonyCredentials,
  telephonyCredentialSpec,
} from "../../src/modules/telephony/providers/telephony-provider-specs.js";
import { carrierCredentialValidationFactory } from "../../src/modules/telephony/providers/telephony-provider-adapters.js";
import { CreateTelephonyProviderAccountSchema } from "../../src/modules/telephony-provider-accounts/telephony-provider-account.schemas.js";

const credentials: AsteriskCredentials = {
  host: "pbx.example.com",
  port: 5060,
  transport: "tcp",
  signallingAddresses: ["203.0.114.10", "198.51.101.0/24"],
  inboundUsername: "acalys-in",
  inboundPassword: "Inbound-Passw0rd-123",
  outboundUsername: "acalys-out",
  outboundPassword: "Outbound-Passw0rd-456",
};

describe("Asterisk connection credentials", () => {
  it("accepts a public host, declared public signalling addresses and two strong, distinct digests", () => {
    expect(AsteriskCredentialsV1Schema.parse(credentials)).toEqual(credentials);
    expect(parseTelephonyCredentials("asterisk", 1, credentials)).toEqual(credentials);
    expect(telephonyCredentialSpec("asterisk")!.accountIdentifier(credentials)).toBe("pbx.example.com");
    expect(asteriskCredentials(credentials)).toBe(credentials);
    expect(() => cloudonixCredentials(credentials)).toThrow();
    expect(CreateTelephonyProviderAccountSchema.safeParse({ provider: "asterisk", name: "Office PBX", credentials }).success).toBe(true);
  });

  it("refuses anything that would point the media plane inward, or trust too much", () => {
    for (const bad of [
      { ...credentials, host: "localhost" },
      { ...credentials, host: "10.0.0.5" },
      { ...credentials, host: "169.254.169.254" },
      { ...credentials, host: "pbx.local" },
      { ...credentials, host: "PBX.example.com" },
      { ...credentials, port: 0 },
      { ...credentials, transport: "ws" },
      { ...credentials, signallingAddresses: [] },
      { ...credentials, signallingAddresses: ["0.0.0.0/0"] },
      { ...credentials, signallingAddresses: ["192.168.1.10"] },
      { ...credentials, signallingAddresses: ["203.0.114.0/16"] },
      { ...credentials, signallingAddresses: ["203.0.114.7/24"] },
      { ...credentials, signallingAddresses: ["203.0.114.10", "203.0.114.10"] },
      { ...credentials, signallingAddresses: ["2001:4860::1"] },
      { ...credentials, inboundPassword: "short" },
      { ...credentials, inboundPassword: "alllowercaseandlong1" },
      { ...credentials, outboundPassword: credentials.inboundPassword },
      { ...credentials, inboundUsername: "a b" },
      { ...credentials, extra: "x" },
    ]) {
      expect(AsteriskCredentialsV1Schema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(isAcceptableSignallingAddress("198.51.101.0/24")).toBe(true);
    expect(isAcceptableSignallingAddress("198.51.101.128/25")).toBe(true);
    expect(isAcceptablePbxHost("8.8.8.8")).toBe(true);
    expect(isAcceptablePbxHost("127.0.0.1")).toBe(false);
  });
});

describe("Asterisk connection validation", () => {
  const outcome = (records: Array<{ address: string }> | Error, host = credentials.host) =>
    new AsteriskCredentialValidationAdapter({ ...credentials, host }, async () => {
      if (records instanceof Error) throw records;
      return records;
    }).verify();

  it("accepts a host that resolves only to public addresses", async () => {
    await expect(outcome([{ address: "203.0.114.20" }])).resolves.toEqual({ outcome: "valid" });
    await expect(outcome([], "8.8.8.8")).resolves.toEqual({ outcome: "valid" });
  });

  it("rejects a name resolving inward, even alongside a public address, and is inconclusive when DNS says nothing", async () => {
    await expect(outcome([{ address: "203.0.114.20" }, { address: "10.1.2.3" }]))
      .resolves.toEqual({ outcome: "rejected", failureCode: "provider_host_not_public" });
    await expect(outcome([{ address: "169.254.169.254" }])).resolves.toEqual({ outcome: "rejected", failureCode: "provider_host_not_public" });
    await expect(outcome([])).resolves.toEqual({ outcome: "inconclusive", failureCode: "provider_host_unresolvable" });
    await expect(outcome(new Error("ENOTFOUND"))).resolves.toEqual({ outcome: "inconclusive", failureCode: "provider_host_unresolvable" });
    expect(carrierCredentialValidationFactory("asterisk")).toBeDefined();
  });
});
