const KEY_BYTES = 32;

/**
 * A ciphertext names a key version the deployment does not hold.
 *
 * Its own class because it is an operational condition, not a corrupt-data one: the row is
 * probably fine and the deployment is probably misconfigured -- a key was retired early, or a
 * database was restored beside the wrong keyring. Conflating it with a failed AES-GCM tag would
 * send an operator looking for damaged rows when the fix is to load a key.
 */
export class UnknownKeyVersionError extends Error {
  constructor(readonly keyVersion: number) {
    super(`No encryption key is loaded for key version ${keyVersion}.`);
    this.name = "UnknownKeyVersionError";
  }
}

/**
 * The set of keys a deployment can decrypt with, and the single one it encrypts with.
 *
 * The invariant that makes rotation safe: every encrypted row records the exact version it
 * needs, so a read selects one key and never tries the others. Trying keys until one works
 * would make a retired-too-early key and a tampered row look identical, and would let a
 * half-migrated database appear healthy right up until the moment the old key is removed.
 */
export class EncryptionKeyring {
  constructor(
    private readonly keys: ReadonlyMap<number, Buffer>,
    readonly activeVersion: number,
  ) {
    if (keys.size === 0) throw new Error("An encryption keyring must hold at least one key.");
    if (!keys.has(activeVersion)) {
      throw new Error(`The active key version ${activeVersion} is not present in the keyring.`);
    }
  }

  keyFor(version: number): Buffer {
    const key = this.keys.get(version);
    if (!key) throw new UnknownKeyVersionError(version);
    return key;
  }

  /** Sorted, so a diagnostic reads the same way twice. Versions only -- never material. */
  versions(): number[] {
    return [...this.keys.keys()].sort((a, b) => a - b);
  }

  /**
   * Deliberately overridden so key material cannot ride along into a log line, an error
   * payload or a serialized diagnostic. A keyring is exactly the object someone reaches for
   * when a decrypt fails.
   */
  toString(): string {
    return `EncryptionKeyring(versions=${this.versions().join(",")}, active=${this.activeVersion})`;
  }

  toJSON(): { versions: number[]; activeVersion: number } {
    return { versions: this.versions(), activeVersion: this.activeVersion };
  }
}

function decodeKey(base64: string, label: string): Buffer {
  const key = Buffer.from(base64, "base64");
  if (key.length !== KEY_BYTES) throw new Error(`${label} must decode to exactly 32 bytes.`);
  return key;
}

/**
 * Build the keyring from configuration, refusing anything ambiguous at boot.
 *
 * `masterKeyBase64` is version 1 by definition, which is what every existing row already
 * records, so a deployment that never rotates needs no new configuration at all. Additional
 * keys arrive as `version:base64` pairs.
 *
 * Every rejection here is a failure an operator can fix before traffic arrives. The alternative
 * -- accepting a keyring that is missing a key, or holding two keys under one version -- fails
 * later, on a specific row, under load.
 */
export function parseKeyring(input: {
  masterKeyBase64: string;
  /**
   * Which version the master key material IS. Defaults to 1, which every existing row records.
   *
   * Configurable because otherwise version 1 could never be retired: if this variable always
   * meant "version 1", the ring would always contain a version 1 key, and the final phase of a
   * rotation -- removing the old key entirely -- would be unreachable. After a completed
   * rotation an operator moves the new material here and declares it version 2, and version 1
   * ceases to exist.
   */
  masterKeyVersion?: number | undefined;
  additional?: string | undefined;
  activeVersion?: number | undefined;
}): EncryptionKeyring {
  const masterVersion = input.masterKeyVersion ?? 1;
  if (!Number.isInteger(masterVersion) || masterVersion < 1 || masterVersion > 99_999) {
    throw new Error("CREDENTIAL_MASTER_KEY_VERSION must be a positive integer.");
  }
  const keys = new Map<number, Buffer>();
  keys.set(masterVersion, decodeKey(input.masterKeyBase64, "CREDENTIAL_MASTER_KEY_BASE64"));

  for (const entry of (input.additional ?? "").split(",").map((part) => part.trim()).filter(Boolean)) {
    const separator = entry.indexOf(":");
    if (separator <= 0) throw new Error(`Keyring entry "${entry}" must be written as version:base64key.`);
    const rawVersion = entry.slice(0, separator);
    if (!/^[1-9][0-9]{0,4}$/.test(rawVersion)) {
      throw new Error(`Keyring entry "${entry}" has a version that is not a positive integer.`);
    }
    const version = Number(rawVersion);
    // A duplicate is refused rather than last-one-wins: an operator who wrote a version twice
    // has two different beliefs about which key it is, and only one of them can be right.
    if (keys.has(version)) throw new Error(`Keyring declares a duplicate key version ${version}.`);
    const material = entry.slice(separator + 1).trim();
    if (!material) throw new Error(`Keyring entry for version ${version} has no key material.`);
    keys.set(version, decodeKey(material, `Keyring key version ${version}`));
  }

  return new EncryptionKeyring(keys, input.activeVersion ?? masterVersion);
}
