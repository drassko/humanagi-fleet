// Synthetic test data (CLAUDE.md §5.2): a descriptor shaped like the A2-W kit's (values from
// packages/sensor-schema/descriptors/humanagi.a2w-inspection-kit.yaml), and made-up catalogue rows.
/**
 * The sensor platform types the POI checks read (F-15b plan item 12; TP §4, §8): the gimbal
 * pick, mount and limit confirmation from `unconfirmed`, held types plus the extra ones a
 * draft names.
 */
import type { SensorPlatformType } from "@humanagi/sensor-schema";
import { describe, expect, it } from "vitest";
import type { Query } from "./index.js";
import { platformTypeView, sensorPlatformTypes } from "./sensor-catalogue.js";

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
    );
    expect(view.gimbal).toEqual({
      id: "iqr.ptu-2",
      pan: { minDeg: -60, maxDeg: 60, confirmed: true },
      tilt: { minDeg: -60, maxDeg: 60, confirmed: false },
    });
    expect(view.slots).toEqual([
      { slot: "thermal", mountParent: null, mountConfirmed: false },
      { slot: "visual", mountParent: "iqr.ptu-2", mountConfirmed: true },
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
    expect(platformTypeView({ ...KIT, actuators: [] }, 1, false).gimbal).toBeNull();
  });
});

describe("sensorPlatformTypes", () => {
  it("returns held types and the extra ones named, marking which are held", async () => {
    const calls: string[] = [];
    const q = {
      query: (sql: string) => {
        calls.push(sql);
        if (sql.includes("sensor_platform_assignments"))
          return Promise.resolve([{ id: KIT.id, major: 1 }]);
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
    expect(calls).toHaveLength(2);
  });
});
