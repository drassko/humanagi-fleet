// The editor's pure edits (F-15a plan items 12 and 18) on site C's real graph.
import { describe, expect, it } from "vitest";
import {
  addNode,
  connect,
  deleteNode,
  disconnect,
  EditRefused,
  History,
  levelFacing,
  moveNode,
  setDock,
} from "./edit.js";
import { siteDocument } from "./test-support.js";

const base = siteDocument("site-c");

describe("edits", () => {
  it("node 0 can't be deleted, and moves only when confirmed", () => {
    expect(() => deleteNode(base, 0)).toThrow(EditRefused);
    expect(() => moveNode(base, 0, { x: 1, y: 1, z: 0 })).toThrow(EditRefused);
    expect(moveNode(base, 0, { x: 1, y: 1, z: 0 }, { confirmed: true }).nodes[0]).toMatchObject({
      x: 1,
      y: 1,
    });
  });

  it("leave their input unchanged", () => {
    const before = JSON.stringify(base);
    setDock(deleteNode(connect(base, 0, 5), 7), 4, true);
    expect(JSON.stringify(base)).toBe(before);
  });

  it("deleting a node removes its edges; new nodes take the allocator's id, face level and are platform-placed", () => {
    const without = deleteNode(base, 4);
    expect(without.edges.some((e) => e.a === 4 || e.b === 4)).toBe(false);
    const { doc, id } = addNode(base, () => 1234, { x: 1, y: 2, z: 0.4, heading: Math.PI / 2 });
    expect(id).toBe(1234);
    expect(doc.nodes.find((n) => n.id === 1234)).toMatchObject({
      zSource: "ground_index",
      ...levelFacing(Math.PI / 2),
    });
    expect(() => addNode(base, () => 0, { x: 0, y: 0, z: 0 })).toThrow(EditRefused);
    expect(() => connect(base, 0, 1)).toThrow(EditRefused);
    expect(() => disconnect(base, 0, 5)).toThrow(EditRefused);
  });

  it("undo returns the previous snapshot, redo the next", () => {
    const history = new History(base);
    const one = history.apply(setDock(base, 4, true));
    history.apply(deleteNode(one, 7));
    expect(history.undo()).toBe(one);
    expect(history.undo()).toBe(base);
    expect(history.undo()).toBe(base);
    expect(history.redo()).toBe(one);
  });

  it("keeps snapshots of any type, drops the oldest past 200, and resets (F-17b)", () => {
    const history = new History<number>(0);
    for (let i = 1; i <= 205; i += 1) history.apply(i);
    let undone = 0;
    while (history.canUndo) {
      history.undo();
      undone += 1;
    }
    expect(undone).toBe(200);
    expect(history.current).toBe(5);
    history.apply(99);
    expect(history.canRedo).toBe(false);
    history.reset(7);
    expect([history.current, history.canUndo, history.canRedo]).toEqual([7, false, false]);
  });
});
