import { describe, expect, it } from "vitest";
import {
  CommitOutcomeUnknown,
  commitError,
  isConnectionError,
  isRetryableDbError,
  isStaleLeaseError,
} from "./errors.js";

const pgError = (code: string) => Object.assign(new Error("db error"), { code });

describe("isRetryableDbError", () => {
  it.each(["55P03", "57014", "40001", "40P01", "57P01", "08006", "08003"])(
    "is true for SQLSTATE %s",
    (code) => {
      expect(isRetryableDbError(pgError(code))).toBe(true);
    },
  );

  it.each(["23505", "23514", "P0001", "42501"])("is false for SQLSTATE %s", (code) => {
    expect(isRetryableDbError(pgError(code))).toBe(false);
  });

  it("is true for node-postgres connection errors without a SQLSTATE", () => {
    expect(isRetryableDbError(new Error("Connection terminated unexpectedly"))).toBe(true);
    expect(
      isRetryableDbError(
        new Error("Client has encountered a connection error and is not queryable"),
      ),
    ).toBe(true);
    expect(isRetryableDbError(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe(
      true,
    );
    expect(isRetryableDbError(new Error("something else"))).toBe(false);
    expect(isRetryableDbError(undefined)).toBe(false);
  });
});

describe("commitError", () => {
  it("turns a connection error during COMMIT into CommitOutcomeUnknown, with the cause", () => {
    const cause = new Error("Connection terminated unexpectedly");
    const err = commitError(cause);
    expect(err).toBeInstanceOf(CommitOutcomeUnknown);
    expect((err as Error).cause).toBe(cause);
  });

  it("returns any other error unchanged", () => {
    const err = pgError("40001");
    expect(commitError(err)).toBe(err);
    expect(isConnectionError(err)).toBe(false);
  });
});

describe("isStaleLeaseError", () => {
  it("is true only for P0001 with the stale-lease hint", () => {
    const stale = Object.assign(new Error("stale lease"), {
      code: "P0001",
      hint: "humanagi:stale-lease",
    });
    expect(isStaleLeaseError(stale)).toBe(true);
    expect(
      isStaleLeaseError(
        Object.assign(new Error("x"), { code: "P0001", hint: "humanagi:tenant-context" }),
      ),
    ).toBe(false);
    expect(isStaleLeaseError(Object.assign(new Error("x"), { code: "42501" }))).toBe(false);
    expect(isStaleLeaseError(undefined)).toBe(false);
  });
});
