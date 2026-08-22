import { Injectable } from "@nestjs/common";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { env } from "../../config/env.js";

export type EncryptedValue = {
  ciphertext: string;
  iv: string;
  tag: string;
  keyVersion: number;
};

@Injectable()
export class EncryptionService {
  private readonly key = Buffer.from(env().CREDENTIAL_MASTER_KEY_BASE64, "base64");

  encrypt(plaintext: string, aad: string): EncryptedValue {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      ciphertext: encrypted.toString("base64url"),
      iv: iv.toString("base64url"),
      tag: tag.toString("base64url"),
      keyVersion: 1,
    };
  }

  decrypt(value: EncryptedValue, aad: string): string {
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(value.iv, "base64url"));
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(Buffer.from(value.tag, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(value.ciphertext, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  }
}
