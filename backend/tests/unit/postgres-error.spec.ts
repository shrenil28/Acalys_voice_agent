import { describe, expect, it } from "vitest";
import { isPostgresCode, isPostgresConstraint, postgresErrorMetadata } from "../../src/common/db/postgres-error.js";

describe("structured PostgreSQL error classification", () => {
  it("uses SQLSTATE and exact constraint metadata instead of exception text", () => {
    const error = { code: "23505", constraint_name: "api_keys_prefix_uidx", message: "duplicate" };
    expect(postgresErrorMetadata(error)).toEqual({ code: "23505", constraint: "api_keys_prefix_uidx" });
    expect(isPostgresCode(error, "23505")).toBe(true);
    expect(isPostgresConstraint(error, "23505", "api_keys_prefix_uidx")).toBe(true);
    expect(isPostgresConstraint(error, "23505", "some_other_constraint")).toBe(false);
  });

  it("walks through non-Postgres wrappers but never parses a message as authority", () => {
    const wrapped = { code: "ERR_WRAPPED", cause: { code: "23514", constraint: "durable_jobs_claim_budget_chk" } };
    expect(isPostgresConstraint(wrapped, "23514", "durable_jobs_claim_budget_chk")).toBe(true);
    const mirrored = { code: "23505", cause: { code: "23505", constraint_name: "api_keys_prefix_uidx" } };
    expect(isPostgresConstraint(mirrored, "23505", "api_keys_prefix_uidx")).toBe(true);
    expect(isPostgresCode(new Error("database failed with 23505 api_keys_prefix_uidx"), "23505")).toBe(false);
  });

  it("is cycle-safe and bounded", () => {
    const error: { code?: string; cause?: unknown } = {};
    error.cause = error;
    expect(postgresErrorMetadata(error)).toBeNull();
  });
});
