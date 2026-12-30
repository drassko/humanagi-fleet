// Synthetic test data: none; the site A tables are the committed parity fixture built from
// the reduced sample map in packages/shared/fixtures/maps (its SOURCE.md records the source).
/**
 * F-17b joined legs (TP §3): a leg through via-points is the joined least-cost
 * pieces, its anchors and time worked out over the whole list; a U-turn at a
 * dead end becomes an anchor; an unreachable via-point gives an empty leg.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { anchorsOf, decodeTables, joinedPath, legOf, legVia, type Tables } from "./route-tables.js";

const FIXTURES = new URL("../../../../packages/shared/fixtures/routes/", import.meta.url);
const tables = decodeTables(readFileSync(new URL("tables-site-a.bin", FIXTURES))) as Tables;
const reach = tables.nodeIds.filter(
  (n) => n !== 0 && legOf(tables, 0, n).nodes.length > 0 && legOf(tables, n, 0).nodes.length > 0,
);

describe("legVia (F-17b TP §3)", () => {
  it("joins the least-cost pieces through one and three via-points", () => {
    const [a, b, v1, v2, v3] = [reach[1], reach[9], reach[4], reach[14], reach[20]] as [
      number,
      number,
      number,
      number,
      number,
    ];
    for (const via of [[v1], [v1, v2, v3]]) {
      const leg = legVia(tables, a, via, b);
      const ends = [a, ...via, b];
      const pieces = [a];
      for (let k = 0; k + 1 < ends.length; k += 1) {
        pieces.push(...legOf(tables, ends[k] as number, ends[k + 1] as number).nodes.slice(1));
      }
      expect(leg.nodes).toEqual(pieces);
      expect(leg.anchors).toEqual(anchorsOf(tables, leg.nodes));
      const travel = leg.hops.reduce((sum, h) => sum + h.timeS, 0);
      expect(leg.timeS).toBeCloseTo(travel + tables.navigateOverheadS * leg.anchors.length, 2);
    }
  });

  it("is legOf without via-points", () => {
    const [a, b] = [reach[2], reach[7]] as [number, number];
    expect(legVia(tables, a, [], b)).toEqual(legOf(tables, a, b));
  });

  it("turns at a dead-end via-point and makes the turn an anchor", () => {
    const n = tables.nodeIds.length;
    const out = (id: number) => {
      const i = tables.index.get(id) as number;
      return tables.nodeIds.filter((_, j) => tables.arcs.has(i * n + j)).length;
    };
    const dead = reach.find((id) => out(id) === 1) as number;
    const a = reach.find((id) => id !== dead) as number;
    const leg = legVia(tables, a, [dead], a);
    expect(leg.nodes).toContain(dead);
    expect(leg.anchors).toContain(dead);
  });

  it("is empty when a via-point cannot be reached", () => {
    const lonely = tables.nodeIds.find((id) => id !== 0 && legOf(tables, 0, id).nodes.length === 0);
    expect(lonely).toBeDefined();
    const leg = legVia(tables, reach[0] as number, [lonely as number], reach[1] as number);
    expect(leg.nodes).toEqual([]);
    expect(leg.reason).toBe("unreachable");
    expect(joinedPath(tables, reach[0] as number, [lonely as number], reach[1] as number)).toEqual(
      [],
    );
  });
});
