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
  private readonly keyring: EncryptionKeyring;

  /**
   * The keyring is injectable so a caller can encrypt or decrypt under a version other than the
   * deployment's active one -- which is exactly what a re-encryption backfill has to do. It
   * defaults to the configured ring, so ordinary callers are unaffected.
   */
  constructor(keyring?: EncryptionKeyring) {
    const config = env();
    this.keyring = keyring ?? parseKeyring({
      masterKeyBase64: config.CREDENTIAL_MASTER_KEY_BASE64,
      additional: config.CREDENTIAL_KEYRING,
      activeVersion: config.CREDENTIAL_ACTIVE_KEY_VERSION,
    });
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
