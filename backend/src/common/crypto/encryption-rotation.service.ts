import { Injectable } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { Database } from "../db/database.js";
import { ENCRYPTED_DOMAINS, type EncryptedDomain } from "./encrypted-domain-registry.js";
import { EncryptionService } from "./encryption.service.js";
import { EncryptionKeyring, parseKeyring, UnknownKeyVersionError } from "./encryption-keyring.js";
import { env } from "../../config/env.js";

export type DomainKeyVersionCounts = {
  readonly domain: string;
  /** Row counts per key version. Counts only -- never an identifier, never a value. */
  readonly byVersion: Readonly<Record<number, number>>;
  /** Encrypted rows whose key version column is NULL, which no key can be selected for. */
  readonly missingKeyVersion: number;
};

export type RotationPreflight = {
  readonly activeWriteVersion: number;
  readonly loadedVersions: readonly number[];
  readonly domains: readonly DomainKeyVersionCounts[];
  /** Versions present in data that the deployment holds no key for. */
  readonly unknownVersions: readonly number[];
  readonly totalMissingKeyVersion: number;
};

export type ReencryptOutcome = {
  readonly domain: string;
  readonly scanned: number;
  readonly reencrypted: number;
  /** Rows another writer changed between the read and the compare-and-set. Not failures. */
  readonly skippedConcurrent: number;
};

/**
 * Everything needed to rotate the master key, and nothing that needs a secret to say it.
 *
 * The preflight exists because "the migration job said it finished" is not evidence. Retiring a
 * key while one row still needs it makes that row permanently unreadable, so the gate has to be
 * a direct count over every registered domain -- not the worker's own opinion of its progress.
 */
@Injectable()
export class EncryptionRotationService {
  /**
   * `Database` only. Nest resolves constructor parameters from `design:paramtypes`, so a
   * keyring parameter here -- optional or not -- would make the container try to resolve a
   * value object nobody registers, and application startup would abort. That exact mistake
   * shipped once already; `withKeyring` is the supported way to supply a different ring.
   */
  constructor(private readonly database: Database) {}

  private keyringOverride?: EncryptionKeyring;

  /**
   * A rotation service bound to an explicit keyring rather than the deployment's configuration.
   *
   * Needed wherever the ring under test is not the ring in the environment -- and later, by an
   * operator draining an old version while the process itself already writes the new one.
   */
  static withKeyring(database: Database, keyring: EncryptionKeyring): EncryptionRotationService {
    const service = new EncryptionRotationService(database);
    service.keyringOverride = keyring;
    return service;
  }

  private ring(): EncryptionKeyring {
    if (this.keyringOverride) return this.keyringOverride;
    const config = env();
    return parseKeyring({
      masterKeyBase64: config.CREDENTIAL_MASTER_KEY_BASE64,
      masterKeyVersion: config.CREDENTIAL_MASTER_KEY_VERSION,
      additional: config.CREDENTIAL_KEYRING,
      activeVersion: config.CREDENTIAL_ACTIVE_KEY_VERSION,
    });
  }

  /**
   * Count encrypted rows per key version, per domain.
   *
   * Emits counts, domain names and version numbers only. A rotation preflight is exactly the
   * report someone pastes into a ticket, so it must be safe to paste: no ciphertext, no
   * plaintext, no organization or resource identifiers, no secret or provider names.
   */
  async preflight(): Promise<RotationPreflight> {
    const ring = this.ring();
    const loaded = new Set(ring.versions());
    const domains: DomainKeyVersionCounts[] = [];
    const unknown = new Set<number>();
    let totalMissing = 0;

    for (const domain of ENCRYPTED_DOMAINS) {
      const rows = await this.database.db.execute(sql`
        SELECT ${sql.raw(domain.keyVersionColumn)} AS key_version, COUNT(*)::int AS count
        FROM ${sql.raw(domain.table)}
        WHERE ${sql.raw(domain.ciphertextColumn)} IS NOT NULL
        GROUP BY ${sql.raw(domain.keyVersionColumn)}
      `) as unknown as Array<{ key_version: number | null; count: number }>;

      const byVersion: Record<number, number> = {};
      let missing = 0;
      for (const row of rows) {
        if (row.key_version === null) {
          // An encrypted value with no version names no key. It cannot be migrated and it
          // cannot be read once more than one key exists, so it is surfaced rather than summed.
          missing += row.count;
          continue;
        }
        byVersion[row.key_version] = (byVersion[row.key_version] ?? 0) + row.count;
        if (!loaded.has(row.key_version)) unknown.add(row.key_version);
      }
      totalMissing += missing;
      domains.push({ domain: domain.name, byVersion, missingKeyVersion: missing });
    }

    return {
      activeWriteVersion: ring.activeVersion,
      loadedVersions: ring.versions(),
      domains,
      unknownVersions: [...unknown].sort((a, b) => a - b),
      totalMissingKeyVersion: totalMissing,
    };
  }

  /**
   * The gate for removing a key. Throws unless nothing anywhere still needs it.
   *
   * Deliberately refuses on an unknown version or a NULL version too: both mean the inventory
   * cannot account for every row, and a retirement decision taken on an incomplete count is
   * how data becomes unreadable.
   */
  async assertRetirable(version: number): Promise<void> {
    const report = await this.preflight();
    if (report.activeWriteVersion === version) {
      throw new Error(`Key version ${version} is the active write version and cannot be retired.`);
    }
    if (report.unknownVersions.length > 0) {
      throw new Error(
        `Encrypted rows reference key versions no key is loaded for: ${report.unknownVersions.join(", ")}.`,
      );
    }
    if (report.totalMissingKeyVersion > 0) {
      throw new Error(`${report.totalMissingKeyVersion} encrypted rows have no key version recorded.`);
    }
    const holders = report.domains
      .filter((domain) => (domain.byVersion[version] ?? 0) > 0)
      .map((domain) => `${domain.domain}=${domain.byVersion[version]}`);
    if (holders.length > 0) {
      throw new Error(`Key version ${version} is still in use: ${holders.join(", ")}.`);
    }
  }

