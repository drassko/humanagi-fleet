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
    expect(thermal.model).toBe("PI 400");
    const params = thermal.actions[0]?.params ?? {};
    // docs/inputs/sensors/SOURCE.md:27 and :46 — ranges, boot range, radiometry defaults and clamping, burst.
    expect(params.thermal_range).toEqual({
      type: "enum",
      values: ["M20-100", "0-250", "150-900"],
      default: "150-900",
    });
    expect(params.emissivity).toEqual({
      type: "number",
      exclusiveMin: 0.01,
      max: 1,
      default: 0.95,
      outOfRange: "clamp",
    });
    expect(params.transmissivity).toEqual({
      type: "number",
      exclusiveMin: 0.01,
      max: 1,
      default: 1,
      outOfRange: "clamp",
    });
    expect(params.reflected_temp_c).toEqual({
      type: "number",
      unit: "degC",
      nullable: true,
      default: null,
    });
    expect(params.frames?.max).toBe(20);
    expect(params.frames?.outOfRange).toBe("clamp");
    expect(params.interval_ms?.default).toBe(6000);
    // Design values (marked † in the design's §3).
    expect(params.frames?.min).toBe(1);
    expect(params.interval_ms?.min).toBe(0);
    expect(params.interval_ms?.outOfRange).toBe("reject");
    expect(thermal.outputs.map((o) => o.id)).toEqual([
      "radiometric_frame",
      "max_temp",
      "min_temp",
      "mean_temp",
      "center_temp",
      "hotspot_temp",
    ]);
  });

  it("mark what the inputs do not give as unconfirmed", async () => {
    const byId = new Map((await launch()).map((d) => [d.id, d]));
    expect(byId.get("generic.ultrasonic-microphone")?.unconfirmed).toEqual(["/vendor", "/model"]);
    expect(byId.get("luxonis.oak-camera")?.unconfirmed).toEqual([
      "/model",
      "/actions/1/params/roi",
      "/outputs/0",
    ]);
    expect(byId.get("humanagi.a2w-inspection-kit")?.unconfirmed).toHaveLength(4);
    expect(byId.get("optris.pi-thermal")?.unconfirmed).toEqual([]);
  });
});
