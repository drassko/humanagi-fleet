// Synthetic test data (CLAUDE.md §5.2): sensor kits, serials and labels; not real hardware records.
import type { PoolItem, SensorKitView } from "../../sensor-api";

const slot = (s: Partial<SensorKitView["slots"][number]> & { slot: string }) => ({
  sensorUnitId: null,
  sensorType: null,
  vendor: null,
  model: null,
  identifierKind: null,
  identifier: null,
  dataKinds: [],
  calibrationRecordedAt: null,
  modelUnconfirmed: false,
  mountUnconfirmed: true,
  ...s,
});

export const KIT: SensorKitView = {
  attachmentId: "5c000000-0000-4000-8000-000000000001",
  assignmentId: "5c000000-0000-4000-8000-000000000002",
  attachedAt: "2026-12-19T09:00:00.000Z",
  attachedBy: "Ana Admin (synthetic)",
  label: "A2-W kit 1",
  platformType: {
    id: "humanagi.a2w-inspection-kit",
    major: 1,
    version: "1.0",
    model: "A2-W inspection kit",
  },
  slots: [
    slot({
      slot: "thermal",
      sensorUnitId: "5c000000-0000-4000-8000-000000000011",
      sensorType: { id: "optris.pi-thermal", major: 1, version: "1.0" },
      vendor: "Optris",
      model: "PI 400",
      identifierKind: "vendor_serial",
      identifier: "SYN-T1",
      dataKinds: ["thermal_image", "scalar"],
      calibrationRecordedAt: "2026-11-02",
    }),
    slot({ slot: "acoustic" }),
    slot({
      slot: "ultrasonic",
      sensorUnitId: "5c000000-0000-4000-8000-000000000013",
      sensorType: { id: "generic.ultrasonic-microphone", major: 1, version: "1.0" },
      identifierKind: "asset_tag",
      identifier: "SYN-U1",
      dataKinds: ["audio"],
      modelUnconfirmed: true,
    }),
  ],
};

export const POOL: PoolItem[] = [
  {
    assignmentId: "5c000000-0000-4000-8000-000000000021",
    label: "A2-W kit 2",
    platformType: { id: "humanagi.a2w-inspection-kit", major: 1, model: "A2-W inspection kit" },
    robotModels: ["A2-W"],
    assignedAt: "2026-12-18T09:00:00.000Z",
  },
  {
    assignmentId: "5c000000-0000-4000-8000-000000000022",
    label: "Guide kit 1",
    platformType: { id: "synthetic.g1-kit", major: 1, model: "G1 kit (synthetic)" },
    robotModels: ["G1"],
    assignedAt: "2026-12-18T09:00:00.000Z",
  },
];
