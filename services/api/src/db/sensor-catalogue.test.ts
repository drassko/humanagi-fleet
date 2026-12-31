// Synthetic test data (CLAUDE.md §5.2): a descriptor shaped like the A2-W kit's (values from
// packages/sensor-schema/descriptors/humanagi.a2w-inspection-kit.yaml), and made-up catalogue rows.
/**
 * The sensor platform types the POI checks read (F-15b plan item 12; TP §4, §8): the gimbal
 * pick, mount and limit confirmation from `unconfirmed`, held types plus the extra ones a
 * draft names.
 */
import { parseDescriptor, type Descriptor, type SensorPlatformType } from "@humanagi/sensor-schema";
import { LAUNCH_DESCRIPTORS_DIR, loadDescriptorDir } from "@humanagi/sensor-schema/node";
import { A2W_KIT } from "@humanagi/shared/maps/editor/fixtures";
import { describe, expect, it } from "vitest";
import type { Query } from "./index.js";
import { platformTypeView, sensorPlatformTypes } from "./sensor-catalogue.js";

/** The launch descriptors (real, from packages/sensor-schema/descriptors/), keyed `id@major`. */
async function launchCatalogue(): Promise<Map<string, { version: string; body: Descriptor }>> {
  const out = new Map<string, { version: string; body: Descriptor }>();
  for (const { text } of await loadDescriptorDir(LAUNCH_DESCRIPTORS_DIR)) {
    const body = parseDescriptor(text) as Descriptor;
    out.set(`${body.id}@${body.version.split(".")[0] ?? "0"}`, { version: body.version, body });
  }
  return out;
}

const KIT: SensorPlatformType = {
  kind: "SensorPlatformType",
  id: "humanagi.a2w-inspection-kit",
  version: "1.0",
  vendor: "HumanAGI",
  model: "A2-W inspection kit",
  unconfirmed: ["/slots/0/mount"],
  source: [],
  robotModels: ["A2-W"],
  actuators: [
    {
      id: "iqr.ptu-2",
      vendor: "IQR",
      model: "PTU-2",
      axes: { pan: { minDeg: -60, maxDeg: 60 }, tilt: { minDeg: -60, maxDeg: 60 } },
      speedDegS: { min: 0, max: 30 },
      positionToleranceDeg: 1.5,
    },
  ],
  slots: [
    {
      slot: "thermal",
      sensorType: { id: "optris.pi-thermal", major: 1 },
      mount: { parent: null, pose: null },
    },
    {
      slot: "visual",
      sensorType: { id: "luxonis.oak-camera", major: 1 },
      mount: { parent: "iqr.ptu-2", pose: null },
    },
  ],
} as unknown as SensorPlatformType;

describe("platformTypeView", () => {
  it("takes the first pan-tilt actuator as the gimbal, and confirmation from unconfirmed", () => {
    const view = platformTypeView(
      { ...KIT, unconfirmed: [...KIT.unconfirmed, "/actuators/0/axes/tilt"] },
      1,
      true,
      new Map(),
    );
    expect(view.gimbal).toEqual({
      id: "iqr.ptu-2",
      pan: { minDeg: -60, maxDeg: 60, confirmed: true },
      tilt: { minDeg: -60, maxDeg: 60, confirmed: false },
    });
    expect(view.slots).toEqual([
      { slot: "thermal", mountParent: null, mountConfirmed: false, sensorType: null, action: null },
      {
        slot: "visual",
        mountParent: "iqr.ptu-2",
        mountConfirmed: true,
        sensorType: null,
        action: null,
      },
    ]);
    expect(view).toMatchObject({
      id: KIT.id,
      major: 1,
      version: "1.0",
      held: true,
      robotModels: ["A2-W"],
    });
  });

  it("has no gimbal without a pan-tilt actuator", () => {
    expect(platformTypeView({ ...KIT, actuators: [] }, 1, false, new Map()).gimbal).toBeNull();
  });
});

describe("platformTypeView with sensor types (F-15d TP §4, §6)", () => {
  it("serves the real launch kit exactly as the shared A2W_KIT fixture", async () => {
    const catalogue = await launchCatalogue();
    const kit = catalogue.get("humanagi.a2w-inspection-kit@1")?.body as SensorPlatformType;
    expect(platformTypeView(kit, 1, true, catalogue)).toEqual(A2W_KIT);
  });

  it("marks the camera region unconfirmed, keeps the thermal range out, names a nameless sensor", async () => {
    const catalogue = await launchCatalogue();
    const kit = catalogue.get("humanagi.a2w-inspection-kit@1")?.body as SensorPlatformType;
    const slots = new Map(platformTypeView(kit, 1, true, catalogue).slots.map((s) => [s.slot, s]));
    expect(slots.get("visual")?.action?.params["roi"]?.confirmed).toBe(false);
    expect(slots.get("thermal")?.action?.params).not.toHaveProperty("thermal_range");
    expect(slots.get("thermal")?.action?.runLevel).toEqual(["thermal_range"]);
    expect(slots.get("ultrasonic")?.sensorType?.name).toBe("Ultrasonic");
    expect(slots.get("acoustic")?.action).toEqual({
      id: "leak_detection",
      params: {},
      runLevel: [],
    });
  });

  it("gives a slot whose sensor type is missing no sensor type and no action", () => {
    const view = platformTypeView(KIT, 1, true, new Map());
    expect(view.slots.every((s) => s.sensorType === null && s.action === null)).toBe(true);
  });
});

describe("sensorPlatformTypes", () => {
  it("returns held types and the extra ones named, marking which are held", async () => {
    const calls: string[] = [];
    const q = {
      query: (sql: string, params?: unknown[]) => {
        calls.push(sql);
        if (sql.includes("sensor_platform_assignments"))
          return Promise.resolve([{ id: KIT.id, major: 1 }]);
        const ids = (params?.[0] ?? []) as string[];
        // F-15d: the second catalogue call asks for the slots' sensor types.
        if (ids.includes("optris.pi-thermal")) return Promise.resolve([]);
        return Promise.resolve([
          { id: KIT.id, major: 1, version: "1.0", body: KIT },
          {
            id: "acme.old-kit",
            major: 2,
            version: "2.3",
            body: { ...KIT, id: "acme.old-kit", version: "2.3" },
          },
        ]);
      },
    } as unknown as Query;
    const types = await sensorPlatformTypes(q, [{ id: "acme.old-kit", major: 2 }]);
    expect(types.map((t) => [t.id, t.major, t.held])).toEqual([
      ["acme.old-kit", 2, false],
      [KIT.id, 1, true],
    ]);
    expect(calls).toHaveLength(3);
  });
});
