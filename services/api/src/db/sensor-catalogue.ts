/**
 * The sensor catalogue as tenant routes read it (F-11; F-15b plan item 8):
 * the highest stored minor of each (id, major), and the sensor platform types
 * the POI aim checks need (F-15b TP §4), as `GET …/sensor-platform-types`
 * serves them. Under humanagi_tenant_rw inside a tenant transaction.
 */
import type { Descriptor, SensorPlatformType } from "@humanagi/sensor-schema";
import type { SensorPlatformTypeView } from "@humanagi/shared/maps/editor";
import type { Query } from "./index.js";

/** The highest stored minor of each (id, major) a set of snapshots names. */
export async function catalogueFor(
  q: Query,
  refs: readonly { id: string; major: number }[],
): Promise<Map<string, { version: string; body: Descriptor }>> {
  if (refs.length === 0) return new Map();
  const rows = await q.query<{ id: string; major: number; version: string; body: Descriptor }>(
    `SELECT DISTINCT ON (d.id, d.major) d.id, d.major, d.version, d.body
     FROM app.sensor_descriptors d
     JOIN unnest($1::text[], $2::int[]) AS r(id, major) ON r.id = d.id AND r.major = d.major
     ORDER BY d.id, d.major, d.minor DESC`,
    [refs.map((r) => r.id), refs.map((r) => r.major)],
  );
  return new Map(rows.map((r) => [`${r.id}@${r.major}`, { version: r.version, body: r.body }]));
}

/** Whether a descriptor's `unconfirmed` list covers a JSON pointer (or one of its parents). */
export const covered = (unconfirmed: readonly string[], pointer: string) =>
  unconfirmed.some((u) => pointer === u || pointer.startsWith(`${u}/`));

/** A sensor platform type descriptor as the POI checks read it (TP §4). */
export function platformTypeView(
  body: SensorPlatformType,
  major: number,
  held: boolean,
): SensorPlatformTypeView {
  const index = (body.actuators ?? []).findIndex(
    (a) => a.axes?.pan !== undefined && a.axes?.tilt !== undefined,
  );
  const actuator = index < 0 ? undefined : body.actuators?.[index];
  const axis = (name: "pan" | "tilt") => {
    const limit = actuator?.axes[name] ?? { minDeg: 0, maxDeg: 0 };
    return {
      minDeg: limit.minDeg,
      maxDeg: limit.maxDeg,
      confirmed: !covered(body.unconfirmed, `/actuators/${index}/axes/${name}`),
    };
  };
  return {
    id: body.id,
    major,
    version: body.version,
    held,
    slots: body.slots.map((s, i) => ({
      slot: s.slot,
      mountParent: s.mount.parent,
      mountConfirmed: !covered(body.unconfirmed, `/slots/${i}/mount`),
    })),
    gimbal:
      actuator === undefined ? null : { id: actuator.id, pan: axis("pan"), tilt: axis("tilt") },
    robotModels: [...body.robotModels],
  };
}

/**
 * The sensor platform types the tenant holds kits of (assignments not
 * withdrawn), plus the `extra` refs (the types a draft's POIs name), from the
 * catalogue (TP §4, §8).
 */
export async function sensorPlatformTypes(
  q: Query,
  extra: readonly { id: string; major: number }[] = [],
): Promise<SensorPlatformTypeView[]> {
  const held = await q.query<{ id: string; major: number }>(
    `SELECT DISTINCT s.snapshot -> 'platformType' ->> 'id' AS id,
            (s.snapshot -> 'platformType' ->> 'major')::int AS major
     FROM app.sensor_platform_assignments s WHERE s.withdrawn_at IS NULL`,
  );
  const heldKeys = new Set(held.map((h) => `${h.id}@${h.major}`));
  const refs = [...held, ...extra.filter((e) => !heldKeys.has(`${e.id}@${e.major}`))];
  const catalogue = await catalogueFor(q, refs);
  const out: SensorPlatformTypeView[] = [];
  for (const ref of refs) {
    const entry = catalogue.get(`${ref.id}@${ref.major}`);
    if (entry === undefined || entry.body.kind !== "SensorPlatformType") continue;
    out.push(platformTypeView(entry.body, ref.major, heldKeys.has(`${ref.id}@${ref.major}`)));
  }
  return out.sort((a, b) => a.id.localeCompare(b.id) || a.major - b.major);
}
