/** TypeScript mirror of the descriptor schemas (F-11, Technical Plan §2). */

export type ParamType = "number" | "integer" | "boolean" | "enum" | "string";
export type MeasurementUnit = "degC" | "deg" | "s" | "ms" | "m" | "Hz" | "dB" | "ratio";
export type DataKind =
  | "image"
  | "thermal_image"
  | "audio"
  | "spectrum"
  | "acoustic_map"
  | "scalar"
  | "time_series"
  | "point_cloud"
  | "detections"
  | "file";
export type Viewer = "thermal" | "audio" | "image" | "value" | "download";

export interface Param {
  type: ParamType;
  values?: string[];
  min?: number;
  max?: number;
  exclusiveMin?: number;
  exclusiveMax?: number;
  default?: unknown;
  unit?: MeasurementUnit;
  nullable?: boolean;
  /** Absent means `reject` (the schema's default, §2.2). */
  outOfRange?: "clamp" | "reject";
  fixed?: unknown;
}

export interface Action {
  id: string;
  scope: "poi" | "run";
  idempotent?: boolean;
  session?: { name: string; role: "opens" | "closes" | "requires" };
  onAbort?: string;
  durationS?: { typical: number; min?: number; max?: number };
  params?: Record<string, Param>;
}

export interface Output {
  id: string;
  dataKind: DataKind;
  unit?: MeasurementUnit;
  format?: string;
  thresholdable?: boolean;
  cardinality: { min: number; max: number | null };
  viewer: Viewer;
}

interface Envelope {
  id: string;
  version: string;
  vendor: string | null;
  model: string | null;
  unconfirmed: string[];
  source: string[];
}

export interface SensorType extends Envelope {
  kind: "SensorType";
  category: "thermal" | "acoustic_camera" | "ultrasonic" | "visual" | "other";
  actions: Action[];
  outputs: Output[];
  analysers?: string[];
  driver: { image: string } | { legacy: true };
}

export interface Actuator {
  id: string;
  vendor: string;
  model: string;
  axes: { pan: { minDeg: number; maxDeg: number }; tilt: { minDeg: number; maxDeg: number } };
  speedDegS: { min: number; max: number };
  positionToleranceDeg: number;
}

export interface Slot {
  slot: string;
  sensorType: { id: string; major: number };
  mount: {
    parent: string | null;
    pose: { xyzM: [number, number, number]; rpyDeg: [number, number, number] } | null;
  };
}

export interface SensorPlatformType extends Envelope {
  kind: "SensorPlatformType";
  robotModels: string[];
  actuators?: Actuator[];
  slots: Slot[];
  controlUnit: string;
}

export type Descriptor = SensorType | SensorPlatformType;

/** Where a stored version came from: the shipped directory, or `--file -` (§2.4). */
export type Origin = "release" | "operator";

export interface StoredDescriptor {
  id: string;
  version: string;
  major: number;
  minor: number;
  sha256: string;
  origin: Origin;
  body: Descriptor;
}

export type CompatResult =
  "new-id" | "new-major" | "same" | "conflict" | "out-of-order" | "minor-ok" | "needs-major";

/** Import refusal codes (§5.2) that the library itself can decide. */
export type ImportRefusal =
  | "descriptor-invalid"
  | "descriptor-conflict"
  | "descriptor-out-of-order"
  | "descriptor-needs-major"
  | "descriptor-id-not-local"
  | "unknown-type";

export function majorMinor(version: string): { major: number; minor: number } {
  const [major, minor] = version.split(".").map(Number);
  if (
    major === undefined ||
    minor === undefined ||
    !Number.isInteger(major) ||
    !Number.isInteger(minor)
  ) {
    throw new Error(`not a MAJOR.MINOR version: ${version}`);
  }
  return { major, minor };
}
