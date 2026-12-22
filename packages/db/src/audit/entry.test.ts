import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { isAuditAction, withTestActions, type AuditAction } from "./actions.js";
import { AuditEntryInvalid, checkEntry, DETAILS_MAX_BYTES } from "./entry.js";

const T = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e01";

describe("checkEntry", () => {
  it("accepts F-05's own actions in their declared shapes", () => {
    expect(
      checkEntry({
        action: "audit.chain.opened",
        target: { kind: "tenant", id: T },
        details: { opened_seq: "2" },
      }),
    ).toEqual({
      action: "audit.chain.opened",
      stage: "done",
      correlatesSeq: null,
      targetKind: "tenant",
      targetId: T,
      reason: null,
      details: { opened_seq: "2" },
    });
    expect(
      checkEntry({ action: "audit.tenant_chain.opened", target: { kind: "tenant" } }).details,
    ).toEqual({});
  });

  it("takes a map import's outcome, written by the system, as an outcome of its request (F-13)", () => {
    const target = { kind: "map_import", id: "0d000000-0000-4000-8000-000000000001" };
    const requested = {
      site_id: "0e000000-0000-4000-8000-000000000001",
      pcd_sha256: "a".repeat(64),
      graph_sha256: "b".repeat(64),
    };
    expect(
      checkEntry({
        action: "maps.import.requested",
        stage: "requested",
        target,
        details: requested,
      }).stage,
    ).toBe("requested");
    const outcome = {
      ...requested,
      requested_by: "0f000000-0000-4000-8000-000000000001",
      version_number: 3,
    };
    expect(() =>
      checkEntry({ action: "maps.import.requested", stage: "succeeded", target, details: outcome }),
    ).toThrow(AuditEntryInvalid);
    expect(
      checkEntry({
        action: "maps.import.requested",
        stage: "failed",
        correlatesSeq: 4n,
        target,
        details: { ...requested, failure_reason: "frame_mismatch" },
      }).correlatesSeq,
    ).toBe(4n);
    expect(() =>
      checkEntry({
        action: "maps.import.requested",
        stage: "failed",
        correlatesSeq: 4n,
        target,
        details: { ...requested, failure_reason: "something_else" },
      }),
    ).toThrow(AuditEntryInvalid);
    expect(
      checkEntry({
        action: "maps.version.made_current",
        target: { kind: "map_version", id: target.id },
        details: { site_id: requested.site_id, map_id: target.id, from_number: 2, new_number: 5 },
      }).stage,
    ).toBe("done");
  });

  it("takes a robot's answers as outcomes of a command's requested row (F-08)", () => {
    const target = { kind: "robot", id: "0b000000-0000-4000-8000-000000000001" };
    const details = {
      command_id: "c0000000-0000-4000-8000-000000000001",
      verb: "stop_request",
      ttl_ms: 10_000,
    };
    for (const stage of ["accepted", "rejected", "completed", "expired"] as const) {
      expect(() => checkEntry({ action: "robots.command.issued", stage, target, details })).toThrow(
        AuditEntryInvalid,
      );
      expect(
        checkEntry({ action: "robots.command.issued", stage, correlatesSeq: 7n, target, details })
          .correlatesSeq,
      ).toBe(7n);
    }
    expect(() =>
      checkEntry({
        action: "robots.command.issued",
        stage: "succeeded",
        correlatesSeq: 7n,
        target,
        details,
      }),
    ).toThrow(AuditEntryInvalid);
    expect(() =>
      checkEntry({
        action: "robots.command.issued",
        stage: "rejected",
        correlatesSeq: 7n,
        target,
        details: { ...details, reject_reason: "not a reason" },
      }),
    ).toThrow(AuditEntryInvalid);
    // mission_result is a closed list of the v1 names too.
    const completed = (mission_result: string) => () =>
      checkEntry({
        action: "robots.command.issued",
        stage: "completed",
        correlatesSeq: 7n,
        target,
        details: { ...details, mission_result },
      });
    expect(completed("done")).not.toThrow();
    expect(completed("failed_navigation")).not.toThrow();
    expect(completed("exploded")).toThrow(AuditEntryInvalid);
    // F-10: a reset's requested row carries the latched error's reason and time.
    const reset = (extra: Record<string, unknown>) => () =>
      checkEntry({
        action: "robots.command.issued",
        stage: "requested",
        target,
        details: { ...details, verb: "reset", ...extra },
      });
    expect(
      reset({ error_reason: "stop_request", error_since: "2026-12-18T09:00:00.000Z" }),
    ).not.toThrow();
    expect(reset({ error_reason: "melted" })).toThrow(AuditEntryInvalid);
    expect(reset({ error_since: "yesterday" })).toThrow(AuditEntryInvalid);
  });

  it("refuses an unknown action", () => {
    expect(() =>
      checkEntry({ action: "site.updated" as AuditAction, target: { kind: "site" } }),
    ).toThrow(AuditEntryInvalid);
  });

  it("refuses a stage the action does not allow", () => {
    expect(() =>
      checkEntry({ action: "audit.chain.opened", stage: "requested", target: { kind: "tenant" } }),
    ).toThrow("Stage requested is not allowed");
  });

  it("refuses the wrong target kind, and a target ID that is not a UUID", () => {
    expect(() => checkEntry({ action: "audit.chain.opened", target: { kind: "site" } })).toThrow(
      "Target kind",
    );
    expect(() =>
      checkEntry({ action: "audit.chain.opened", target: { kind: "tenant", id: "x" } }),
    ).toThrow("not a UUID");
  });

  it("refuses details outside the declared shape", () => {
    expect(() =>
      checkEntry({
        action: "audit.chain.opened",
        target: { kind: "tenant" },
        details: { name: "Ana" },
      }),
    ).toThrow("Details do not match");
    expect(() =>
      checkEntry({
        action: "audit.chain.opened",
        target: { kind: "tenant" },
        details: { opened_seq: "x2" },
      }),
    ).toThrow("Details do not match");
  });

  it("refuses a reason longer than 500 characters, counting characters, not bytes", () => {
    const base = { action: "audit.chain.opened", target: { kind: "tenant" } } as const;
    expect(checkEntry({ ...base, reason: "č".repeat(500) }).reason).toHaveLength(500);
    expect(() => checkEntry({ ...base, reason: "č".repeat(501) })).toThrow("Reason is longer");
  });

  describe("with test actions", () => {
    afterEach(() => expect(isAuditAction("test.item.updated")).toBe(false));

    it("an outcome needs the requested row, and only an outcome may name one", async () => {
      await withTestActions(
        {
          "test.item.updated": {
            targetKind: "test_item",
            stages: ["requested", "succeeded", "failed"],
            details: Type.Object({ note: Type.Optional(Type.String()) }),
          },
        },
        () => {
          const action = "test.item.updated" as AuditAction;
          const target = { kind: "test_item" };
          expect(() => checkEntry({ action, stage: "succeeded", target })).toThrow(
            "needs the requested row",
          );
          expect(() =>
            checkEntry({ action, stage: "requested", correlatesSeq: 1n, target }),
          ).toThrow("Only an outcome");
          expect(
            checkEntry({ action, stage: "failed", correlatesSeq: 4n, target }).correlatesSeq,
          ).toBe(4n);
          expect(() =>
            checkEntry({
              action,
              stage: "requested",
              target,
              details: { note: "x".repeat(DETAILS_MAX_BYTES) },
            }),
          ).toThrow(`longer than ${DETAILS_MAX_BYTES} bytes`);
          return Promise.resolve();
        },
      );
    });
  });
});

describe("withTestActions", () => {
  it("is refused outside NODE_ENV=test", async () => {
    const previous = process.env["NODE_ENV"];
    process.env["NODE_ENV"] = "production";
    try {
      await expect(withTestActions({}, () => Promise.resolve())).rejects.toThrow("tests only");
    } finally {
      process.env["NODE_ENV"] = previous;
    }
  });
});
