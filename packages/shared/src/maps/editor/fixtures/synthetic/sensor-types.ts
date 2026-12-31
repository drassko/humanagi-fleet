/**
 * Sensor platform type views for tests (F-15d design, plan item 13).
 *
 * `A2W_KIT` is NOT synthetic: its values are copied from the four launch
 * descriptors in `packages/sensor-schema/descriptors/` (the kit, the Optris PI
 * 400, the Sorama L642V+, the ultrasonic microphone and the OAK-D camera) as
 * `GET …/sensor-platform-types` serves them, with `thermal_range` left out as a
 * run-level parameter. `services/api/src/db/sensor-catalogue.test.ts` checks it
 * against the descriptors.
 *
 * Everything else here is synthetic (CLAUDE.md §5.2): invented views for the
 * cases the launch descriptors lack. No real sensor.
 */
import type { SensorPlatformTypeView, SlotView } from "../../poi.js";

const gimbal = {
  id: "iqr.ptu-2",
  pan: { minDeg: -60, maxDeg: 60, confirmed: true },
  tilt: { minDeg: -60, maxDeg: 60, confirmed: true },
} as const;

const mount = { mountParent: null, mountConfirmed: false } as const;

/** The A2-W inspection kit (real values; see the header). */
export const A2W_KIT: SensorPlatformTypeView = {
  id: "humanagi.a2w-inspection-kit",
  major: 1,
  version: "1.0",
  held: true,
  slots: [
    {
      slot: "thermal",
      ...mount,
      sensorType: { id: "optris.pi-thermal", major: 1, version: "1.0", name: "Optris PI 400" },
      action: {
        id: "capture",
        params: {
          emissivity: {
            type: "number",
            exclusiveMin: 0.01,
            max: 1,
            default: 0.95,
            outOfRange: "clamp",
            confirmed: true,
          },
          transmissivity: {
            type: "number",
            exclusiveMin: 0.01,
            max: 1,
            default: 1,
            outOfRange: "clamp",
            confirmed: true,
          },
          reflected_temp_c: {
            type: "number",
            unit: "degC",
            nullable: true,
            default: null,
            outOfRange: "reject",
            confirmed: true,
          },
          frames: {
            type: "integer",
            min: 1,
            max: 20,
            default: 1,
            outOfRange: "clamp",
            confirmed: true,
          },
          interval_ms: {
            type: "integer",
            min: 0,
            default: 6000,
            unit: "ms",
            outOfRange: "reject",
            confirmed: true,
          },
        },
        runLevel: ["thermal_range"],
      },
    },
    {
      slot: "acoustic",
      ...mount,
      sensorType: { id: "sorama.l642v-plus", major: 1, version: "1.0", name: "Sorama L642V+" },
      action: { id: "leak_detection", params: {}, runLevel: [] },
    },
    {
      slot: "ultrasonic",
      ...mount,
      sensorType: {
        id: "generic.ultrasonic-microphone",
        major: 1,
        version: "1.0",
        name: "Ultrasonic",
      },
      action: {
        id: "record",
        params: {
          duration_s: {
            type: "integer",
            min: 15,
            max: 15,
            default: 15,
            fixed: 15,
            unit: "s",
            outOfRange: "reject",
            confirmed: true,
          },
        },
        runLevel: [],
      },
    },
    {
      slot: "visual",
      ...mount,
      sensorType: { id: "luxonis.oak-camera", major: 1, version: "1.1", name: "Luxonis OAK-D" },
      action: {
        id: "capture",
        params: {
          roi: {
            type: "string",
            nullable: true,
            default: null,
            outOfRange: "reject",
            confirmed: false,
          },
        },
        runLevel: [],
      },
    },
  ],
  gimbal,
  robotModels: ["A2-W"],
};

const synthetic = (slots: SlotView[]): SensorPlatformTypeView => ({
  id: "synthetic.kit",
  major: 1,
  version: "1.0",
  held: true,
  slots,
  gimbal,
  robotModels: ["A2-W"],
});

const slot = (name: string, action: SlotView["action"], known = true): SlotView => ({
  slot: name,
  ...mount,
  sensorType: known
    ? { id: `synthetic.${name}`, major: 1, version: "1.0", name: `Synthetic ${name}` }
    : null,
  action,
});

/**
 * Synthetic: a kit whose slots cover what the launch set lacks: a parameter with
 * no default (`gain`), an unconfirmed enum (`mode`), an exclusive bound with
 * `reject` (`ratio`), a `fixed` parameter (`rate`), a sensor type missing from
 * the catalogue (`ghost`) and one with no POI action (`idle`).
 */
export const SYNTHETIC_KIT: SensorPlatformTypeView = synthetic([
  slot("probe", {
    id: "measure",
    params: {
      gain: { type: "number", min: 0, max: 10, outOfRange: "reject", confirmed: true },
      mode: {
        type: "enum",
        values: ["fast", "slow"],
        default: "fast",
        outOfRange: "reject",
        confirmed: false,
      },
      ratio: {
        type: "number",
        exclusiveMin: 0,
        exclusiveMax: 1,
        default: 0.5,
        outOfRange: "reject",
        confirmed: true,
      },
      rate: {
        type: "integer",
        min: 10,
        max: 10,
        default: 10,
        fixed: 10,
        unit: "Hz",
        outOfRange: "reject",
        confirmed: true,
      },
      label: { type: "string", default: "a", outOfRange: "reject", confirmed: true },
      on: { type: "boolean", default: true, outOfRange: "reject", confirmed: true },
    },
    runLevel: ["warm_up"],
  }),
  slot("ghost", null, false),
  slot("idle", null),
]);
