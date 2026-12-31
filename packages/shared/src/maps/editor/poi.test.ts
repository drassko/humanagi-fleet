// Synthetic test data (CLAUDE.md §5.2): POIs and aims layered on the real reduced sites A and C.
/**
 * Points of interest (F-15b plan item 7; TP §3–§6): every rule of TP §4 with its id and
 * message, the candidates, the rays, the edits, comparison and the robot-review conflicts.
 */
import { describe, expect, it } from "vitest";
import type { AimStep, DocPoi, MapDocument } from "./document.js";
import { upgradeDocument } from "./document.js";
import { EditRefused, deleteNode, moveNode } from "./edit.js";
import { compare, threeWay } from "./compare.js";
import {
  capturePans,
  makePoi,
  movePoi,
  nodeYaw,
  poiCandidates,
  poiFindings,
  rayBearing,
  renamePoi,
  setAim,
  type SensorPlatformTypeView,
} from "./poi.js";
import { validate } from "./validate.js";
import { A2W_KIT, siteDocument, sitePois, siteWithLayers } from "./test-support.js";

const KIT = { id: A2W_KIT.id, major: 1 };
const withPois = (site: "site-a" | "site-c"): MapDocument => ({
  ...siteWithLayers(site),
  pois: sitePois(site),
});
const rules = (doc: MapDocument, base: MapDocument | null = null, types = [A2W_KIT]) =>
  poiFindings(doc, base, types).map((f) => `${f.rule} ${f.id} ${f.severity}`);
const aimed = (doc: MapDocument, steps: AimStep[], type: SensorPlatformTypeView = A2W_KIT) => {
  const poi = doc.pois[0];
  if (poi === undefined) throw new Error("no POI");
  // Only the first POI, so the others' aims don't add findings.
  return setAim({ ...doc, pois: [poi] }, poi.id, { id: type.id, major: type.major }, steps);
};

