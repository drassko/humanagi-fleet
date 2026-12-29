// Synthetic test data (CLAUDE.md §5.2): made-up draft rows and person ids.
/**
 * The shared draft lease (F-17a TP §4; plan item 1): the holder checks and the
 * take-over checks run in the order the map editor used before the extraction.
 */
import type { Grant } from "@humanagi/shared/access";
import { describe, expect, it, vi } from "vitest";
import { ProblemError } from "../plugins/problem.js";
import type { Query } from "./audited-tx.js";
import { requireHolder, takeOver, type LeaseRow, type LeaseSpec } from "./draft-lease.js";

const ME = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const SITE = "33333333-3333-4333-8333-333333333333";
const KEY = "44444444-4444-4444-8444-444444444444";

function row(over: Partial<LeaseRow> = {}): LeaseRow {
  return {
    holder_id: ME,
    holder_name: "Me",
    fencing: 3,
    lease_expires_at: new Date(Date.now() + 60_000),
    lease_live: true,
    state: "editing",
    ...over,
  };
}

function spec(current: LeaseRow | null, calls: string[] = []): LeaseSpec<LeaseRow> {
  return {
    table: "app.x_drafts",
    keyColumn: "x_id",
    takeFunction: "app.x_draft_take",
    takenOverAction: "maps.draft.taken_over",
    targetKind: "map",
    readRow: () => {
      calls.push("read");
      return Promise.resolve(current);
    },
    closedProblem: { slug: "map-not-current", detail: "closed" },
    blockedStates: ["publishing"],
    requireCurrent: () => {
      calls.push("current");
      return Promise.resolve();
    },
    notFoundDetail: "none",
    auditDetails: (r, { siteId, fencing }) => ({
      site_id: siteId,
      previous_holder_id: r.holder_id,
      fencing,
    }),
  };
}

function fakeQuery(): Query & { audits: unknown[] } {
  const audits: unknown[] = [];
  return {
    audits,
    query: vi.fn(() => Promise.resolve([{ f: 4 }])),
    audit: (e: unknown) => {
      audits.push(e);
      return { seq: 0n };
    },
  } as unknown as Query & { audits: unknown[] };
}

const slugOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return (e as ProblemError).slug;
  }
  return "none";
};

const admin: Grant[] = [{ role: "tenant_admin", siteId: null } as unknown as Grant];
const manager: Grant[] = [{ role: "site_manager", siteId: SITE } as unknown as Grant];

describe("requireHolder", () => {
  it("checks missing, closed, fencing and lease, in that order", () => {
    const s = spec(null);
    expect(slugOf(() => requireHolder(s, null, ME, 3))).toBe("not-found");
    expect(slugOf(() => requireHolder(s, row({ state: "closed", fencing: 9 }), ME, 3))).toBe(
      "map-not-current",
    );
    expect(slugOf(() => requireHolder(s, row({ fencing: 9, lease_live: false }), ME, 3))).toBe(
      "draft-taken-over",
    );
    expect(slugOf(() => requireHolder(s, row({ lease_live: false }), ME, 3))).toBe(
      "lease-required",
    );
    expect(slugOf(() => requireHolder(s, row({ holder_id: OTHER }), ME, 3))).toBe("lease-required");
    expect(requireHolder(s, row(), ME, 3).fencing).toBe(3);
  });
});

describe("takeOver", () => {
  it("runs the current check before reading the row", async () => {
    const calls: string[] = [];
    await takeOver(spec(row(), calls), fakeQuery(), SITE, KEY, ME, manager);
    expect(calls[0]).toBe("current");
  });

  it("refuses a missing draft, then a blocked state", async () => {
    await expect(takeOver(spec(null), fakeQuery(), SITE, KEY, ME, admin)).rejects.toMatchObject({
      slug: "not-found",
    });
    await expect(
      takeOver(spec(row({ state: "publishing" })), fakeQuery(), SITE, KEY, ME, admin),
    ).rejects.toMatchObject({ slug: "draft-publishing" });
  });

  it("refuses a site manager against someone else's live lease", async () => {
    await expect(
      takeOver(spec(row({ holder_id: OTHER })), fakeQuery(), SITE, KEY, ME, manager),
    ).rejects.toMatchObject({ slug: "forbidden" });
  });

  it("lets a tenant admin take a live lease, with the fencing number in the audit", async () => {
    const q = fakeQuery();
    const out = await takeOver(spec(row({ holder_id: OTHER })), q, SITE, KEY, ME, admin);
    expect(out.fencing).toBe(4);
    expect(q.audits).toEqual([
      {
        action: "maps.draft.taken_over",
        target: { kind: "map", id: KEY },
        details: { site_id: SITE, previous_holder_id: OTHER, fencing: 4 },
      },
    ]);
  });

  it("lets anyone take a lapsed lease", async () => {
    const out = await takeOver(
      spec(row({ holder_id: OTHER, lease_live: false })),
      fakeQuery(),
      SITE,
      KEY,
      ME,
      manager,
    );
    expect(out.fencing).toBe(4);
  });
});
