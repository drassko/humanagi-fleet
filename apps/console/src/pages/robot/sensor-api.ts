/**
 * The sensor kit routes (F-11, Technical Plan §6–§7): a robot's kit, the
 * tenant's pool, attach and detach. `robot.sensors.changed` invalidates
 * `sensorKitKey` (LiveProvider).
 */
import { useQuery, type QueryKey } from "@tanstack/react-query";
import { call } from "../people-api";

export interface SensorKitSlot {
  slot: string;
  sensorUnitId: string | null;
  sensorType: { id: string; major: number; version: string } | null;
  vendor: string | null;
  model: string | null;
  identifierKind: "vendor_serial" | "asset_tag" | null;
  identifier: string | null;
  dataKinds: string[];
  calibrationRecordedAt: string | null;
  modelUnconfirmed: boolean;
  mountUnconfirmed: boolean;
}

export interface SensorKitView {
  attachmentId: string;
  assignmentId: string;
  attachedAt: string;
  attachedBy: string | null;
  label: string;
  platformType: { id: string; major: number; version: string; model: string | null };
  slots: SensorKitSlot[];
}

export interface PoolItem {
  assignmentId: string;
  label: string;
  platformType: { id: string; major: number; model: string | null };
  robotModels: string[];
  assignedAt: string;
}

export const sensorKitKey = (robotId: string): QueryKey => ["sensor-kit", robotId];
export const sensorPoolKey = (siteId: string): QueryKey => ["sensor-kit-pool", siteId];

const kitPath = (siteId: string, robotId: string) =>
  `/v1/sites/${siteId}/robots/${robotId}/sensor-kit`;

export const sensorApi = {
  kit: (siteId: string, robotId: string) => call<SensorKitView | null>(kitPath(siteId, robotId)),
  // One page of up to 1,000, the route's maximum: a tenant's pool is in the tens (design,
  // Non-Functional Requirements), so the dialog does not follow `nextCursor`.
  pool: (siteId: string) =>
    call<{ items: PoolItem[]; nextCursor: string | null }>(
      `/v1/sites/${siteId}/sensor-kits/pool?limit=1000`,
    ),
  attach: (siteId: string, robotId: string, assignmentId: string) =>
    call<SensorKitView>(kitPath(siteId, robotId), {
      method: "PUT",
      body: JSON.stringify({ assignmentId }),
    }),
  detach: (siteId: string, robotId: string) =>
    call<undefined>(kitPath(siteId, robotId), { method: "DELETE" }),
};

/** A robot's kit; fetched on load and window focus, and on robot.sensors.changed. */
export function useSensorKit(siteId: string | undefined, robotId: string) {
  return useQuery({
    queryKey: sensorKitKey(robotId),
    queryFn: () => sensorApi.kit(siteId ?? "", robotId),
    enabled: siteId !== undefined,
  });
}

/** The tenant's pool, read when the attach dialog opens. */
export function useSensorPool(siteId: string, enabled: boolean) {
  return useQuery({
    queryKey: sensorPoolKey(siteId),
    queryFn: () => sensorApi.pool(siteId),
    enabled,
  });
}
