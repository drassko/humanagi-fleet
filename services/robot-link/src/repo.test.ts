import { describe, expect, it, vi } from "vitest";
import type { CoreDb } from "@humanagi/db";
import { MOVES_FROM, Repo } from "./repo.js";

// Synthetic IDs (fixture policy: no physics involved).
const T = "00000000-0000-4000-8000-0000000000a1";
const R = "00000000-0000-4000-8000-0000000000b1";
const C = "c0000000-0000-4000-8000-000000000001";

function repo(rows: unknown[]) {
  const ctx: unknown[] = [];
  const params: unknown[][] = [];
  const audit = vi.fn();
  const core = {
    tx: vi.fn(async (c: unknown, fn: (q: unknown) => Promise<unknown>) => {
      ctx.push(c);
      // As runAuditedTx: an error from the handler rolls back and is rethrown.
      return fn({
        query: (_s: string, p: unknown[]) => (params.push(p), Promise.resolve(rows)),
        audit,
      });
    }),
  } as unknown as CoreDb;
  return { repo: new Repo(core), ctx, params, audit };
}

describe("MOVES_FROM", () => {
  it("lets a late answer move an expired command, and never moves back to queued", () => {
    expect(MOVES_FROM.accepted).toContain("expired");
    expect(MOVES_FROM.completed).toEqual(["queued", "accepted", "expired"]);
    expect(MOVES_FROM.expired).toEqual(["queued"]);
    for (const from of Object.values(MOVES_FROM)) {
      expect(from).not.toContain("completed");
      expect(from).not.toContain("rejected");
    }
  });
});

describe("Repo.move", () => {
  it("writes the outcome audit row correlated to the request, as the robot", async () => {
    const r = repo([{ requested_seq: "42", verb: "pause", ttl_ms: 10000, correlation_id: "req" }]);
    const also = vi.fn(() => Promise.resolve());
    const moved = await r.repo.move(
      {
        tenantId: T,
        robotId: R,
        commandId: C,
        to: "rejected",
        rejectReason: "not_allowed_in_state",
        answeredBy: R,
        requestId: "req",
      },
      also,
    );
    expect(moved).toEqual({ verb: "pause", correlationId: "req" });
    expect(r.ctx[0]).toMatchObject({ tenantId: T, actor: { kind: "robot", robotId: R } });
    expect(r.params[0]?.[5]).toEqual(["queued", "expired"]);
    expect(r.audit).toHaveBeenCalledWith({
      action: "robots.command.issued",
      stage: "rejected",
      correlatesSeq: 42n,
      target: { kind: "robot", id: R },
      details: {
        command_id: C,
        verb: "pause",
        ttl_ms: 10000,
        reject_reason: "not_allowed_in_state",
      },
    });
    expect(also).toHaveBeenCalledTimes(1);
  });

  it("rolls back and returns undefined for a duplicate answer; expiry acts as system", async () => {
    const r = repo([]);
    const also = vi.fn(() => Promise.resolve());
    const moved = await r.repo.move(
      { tenantId: T, robotId: R, commandId: C, to: "expired", requestId: "x" },
      also,
    );
    expect(moved).toBeUndefined();
    expect(r.audit).not.toHaveBeenCalled();
    expect(also).not.toHaveBeenCalled();
    expect(r.ctx[0]).toMatchObject({ actor: { kind: "system" } });
  });
});
