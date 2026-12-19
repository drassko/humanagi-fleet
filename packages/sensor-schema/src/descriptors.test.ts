import { describe, expect, it } from "vitest";
import { planImport } from "./compat.js";
import { LAUNCH_DESCRIPTORS_DIR, loadDescriptorDir } from "./node.js";
import { parseDescriptor } from "./parse.js";
import type { Descriptor, SensorType } from "./types.js";
import { validateDescriptor } from "./validate.js";

async function launch(): Promise<Descriptor[]> {
  return (await loadDescriptorDir(LAUNCH_DESCRIPTORS_DIR)).map(
    ({ text }) => parseDescriptor(text) as Descriptor,
  );
}

describe("launch descriptors", () => {
  it("are five, and each validates with no errors", async () => {
    const all = await launch();
    expect(all.map((d) => d.id).sort()).toEqual([
      "generic.ultrasonic-microphone",
      "humanagi.a2w-inspection-kit",
      "luxonis.oak-camera",
      "optris.pi-thermal",
      "sorama.l642v-plus",
    ]);
    for (const d of all) expect(validateDescriptor(d).errors, d.id).toEqual([]);
  });

  it("import together as a release, with nothing refused", async () => {
    const plan = await planImport([], await launch(), "release");
    expect(plan.refused).toEqual([]);
    expect(plan.store).toHaveLength(5);
  });

  it("hold the thermal camera's values from the inputs", async () => {
    const thermal = (await launch()).find((d) => d.id === "optris.pi-thermal") as SensorType;
    const scalar = (id: string) => ({
      id,
      dataKind: "scalar",
      unit: "degC",
      thresholdable: true,
      cardinality: { min: 1, max: 1 },
      viewer: "value",
    });
    // Every value of §3 (docs/inputs/sensors/SOURCE.md:27 and :46): ranges, boot range,
    // radiometry defaults and clamping, burst. `source` is checked only for SOURCE.md.
    expect({ ...thermal, source: undefined }).toEqual({
      kind: "SensorType",
      id: "optris.pi-thermal",
      version: "1.0",
      vendor: "Optris",
      model: "PI 400",
      unconfirmed: [],
      source: undefined,
      category: "thermal",
      driver: { legacy: true },
      analysers: [],
      actions: [
        {
          id: "capture",
          scope: "poi",
          params: {
            thermal_range: {
              type: "enum",
              values: ["M20-100", "0-250", "150-900"],
              default: "150-900",
            },
            emissivity: {
              type: "number",
              exclusiveMin: 0.01,
              max: 1,
              default: 0.95,
              outOfRange: "clamp",
            },
            transmissivity: {
              type: "number",
              exclusiveMin: 0.01,
              max: 1,
              default: 1,
              outOfRange: "clamp",
            },
            reflected_temp_c: { type: "number", unit: "degC", nullable: true, default: null },
            frames: { type: "integer", min: 1, max: 20, default: 1, outOfRange: "clamp" },
            interval_ms: {
              type: "integer",
              min: 0,
              default: 6000,
              unit: "ms",
              outOfRange: "reject",
            },
          },
        },
      ],
      outputs: [
        {
          id: "radiometric_frame",
          dataKind: "thermal_image",
          unit: "degC",
          cardinality: { min: 1, max: 20 },
          viewer: "thermal",
        },
        scalar("max_temp"),
        scalar("min_temp"),
        scalar("mean_temp"),
        scalar("center_temp"),
        scalar("hotspot_temp"),
      ],
    });
    expect(thermal.source).toContain("docs/inputs/sensors/SOURCE.md");
  });

  it("hold the design values marked † in §3", async () => {
    const byId = new Map((await launch()).map((d) => [d.id, d]));
    const params = (id: string) => (byId.get(id) as SensorType).actions[0]?.params ?? {};
    expect(params("optris.pi-thermal").frames?.min).toBe(1);
    expect(params("optris.pi-thermal").interval_ms?.min).toBe(0);
    expect(params("optris.pi-thermal").interval_ms?.outOfRange).toBe("reject");
    expect(params("generic.ultrasonic-microphone").duration_s?.outOfRange).toBe("reject");
  });

  it("mark what the inputs do not give as unconfirmed", async () => {
    const byId = new Map((await launch()).map((d) => [d.id, d]));
    expect(byId.get("generic.ultrasonic-microphone")?.unconfirmed).toEqual(["/vendor", "/model"]);
    expect(byId.get("luxonis.oak-camera")?.unconfirmed).toEqual([
      "/model",
      "/actions/1/params/roi",
      "/outputs/0",
      "/outputs/1",
    ]);
    expect(byId.get("humanagi.a2w-inspection-kit")?.unconfirmed).toHaveLength(4);
    expect(byId.get("optris.pi-thermal")?.unconfirmed).toEqual([]);
  });
});
