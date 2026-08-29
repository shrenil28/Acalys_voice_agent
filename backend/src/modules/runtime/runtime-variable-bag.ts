/** The single mutable variable store for one Call. */
export type RuntimeVariableSource =
  | "SYSTEM"
  | "SQUAD_OVERRIDE"
  | "MEMBER_OVERRIDE"
  | "CALL_INPUT"
  | "HANDOFF_ARGUMENT"
  | "HANDOFF_EXTRACTION"
  | "TOOL_EXTRACTION"
  | "ALIAS";

export type RuntimeVariableTrust = "server" | "operator" | "model" | "external";

export type RuntimeVariableProvenance = {
  source: RuntimeVariableSource;
  trust: RuntimeVariableTrust;
  sequence: number;
  operationId?: string;
};

export type RuntimeVariableWrite = {
  source: RuntimeVariableSource;
  trust: RuntimeVariableTrust;
  operationId?: string;
  /** Only SYSTEM writes may opt into changing server-owned namespaces. */
  allowProtected?: boolean;
};

/**
 * How far a writer is allowed to overrule another writer at the same name.
 *
 * `PROTECTED_ROOTS` below defends the SIGNALLING namespaces, and it is the only defence a
 * namespace can offer. But the values an operator injects when creating a Call are ordinary
 * names -- `accountId`, `tier`, `orderId` -- chosen by the customer, so there is no namespace to
 * put them behind. Trust is the only thing that can defend those, which is why it is enforced
 * here rather than merely recorded in provenance.
 *
 * `external` sits below `operator` on purpose: a tool response is server-fetched but
 * third-party-authored, so it may correct a model's guess and may not overrule a value the
 * operator stated. A transformation never raises trust -- an alias is worth exactly what its
 * source was worth.
 */
const TRUST_RANK: Record<RuntimeVariableTrust, number> = {
  server: 4,
  operator: 3,
  external: 2,
  model: 1,
};

const PROTECTED_ROOTS = new Set(["call", "assistant", "customer", "phoneNumber", "transport"]);
const DYNAMIC_ROOTS = new Set(["now", "currentDateTime", "date", "time", "year", "month", "day"]);
const POLLUTING = new Set(["__proto__", "prototype", "constructor"]);
const MAX_DEPTH = 20;
const MAX_KEYS = 2_000;

function copySafe(value: unknown, depth = 0, counter = { value: 0 }): unknown {
  if (depth > MAX_DEPTH) throw new Error("Runtime variable value exceeds the nesting limit.");
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => copySafe(item, depth + 1, counter));
  const output: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (POLLUTING.has(key)) continue;
    counter.value += 1;
    if (counter.value > MAX_KEYS) throw new Error("Runtime variable value exceeds the key limit.");
    output[key] = copySafe(child, depth + 1, counter);
  }
  return output;
}

function pathParts(path: string): string[] | null {
  const normalized = path.startsWith("$.") ? path.slice(2) : path;
  if (!normalized || normalized.length > 512) return null;
  const parts = normalized.split(".");
  return parts.every((part) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(part) && !POLLUTING.has(part))
    ? parts
    : null;
}

function utcValues(now: Date): Record<string, unknown> {
  const iso = now.toISOString();
  return {
    now: iso,
    currentDateTime: iso,
    date: iso.slice(0, 10),
    time: iso.slice(11, 19),
    year: String(now.getUTCFullYear()),
    month: String(now.getUTCMonth() + 1).padStart(2, "0"),
    day: String(now.getUTCDate()).padStart(2, "0"),
  };
}

export class RuntimeVariableBag {
  private readonly values: Record<string, unknown> = {};
  private readonly provenanceByPath = new Map<string, RuntimeVariableProvenance[]>();
  private readonly operations = new Set<string>();
  private sequence = 0;

