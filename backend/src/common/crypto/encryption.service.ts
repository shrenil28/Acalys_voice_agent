import { Injectable } from "@nestjs/common";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { env } from "../../config/env.js";
import { EncryptionKeyring, parseKeyring } from "./encryption-keyring.js";

export type EncryptedValue = {
  ciphertext: string;
  iv: string;
  tag: string;
  keyVersion: number;
};

@Injectable()
export class EncryptionService {
  private keyring: EncryptionKeyring;

  /**
   * Deliberately takes NO constructor argument.
   *
   * Nest resolves providers from `design:paramtypes`, so a parameter typed `EncryptionKeyring`
   * -- optional or not -- makes the container try to resolve a provider nobody registered, and
   * application creation aborts. Callers that need a different ring use `withKeyring` below.
   */
  constructor() {
    const config = env();
    this.keyring = parseKeyring({
      masterKeyBase64: config.CREDENTIAL_MASTER_KEY_BASE64,
      masterKeyVersion: config.CREDENTIAL_MASTER_KEY_VERSION,
      additional: config.CREDENTIAL_KEYRING,
      activeVersion: config.CREDENTIAL_ACTIVE_KEY_VERSION,
    });
  }

  /**
   * An instance bound to an explicit keyring rather than the deployment's configuration.
   *
   * A re-encryption backfill needs exactly this: read under the version a row records, write
   * under the version it is migrating to. Kept off the container on purpose -- a second
   * registered encryption provider is how a service ends up quietly encrypting under the wrong
   * key.
   */
  static withKeyring(keyring: EncryptionKeyring): EncryptionService {
    const service = new EncryptionService();
    service.keyring = keyring;
    return service;
  }

  /** The version new ciphertext is written under. A backfill reads this to know its target. */
  get activeKeyVersion(): number {
    return this.keyring.activeVersion;
  }

  encrypt(plaintext: string, aad: string): EncryptedValue {
    const keyVersion = this.keyring.activeVersion;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.keyring.keyFor(keyVersion), iv);
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      ciphertext: encrypted.toString("base64url"),
      iv: iv.toString("base64url"),
      tag: tag.toString("base64url"),
      // Recorded from the ring rather than written as a literal. The literal was the whole
      // defect: every row claimed version 1 whatever key had actually encrypted it.
      keyVersion,
    };
  }

  /**
   * Decrypt under the version the row itself records.
   *
   * `keyFor` raises `UnknownKeyVersionError` when the deployment does not hold that key, and
   * that propagates. The tempting alternative -- fall back to the active key -- would report a
   * prematurely retired key as a corrupt-ciphertext error, and would mask a half-finished
   * migration until the moment it could no longer be finished.
   */
  decrypt(value: EncryptedValue, aad: string): string {
    const key = this.keyring.keyFor(value.keyVersion);
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(value.iv, "base64url"));
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(Buffer.from(value.tag, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(value.ciphertext, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  }
}