  /**
   * Re-encrypt one bounded batch of one domain from `sourceVersion` to the active version.
   *
   * Bounded and resumable by construction: each call takes the next batch still on the source
   * version, so a crashed run simply resumes, and a completed run reports zero. Nothing tracks
   * progress in a cursor that could go stale against concurrent edits.
   */
  async reencryptBatch(
    domainName: string,
    sourceVersion: number,
    batchSize = 100,
    /**
     * Invoked after a row is read and before its compare-and-set.
     *
     * The window between those two steps is the only place the CAS predicate can be exercised,
     * and it is invisible from outside. Without a seam here, a test can only arrange a row that
     * changed BEFORE the batch selected it -- which the `key_version` filter already excludes,
     * so the predicate would look protective while never actually being reached.
     */
    onRowRead?: (row: Readonly<Record<string, unknown>>) => Promise<void>,
  ): Promise<ReencryptOutcome> {
    const domain = ENCRYPTED_DOMAINS.find((candidate) => candidate.name === domainName);
    if (!domain) throw new Error(`Unknown encrypted domain: ${domainName}`);

    const ring = this.ring();
    const target = ring.activeVersion;
    if (sourceVersion === target) {
      throw new Error(`Source version ${sourceVersion} is already the active write version.`);
    }
    // Fail before touching a row if the source key is absent: otherwise every row in the batch
    // would fail individually and the run would look like widespread corruption.
    ring.keyFor(sourceVersion);

    const reader = EncryptionService.withKeyring(ring);
    const columns = [
      ...new Set([
        ...domain.identityColumns,
        ...domain.aadColumns,
        domain.ciphertextColumn,
        domain.ivColumn,
        domain.tagColumn,
        domain.keyVersionColumn,
      ]),
    ];

    const rows = await this.database.db.execute(sql`
      SELECT ${sql.raw(columns.map((column) => `"${column}"`).join(", "))}
      FROM ${sql.raw(domain.table)}
      WHERE ${sql.raw(domain.keyVersionColumn)} = ${sourceVersion}
        AND ${sql.raw(domain.ciphertextColumn)} IS NOT NULL
      LIMIT ${batchSize}
    `) as unknown as Array<Record<string, unknown>>;

    let reencrypted = 0;
    let skippedConcurrent = 0;

    for (const row of rows) {
      const aad = domain.aad(row);
      const previousCiphertext = String(row[domain.ciphertextColumn]);
      const plaintext = reader.decrypt({
        ciphertext: previousCiphertext,
        iv: String(row[domain.ivColumn]),
        tag: String(row[domain.tagColumn]),
        keyVersion: Number(row[domain.keyVersionColumn]),
      }, aad);
      const rewritten = reader.encrypt(plaintext, aad);
      if (onRowRead) await onRowRead(row);

      /**
       * Compare and set on BOTH the ciphertext and the source version.
       *
       * A tenant can change a secret while this runs. Matching the ciphertext we actually read
       * means a row somebody else has since rewritten simply does not match, so the newer value
       * survives untouched. Without it the backfill would re-encrypt a stale plaintext over the
       * top of a newer secret -- silently, because the row would still look correctly migrated.
       */
      const identity = domain.identityColumns
        .map((column) => sql`AND ${sql.raw(`"${column}"`)} = ${row[column] as string}`);
      const updated = await this.database.db.execute(sql`
        UPDATE ${sql.raw(domain.table)}
        SET ${sql.raw(domain.ciphertextColumn)} = ${rewritten.ciphertext},
            ${sql.raw(domain.ivColumn)} = ${rewritten.iv},
            ${sql.raw(domain.tagColumn)} = ${rewritten.tag},
            ${sql.raw(domain.keyVersionColumn)} = ${rewritten.keyVersion}
        WHERE ${sql.raw(domain.keyVersionColumn)} = ${sourceVersion}
          AND ${sql.raw(domain.ciphertextColumn)} = ${previousCiphertext}
          ${sql.join(identity, sql` `)}
        RETURNING 1 AS updated
      `) as unknown as Array<unknown>;

      if (updated.length === 0) skippedConcurrent += 1;
      else reencrypted += 1;
    }

    return { domain: domain.name, scanned: rows.length, reencrypted, skippedConcurrent };
  }

  /**
   * Drain every domain off `sourceVersion`, batch by batch.
   *
   * Stops a domain when a pass re-encrypts nothing, so a batch consisting entirely of rows
   * another writer already moved cannot spin forever.
   */
  async reencryptAll(sourceVersion: number, batchSize = 100): Promise<ReencryptOutcome[]> {
    const outcomes: ReencryptOutcome[] = [];
    for (const domain of ENCRYPTED_DOMAINS) {
      let scanned = 0;
      let reencrypted = 0;
      let skippedConcurrent = 0;
      for (;;) {
        const pass = await this.reencryptBatch(domain.name, sourceVersion, batchSize);
        scanned += pass.scanned;
        reencrypted += pass.reencrypted;
        skippedConcurrent += pass.skippedConcurrent;
        if (pass.scanned === 0 || pass.reencrypted === 0) break;
      }
      outcomes.push({ domain: domain.name, scanned, reencrypted, skippedConcurrent });
    }
    return outcomes;
  }
}

export { UnknownKeyVersionError };
