/**
 * The robot page's "Sensor platform" panel (screen 02; F-11, Technical Plan §7):
 * the sensor kit attached to the robot, slot by slot, and — for holders of
 * robots.manage at the robot's site — attach and detach. Read-only roles see
 * the same without the buttons. "Not confirmed" marks values the inputs did
 * not give; it is not a status, so it carries no status colour (rule 22).
 */
import { Button, ConfirmDialog, EmptyState, Notice } from "@humanagi/design-system";
import { useQueryClient } from "@tanstack/react-query";
import { Cpu } from "lucide-react";
import { useState } from "react";
import { AttachSensorKitDialog } from "./AttachSensorKitDialog";
import { sensorApi, sensorKitKey, useSensorKit, type SensorKitSlot } from "./sensor-api";

const DATA_KINDS: Record<string, string> = {
  image: "Image",
  thermal_image: "Thermal image",
  audio: "Audio",
  spectrum: "Spectrum",
  acoustic_map: "Acoustic map",
  scalar: "Values",
  time_series: "Time series",
  point_cloud: "Point cloud",
  detections: "Detections",
  file: "File",
};

const SLOT_NAMES: Record<string, string> = {
  thermal: "Thermal",
  acoustic: "Acoustic",
  ultrasonic: "Ultrasonic",
  visual: "Visual",
};

const slotName = (slot: string) => SLOT_NAMES[slot] ?? slot;

/** A neutral marker: the inputs did not confirm this value. */
function NotConfirmed({ what }: { what: "Model" | "Mount" }) {
  return (
    <span className="rounded-sm border border-hf-subtle bg-hf-raised px-2 text-small text-hf-secondary">
      {what} not confirmed
    </span>
  );
}

function Slot({ slot }: { slot: SensorKitSlot }) {
  if (slot.sensorUnitId === null) {
    return (
      <li className="flex flex-wrap items-center gap-2 border-t border-hf-subtle pt-2">
        <span className="text-body-strong">{slotName(slot.slot)}</span>
        <span className="text-small text-hf-muted">Empty slot</span>
        {slot.mountUnconfirmed ? <NotConfirmed what="Mount" /> : null}
      </li>
    );
  }
  const model = [slot.vendor, slot.model].filter((x) => x !== null).join(" ") || "Model unknown";
  return (
    <li className="flex flex-col gap-1 border-t border-hf-subtle pt-2">
      <span className="flex flex-wrap items-center gap-2">
        <span className="text-body-strong">{slotName(slot.slot)}</span>
        <span className="text-body">{model}</span>
        {slot.modelUnconfirmed ? <NotConfirmed what="Model" /> : null}
        {slot.mountUnconfirmed ? <NotConfirmed what="Mount" /> : null}
      </span>
      <span className="flex flex-wrap items-center gap-2 text-small text-hf-secondary">
        <span>{slot.identifierKind === "asset_tag" ? "Asset tag" : "Serial"}</span>
        <span className="text-data text-hf-primary">{slot.identifier}</span>
        <span className="text-hf-muted">·</span>
        <span>{slot.dataKinds.map((k) => DATA_KINDS[k] ?? k).join(", ")}</span>
      </span>
      {slot.calibrationRecordedAt !== null ? (
        <span className="text-small text-hf-muted">
          Calibration on record · {slot.calibrationRecordedAt.slice(0, 10)}
        </span>
      ) : null}
    </li>
  );
}

export function SensorKitPanel({
  siteId,
  robotId,
  robotName,
  robotModel,
  canManage,
}: {
  siteId: string;
  robotId: string;
  robotName: string;
  robotModel: string;
  /** robots.manage at the robot's site: attach and detach are shown. */
  canManage: boolean;
}) {
  const queryClient = useQueryClient();
  const kit = useSensorKit(siteId, robotId);
  const [attachOpen, setAttachOpen] = useState(false);
  const [detachOpen, setDetachOpen] = useState(false);

  const dialog = canManage ? (
    <AttachSensorKitDialog
      open={attachOpen}
      onOpenChange={setAttachOpen}
      siteId={siteId}
      robotId={robotId}
      robotName={robotName}
      robotModel={robotModel}
    />
  ) : null;

  if (kit.isError) {
    return (
      <Notice tone="error" title="Sensor kit not loaded">
        Reload the page to try again.
      </Notice>
    );
  }
  if (kit.isPending) return null;
  if (kit.data === null) {
    return (
      <>
        <EmptyState
          icon={Cpu}
          title="Sensor kit: none attached"
          {...(canManage
            ? { action: { children: "Attach sensor kit", onClick: () => setAttachOpen(true) } }
            : {})}
        />
        {dialog}
      </>
    );
  }
  const k = kit.data;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <span className="flex flex-col">
          <span className="text-h3">{k.label}</span>
          <span className="text-small text-hf-muted">
            {k.platformType.model ?? k.platformType.id}
          </span>
        </span>
        {canManage ? (
          <Button size="sm" variant="secondary" onClick={() => setDetachOpen(true)}>
            Detach sensor kit
          </Button>
        ) : null}
      </div>
      <ul className="flex flex-col gap-2" aria-label="Sensors in the kit">
        {k.slots.map((slot) => (
          <Slot key={slot.slot} slot={slot} />
        ))}
      </ul>
      {canManage ? (
        <ConfirmDialog
          open={detachOpen}
          onOpenChange={setDetachOpen}
          title={`Detach the sensor kit from ${robotName}?`}
          consequence={`${k.label} returns to the pool; ${robotName} has no sensor kit until one is attached.`}
          confirmLabel="Detach the kit"
          onConfirm={async () => {
            await sensorApi.detach(siteId, robotId);
            await queryClient.invalidateQueries({ queryKey: sensorKitKey(robotId) });
            setDetachOpen(false);
          }}
        />
      ) : null}
    </div>
  );
}