describe("POI rules (TP §4)", () => {
  it("site C's synthetic POIs: no aim warns, gimbal steps warn on the unconfirmed mounts", () => {
    const doc = withPois("site-c");
    const [pump, valve, kiln] = doc.pois;
    expect(rules(doc).sort()).toEqual(
      [
        `aim_gimbal_mount poi:${pump?.id}:1 warning`,
        `aim_gimbal_mount poi:${pump?.id}:2 warning`,
        `poi_no_aim poi:${kiln?.id} warning`,
      ].sort(),
    );
    expect(valve?.aim[0]?.bodyPitchDeg).toBe(15);
  });

  it("the gimbal limit is inclusive at ±60° and blocks beyond; an unconfirmed limit warns", () => {
    const doc = withPois("site-c");
    const at = (pan: number, tilt = 0, type = A2W_KIT) =>
      poiFindings(
        aimed(doc, [{ gimbal: { panDeg: pan, tiltDeg: tilt }, capture: [] }], type),
        null,
        [type],
      ).filter((f) => f.rule === "aim_gimbal_limit");
    expect(at(60)).toEqual([]);
    expect(at(-60, 60)).toEqual([]);
    const over = at(60.1);
    expect(over.map((f) => [f.severity, f.detail])).toEqual([
      ["blocks", "Pan 60.1° is outside the gimbal's -60° to 60°"],
    ]);
    const loose: SensorPlatformTypeView = {
      ...A2W_KIT,
      gimbal: {
        id: "iqr.ptu-2",
        pan: { minDeg: -60, maxDeg: 60, confirmed: false },
        tilt: { minDeg: -60, maxDeg: 60, confirmed: true },
      },
    };
    expect(at(70, 0, loose).map((f) => f.severity)).toEqual(["warning"]);
  });

  it("a confirmed mount on the gimbal clears the mount warning", () => {
    const doc = withPois("site-c");
    const sure: SensorPlatformTypeView = {
      ...A2W_KIT,
      slots: A2W_KIT.slots.map((s) => ({ ...s, mountParent: "iqr.ptu-2", mountConfirmed: true })),
    };
    expect(rules(doc, null, [sure]).some((r) => r.startsWith("aim_gimbal_mount"))).toBe(false);
  });

  it("body pitch: 0° to 34.4° nose-down passes, beyond warns, an unknown model warns", () => {
    const doc = withPois("site-c");
    const pitch = (deg: number, type = A2W_KIT) =>
      poiFindings(aimed(doc, [{ bodyPitchDeg: deg, capture: ["acoustic"] }], type), null, [type])
        .filter((f) => f.rule === "aim_body_pitch")
        .map((f) => f.detail);
    expect(pitch(0)).toEqual([]);
    expect(pitch(34.4)).toEqual([]);
    expect(pitch(34.5)).toEqual([
      "Body pitch 34.5° is outside 0° to 34.4° nose-down (unconfirmed)",
    ]);
    expect(pitch(-1)).toHaveLength(1);
    expect(pitch(10, { ...A2W_KIT, robotModels: ["X-9"] })).toEqual([
      "No known body pitch range for X-9",
    ]);
  });

  it("an unknown slot and a gimbal on a kit without one block", () => {
    const doc = withPois("site-c");
    expect(
      poiFindings(aimed(doc, [{ capture: ["lidar"] }]), null, [A2W_KIT]).map((f) => [
        f.rule,
        f.detail,
      ]),
    ).toEqual([["aim_slot_unknown", "Step 1 captures with 'lidar', which this kit doesn't have"]]);
    const bare = { ...A2W_KIT, gimbal: null };
    expect(
      poiFindings(
        aimed(doc, [{ gimbal: { panDeg: 0, tiltDeg: 0 }, capture: ["thermal"] }], bare),
        null,
        [bare],
      ).map((f) => f.rule),
    ).toEqual(["aim_no_gimbal"]);
  });

  it("a repeated name blocks on every POI with it; a POI on an island blocks", () => {
    const doc = withPois("site-c");
    const [a, b] = doc.pois;
    const twin = renamePoi(doc, b?.id ?? "", a?.name.toUpperCase() ?? "");
    expect(rules(twin).filter((r) => r.startsWith("poi_name_repeated"))).toHaveLength(2);
    const site = withPois("site-a");
    const isolated = site.nodes.find((n) => !site.edges.some((e) => e.a === n.id || e.b === n.id));
    if (isolated === undefined) throw new Error("site A has isolated nodes");
    const stranded = { ...site, pois: [{ ...site.pois[0]!, nodeId: isolated.id }] };
    expect(rules(stranded)).toContain(`poi_unreachable poi:${site.pois[0]!.id} blocks`);
  });

  it("a node moved or turned against the base warns past 0.5 m or 10°, and only with a base", () => {
    const base = withPois("site-c");
    const pump = base.pois[0]!;
    const n = base.nodes.find((x) => x.id === pump.nodeId)!;
    const shifted = (dx: number) => moveNode(base, n.id, { x: n.x + dx, y: n.y, z: n.z });
    const turned = (deg: number) => {
      const yaw = nodeYaw(n) + (deg * Math.PI) / 180;
      return {
        ...base,
        nodes: base.nodes.map((x) =>
          x.id === n.id ? { ...x, qW: Math.cos(yaw / 2), qX: 0, qY: 0, qZ: Math.sin(yaw / 2) } : x,
        ),
      };
    };
    const pose = (doc: MapDocument, b: MapDocument | null) =>
      rules(doc, b).filter((r) => r.startsWith("poi_node_pose_changed"));
    const flat = turned(0);
    expect(pose(shifted(0.49), base)).toEqual([]);
    expect(pose(shifted(0.51), base)).toHaveLength(1);
    expect(pose(turned(9.9), flat)).toEqual([]);
    expect(pose(turned(10.1), flat)).toHaveLength(1);
    expect(pose(shifted(2), null)).toEqual([]);
  });

  it("validate adds the POI rules only when the kits are given", () => {
    const doc = withPois("site-c");
    expect(validate(doc).some((f) => f.rule.startsWith("poi") || f.rule.startsWith("aim"))).toBe(
      false,
    );
    expect(validate(doc, { types: [A2W_KIT] }).some((f) => f.rule === "poi_no_aim")).toBe(true);
  });
});