  merge(input: Record<string, unknown> | null | undefined, write: RuntimeVariableWrite): void {
    if (!input) return;
    if (write.operationId && this.operations.has(write.operationId)) return;
    // Deliberately the unguarded write: one merge is ONE operation covering many keys, so
    // claiming the id per key would make the second key look like a replay of the first.
    for (const [key, value] of Object.entries(input)) this.write(key, value, write);
    if (write.operationId) this.operations.add(write.operationId);
  }

  /**
   * A single write that claims its own operation identity.
   *
   * Both callers -- handoff aliases and tool response extraction -- pass an id derived from the
   * handoff generation or the tool-call id precisely so a replay is a no-op. That id used to be
   * accepted and ignored, which is worse than not taking one: a duplicate tool callback
   * re-applied its extracted values, and a self-referential alias compounded on every replay,
   * while the call site read as though it were protected.
   */
  set(path: string, value: unknown, write: RuntimeVariableWrite): boolean {
    if (write.operationId && this.operations.has(write.operationId)) return false;
    const written = this.write(path, value, write);
    if (written && write.operationId) this.operations.add(write.operationId);
    return written;
  }

  /**
   * The strongest trust already standing anywhere this write would disturb.
   *
   * Checked over the exact path AND its ancestors AND its descendants, because the value a
   * name holds can be reached from three directions. Comparing only the exact path would leave
   * two open doors: writing `account.id` to get underneath a trusted `account`, and writing
   * `account` wholesale to replace a subtree containing a trusted `account.id`.
   */
  private strongestTrustAt(canonicalPath: string): number {
    let strongest = 0;
    for (const [existingPath, entries] of this.provenanceByPath) {
      const related = existingPath === canonicalPath
        || existingPath.startsWith(`${canonicalPath}.`)
        || canonicalPath.startsWith(`${existingPath}.`);
      if (!related) continue;
      for (const entry of entries) {
        const rank = TRUST_RANK[entry.trust];
        if (rank > strongest) strongest = rank;
      }
    }
    return strongest;
  }

  private write(path: string, value: unknown, write: RuntimeVariableWrite): boolean {
    const parts = pathParts(path);
    if (!parts) return false;
    const root = parts[0]!;
    if (DYNAMIC_ROOTS.has(root)) return false;
    if (PROTECTED_ROOTS.has(root) && !(write.source === "SYSTEM" && write.allowProtected === true)) return false;

    /**
     * A less trusted writer may not overrule a more trusted one.
     *
     * Refused rather than recorded-and-ignored: the runtime keeps whatever the trusted writer
     * said, and a caller that wanted to know can see `false`. Equal trust still writes, so a
     * member override can still refine an earlier override and a model can still correct its
     * own earlier guess -- this defends trusted names, it does not freeze the bag.
     */
    const canonical = parts.join(".");
    if (TRUST_RANK[write.trust] < this.strongestTrustAt(canonical)) return false;

    let current = this.values;
    for (const part of parts.slice(0, -1)) {
      const existing = current[part];
      if (!existing || typeof existing !== "object" || Array.isArray(existing)) current[part] = {};
      current = current[part] as Record<string, unknown>;
    }
    current[parts.at(-1)!] = copySafe(value);
    const provenance = this.provenanceByPath.get(canonical) ?? [];
    provenance.push({
      source: write.source,
      trust: write.trust,
      sequence: ++this.sequence,
      ...(write.operationId ? { operationId: write.operationId } : {}),
    });
    this.provenanceByPath.set(canonical, provenance);
    return true;
  }

  snapshot(now: Date = new Date()): Record<string, unknown> {
    return { ...(copySafe(this.values) as Record<string, unknown>), ...utcValues(now) };
  }

  /** Dynamic clock values are execution conveniences, not persisted Call variables. */
  artifactValues(): Record<string, unknown> {
    return copySafe(this.values) as Record<string, unknown>;
  }

  provenance(): Record<string, readonly RuntimeVariableProvenance[]> {
    return Object.fromEntries([...this.provenanceByPath].map(([path, entries]) => [path, entries.map((entry) => ({ ...entry }))]));
  }
}

export function readVariableValues(overrides: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const value = overrides?.variableValues;
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return copySafe(value) as Record<string, unknown>;
}
