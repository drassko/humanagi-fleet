// Synthetic test data: POI ids and node numbers are made up (CLAUDE.md §5.2).
import { describe, expect, it } from "vitest";

import { History } from "../maps/editor/edit.js";
import {
  applyEdit,
  draftFields,
  emptyIntent,
  intentFromVersion,
  intentOf,
  moveEdit,
  requestFields,
  type Edit,
  type Intent,
} from "./intent.js";

const MAP = "4a000000-0000-4000-8000-000000000001";
const ctx = { currentMapId: MAP };

/** Stops a..f; `locks` marks locked rows, `via` gives via-points by row. */
function intent(
  locks: boolean[] = [],
  via: Record<number, number[]> = {},
  end: { locked?: boolean; via?: number[] } = {},
): Intent {
  return {
    ...emptyIntent(),
    robotModel: "GO2-W",
    startNode: 0,
    endNode: 0,
    stops: ["a", "b", "c", "d", "e", "f"].map((poiId, i) => ({
      poiId,
      locked: locks[i] ?? false,
      via: via[i] ?? [],
    })),
    endLocked: end.locked ?? false,
    endVia: end.via ?? [],
    viaMapId: MAP,
  };
}

const order = (i: Intent) => i.stops.map((s) => s.poiId).join("");
const locked = (i: Intent) =>
  i.stops
    .filter((s) => s.locked)
    .map((s) => s.poiId)
    .join("");
const apply = (i: Intent, e: Edit) => applyEdit(i, e, ctx);

describe("the lock rule (F-17b TP §9)", () => {
  // b, c, d form a chain (c and d locked); the leg into d has via-point 37.
  const chain = () => intent([false, false, true, true], { 3: [37] });

  it("unlocks the stop after a removed stop and clears its via-points", () => {
    const r = apply(intent([false, true], { 1: [9] }), { kind: "removeStop", index: 0 });
    expect(r.intent.stops[0]).toEqual({ poiId: "b", locked: false, via: [] });
    expect(r.notices).toEqual([{ kind: "leg_unlocked", stop: "b", removedVia: [9] }]);
    expect(r.planCleared).toBe(true);
  });

  it("splits a chain when a middle member is removed", () => {
    const r = apply(chain(), { kind: "removeStop", index: 2 });
    expect(order(r.intent)).toBe("abdef");
    expect(locked(r.intent)).toBe("");
    expect(r.notices).toEqual([{ kind: "leg_unlocked", stop: "d", removedVia: [37] }]);
  });

  it("unlocks the stop after an insert inside a chain", () => {
    const r = apply(chain(), { kind: "addStop", poiId: "x", at: 2 });
    expect(order(r.intent)).toBe("abxcdef");
    expect(locked(r.intent)).toBe("d");
    expect(r.notices).toEqual([{ kind: "leg_unlocked", stop: "c", removedVia: [] }]);
  });

  it("moving a middle member alone unlocks its own leg and the next member's", () => {
    const r = apply(chain(), { kind: "moveStop", from: 2, to: 5 });
    expect(order(r.intent)).toBe("abdefc");
    expect(r.notices.map((n) => n.kind === "leg_unlocked" && n.stop)).toEqual(["d", "c"]);
  });

  it("moving a free chain keeps every lock inside it", () => {
    const r = apply(chain(), { kind: "moveChain", head: 1, to: 2 });
    expect(order(r.intent)).toBe("aebcdf");
    expect(locked(r.intent)).toBe("cd");
    expect(r.intent.stops[4]?.via).toEqual([37]);
    expect(r.notices).toEqual([]);
  });

  it("move up on a chain head jumps the whole unit above, which may be a chain", () => {
    const two = intent([false, true, false, true]); // [a b] [c d]
    const e = moveEdit(two, 2, -1);
    expect(e).toEqual({ kind: "moveChain", head: 2, to: 0 });
    const r = apply(two, e as Edit);
    expect(order(r.intent)).toBe("cdabef");
    expect(locked(r.intent)).toBe("db");
    expect(r.notices).toEqual([]);
    expect(moveEdit(two, 0, 1)).toEqual({ kind: "moveChain", head: 0, to: 2 });
    expect(moveEdit(two, 4, 1)).toEqual({ kind: "moveStop", from: 4, to: 5 });
  });

  it("unlocks a start-tied head that moves away from the first row", () => {
    const tied = intent([true, true]); // [a b] tied to the start
    const r = apply(tied, { kind: "moveChain", head: 0, to: 2 });
    expect(order(r.intent)).toBe("cdabef");
    expect(locked(r.intent)).toBe("b");
    expect(r.notices).toEqual([{ kind: "leg_unlocked", stop: "a", removedVia: [] }]);
  });

  it("changing a dock unlocks the leg that touches it", () => {
    const first = apply(intent([true]), { kind: "setStart", node: 4 });
    expect(first.notices).toEqual([{ kind: "leg_unlocked", stop: "a", removedVia: [] }]);
    const end = apply(intent([], {}, { locked: true, via: [8] }), { kind: "setEnd", node: 9 });
    expect([end.intent.endLocked, end.intent.endVia]).toEqual([false, []]);
    expect(end.notices).toEqual([{ kind: "leg_unlocked", stop: "end", removedVia: [8] }]);
  });

  it("unlocks the end leg when the last row is removed", () => {
    const r = apply(intent([], {}, { locked: true }), { kind: "removeStop", index: 5 });
    expect(r.intent.endLocked).toBe(false);
    expect(r.notices).toEqual([{ kind: "leg_unlocked", stop: "end", removedVia: [] }]);
  });

  it("locks a leg when a via-point is added, and sets the via map", () => {
    const r = apply({ ...intent(), viaMapId: null }, { kind: "addVia", target: 2, nodeId: 12 });
    expect(r.intent.stops[2]).toEqual({ poiId: "c", locked: true, via: [12] });
    expect(r.intent.viaMapId).toBe(MAP);
    expect(r.planCleared).toBe(true);
    expect(r.notices).toEqual([]);
  });

  it("unlocking a leg clears its via-points; without via-points the plan stays", () => {
    const withVia = apply(chain(), { kind: "setLock", target: 3, on: false });
    expect(withVia.intent.stops[3]).toEqual({ poiId: "d", locked: false, via: [] });
    expect(withVia.planCleared).toBe(true);
    expect(withVia.notices).toEqual([{ kind: "leg_unlocked", stop: "d", removedVia: [37] }]);
    const plain = apply(chain(), { kind: "setLock", target: 2, on: false });
    expect(plain.planCleared).toBe(false);
    expect(plain.notices).toEqual([]);
  });

  it("a lock, like a via-point, records the map it was chosen on", () => {
    const r = apply({ ...intent(), viaMapId: null }, { kind: "setLock", target: 1, on: true });
    expect(r.intent.viaMapId).toBe(MAP);
  });

  it("removes a whole chain from any of its rows", () => {
    const r = apply(chain(), { kind: "removeChain", index: 3 });
    expect(order(r.intent)).toBe("aef");
    expect(r.planCleared).toBe(true);
    expect(r.notices).toEqual([]);
  });

  it("unlock all clears everything with one notice", () => {
    const r = apply(chain(), { kind: "unlockAll" });
    expect(locked(r.intent)).toBe("");
    expect(r.intent.stops.every((s) => s.via.length === 0)).toBe(true);
    expect(r.notices).toEqual([{ kind: "all_unlocked" }]);
  });

  it("accepting a plan takes the planned order and keeps a dropped chain whole after it", () => {
    const before = chain();
    const result = {
      stops: [
        { kind: "start" as const, poiId: null, nodeId: 0 },
        { kind: "poi" as const, poiId: "e", nodeId: 5, locked: false, via: [] },
        { kind: "poi" as const, poiId: "a", nodeId: 1, locked: false, via: [] },
        { kind: "end" as const, poiId: null, nodeId: 0, locked: false, via: [] },
      ],
      dropped: [
        { poiId: "b", reason: "chain_dropped" },
        { poiId: "c", reason: "chain_dropped" },
        { poiId: "d", reason: "chain_dropped" },
        { poiId: "f", reason: "unreachable_from_start" },
      ],
    };
    const r = apply(before, { kind: "acceptPlan", result });
    expect(order(r.intent)).toBe("eabcd");
    expect(locked(r.intent)).toBe("cd");
    expect(r.intent.stops[4]?.via).toEqual([37]);
    expect(r.notices).toEqual([]);
    expect(r.planCleared).toBe(false);
  });

  it("clears locks and via-points chosen on a replaced map", () => {
    const r = applyEdit(chain(), { kind: "syncMap" }, { currentMapId: "other" });
    expect(locked(r.intent)).toBe("");
    expect(r.intent.viaMapId).toBeNull();
    expect(r.notices).toEqual([{ kind: "map_replaced" }]);
    expect(applyEdit(chain(), { kind: "syncMap" }, ctx).notices).toEqual([]);
  });

  it("a robot model change keeps every lock", () => {
    const r = apply(chain(), { kind: "setRobotModel", code: "A2-W" });
    expect(locked(r.intent)).toBe("cd");
    expect(r.notices).toEqual([]);
  });

  it("undo through the history restores the exact intent and plan", () => {
    const plan = { planId: "p" };
    const history = new History<{ intent: Intent; plan: unknown }>({ intent: chain(), plan });
    const r = apply(history.current.intent, { kind: "removeStop", index: 2 });
    history.apply({ intent: r.intent, plan: null });
    expect(history.undo()).toEqual({ intent: chain(), plan });
  });
});