describe("candidates, rays and edits (TP §3, §5)", () => {
  it("candidates are named nodes without a POI, node 0 and docks excluded, islands marked", () => {
    const c = poiCandidates(siteWithLayers("site-c"));
    expect(c.map((x) => x.nodeId)).toEqual([6, 9, 10, 17, 20, 24, 35, 36, 37]);
    expect(c.every((x) => x.reachable)).toBe(true);
    const taken = poiCandidates(withPois("site-c")).map((x) => x.nodeId);
    expect(taken).not.toContain(6);
    const a = poiCandidates(siteDocument("site-a"));
    expect(a.some((x) => x.nodeId === 0)).toBe(false);
  });

  it("rays turn clockwise with pan, and each capture step uses the pan in force", () => {
    expect(rayBearing(0, 90)).toBeCloseTo(-Math.PI / 2);
    expect(
      capturePans([
        { gimbal: { panDeg: -20, tiltDeg: 0 }, capture: [] },
        { capture: ["thermal"] },
        { gimbal: { panDeg: 10, tiltDeg: 5 }, capture: ["visual"] },
      ]),
    ).toEqual([
      { step: 2, panDeg: -20 },
      { step: 3, panDeg: 10 },
    ]);
  });

  it("edits refuse an island node, an occupied node and an aim without a kit", () => {
    const doc = withPois("site-c");
    const id = "7a000000-0000-4000-8000-0000000000aa";
    const made = makePoi(doc, 10, id);
    expect(made.pois.at(-1)?.tasks).toEqual({});
    expect(made.pois.find((p) => p.id === id)).toMatchObject({ nodeId: 10, name: "asset-03" });
    expect(() => makePoi(doc, 6, id)).toThrow(EditRefused);
    expect(() => movePoi(made, id, 6)).toThrow(/already has POI/);
    expect(() => setAim(made, id, null, [{ capture: ["thermal"] }])).toThrow(/kit/);
    expect(setAim(made, id, KIT, []).pois.find((p) => p.id === id)?.sensorPlatformType).toBeNull();
    expect(() => deleteNode(doc, 6)).toThrow("Move or delete POI Pump P-101 first");
    const site = siteDocument("site-a");
    const lone = site.nodes.find((n) => !site.edges.some((e) => e.a === n.id || e.b === n.id))!;
    expect(() => makePoi(upgradeDocument(site), lone.id, id)).toThrow(/reachable/);
    expect(makePoi(doc, 2, id).pois.at(-1)?.name).toBe("Node 2");
  });
});

describe("comparison and robot reviews (TP §6)", () => {
  it("compare reports POI changes, and none in robotFields mode", () => {
    const base = withPois("site-c");
    const [pump, , kiln] = base.pois;
    let next = renamePoi(base, pump!.id, "Pump P-102");
    next = movePoi(next, kiln!.id, 10);
    next = makePoi(next, 17, "7a000000-0000-4000-8000-0000000000bb");
    const kinds = compare(base, next)
      .filter((c) => c.key.startsWith("poi:"))
      .map((c) => `${c.key.slice(4, 12)} ${c.kind}`);
    expect(kinds).toHaveLength(3);
    expect(kinds).toContain(`${pump!.id.slice(0, 8)} changed`);
    expect(kinds).toContain(`${kiln!.id.slice(0, 8)} moved`);
    expect(
      compare(base, { ...next, pois: [] }, { robotFields: true }).some((c) =>
        c.key.startsWith("poi:"),
      ),
    ).toBe(false);
  });

  it("a robot deleting or moving a POI's node is a conflict", () => {
    const base = withPois("site-c");
    const robotBase = { ...base, pois: [] };
    const n6 = base.nodes.find((n) => n.id === 6)!;
    const deleted = {
      ...robotBase,
      nodes: robotBase.nodes.filter((n) => n.id !== 6),
      edges: robotBase.edges.filter((e) => e.a !== 6 && e.b !== 6),
    };
    const moved = {
      ...robotBase,
      nodes: robotBase.nodes.map((n) => (n.id === 6 ? { ...n, x: n6.x + 0.8 } : n)),
    };
    const nudged = {
      ...robotBase,
      nodes: robotBase.nodes.map((n) => (n.id === 6 ? { ...n, x: n6.x + 0.3 } : n)),
    };
    const o = { window: null, publishedIds: new Set<number>() };
    expect(threeWay(base, base, deleted, o).conflicts.map((c) => c.reason)).toEqual([
      "poi_node_deleted",
    ]);
    expect(threeWay(base, base, moved, o).conflicts.map((c) => c.reason)).toEqual([
      "poi_node_moved",
    ]);
    expect(threeWay(base, base, nudged, o).conflicts).toEqual([]);
  });

  it("a document stored before F-15b upgrades with no POIs", () => {
    const old: Partial<MapDocument> = { ...withPois("site-c") };
    delete old.pois;
    expect(upgradeDocument(old as Omit<MapDocument, "pois">).pois).toEqual([]);
  });

  it("a document stored before F-15d gets empty capture settings on every POI", () => {
    const doc = withPois("site-c");
    const old = {
      ...doc,
      pois: doc.pois.map((p) => {
        const copy: Partial<DocPoi> = { ...p };
        delete copy.tasks;
        return copy as Omit<DocPoi, "tasks">;
      }),
    };
    const upgraded = upgradeDocument(old);
    expect(upgraded.pois.map((p) => p.tasks)).toEqual(doc.pois.map(() => ({})));
    expect(upgradeDocument(doc)).toBe(doc);
  });
});