describe("the intent mapping (F-17b TP §2)", () => {
  it("defaults an older draft's fields and writes them back", () => {
    const doc = {
      robotModel: "GO2-W",
      startNode: 0,
      endNode: 0,
      stops: [{ poiId: "a" }],
      plan: null,
      legs: { versionNumber: null, items: [] },
    };
    const i = intentOf(doc);
    expect(i).toMatchObject({ endLocked: false, endVia: [], viaMapId: null });
    expect(draftFields(i).stops).toEqual([{ poiId: "a", locked: false, via: [] }]);
  });

  it("builds the request's stops and end", () => {
    const i = intent([false, true], { 1: [7] }, { locked: true, via: [9] });
    const req = requestFields(i);
    expect(req.stops.slice(0, 2)).toEqual([{ poiId: "a" }, { poiId: "b", locked: true, via: [7] }]);
    expect(req.end).toEqual({ nodeId: 0, locked: true, via: [9] });
    expect(req.start).toEqual({ nodeId: 0 });
  });

  it("reopens a version's locks only on the same Map", () => {
    const v = {
      robotModel: "GO2-W",
      startNode: 0,
      endNode: 0,
      stops: [{ poiId: "a", locked: true, via: [3] }],
      endLocked: true,
      endVia: [4],
      mapId: MAP,
    };
    expect(intentFromVersion(v, MAP)).toMatchObject({
      stops: [{ poiId: "a", locked: true, via: [3] }],
      endLocked: true,
      viaMapId: MAP,
    });
    expect(intentFromVersion(v, "other")).toMatchObject({
      stops: [{ poiId: "a", locked: false, via: [] }],
      endLocked: false,
      endVia: [],
      viaMapId: null,
    });
  });
});
