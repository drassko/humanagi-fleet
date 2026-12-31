/**
 * The sensor catalogue as tenant routes read it (F-11; F-15b plan item 8):
 * the highest stored minor of each (id, major), and the sensor platform types
 * the POI aim checks need (F-15b TP §4), as `GET …/sensor-platform-types`
 * serves them. F-15d (TP §4, §6) adds each slot's sensor type and POI action.
 * Under humanagi_tenant_rw inside a tenant transaction.
 */
import type { Descriptor, Param, SensorPlatformType, SensorType } from "@humanagi/sensor-schema";
import type { ParamView, SensorPlatformTypeView, SlotView } from "@humanagi/shared/maps/editor";
import { covered, escape } from "@humanagi/shared/sensors";
import type { Query } from "./index.js";

export { covered };

/**
 * Parameters today's robots set once per run, kept out of POI settings until
 * F-18 (F-15d TP §6, F15d-D13). robot_navigator.proto: "Thermal range enum to
 * switch to for this run".
 */
export const RUN_LEVEL_PARAMS: Readonly<Record<string, readonly string[]>> = {
  "optris.pi-thermal@1": ["thermal_range"],
};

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

/** A sensor platform type descriptor as the POI checks read it (TP §4). */
/** A slot's sensor type's name: vendor and model, or the slot id in sentence case (TP §4). */
function sensorName(body: SensorType, slot: string): string {
  if (body.vendor !== null && body.model !== null) return `${body.vendor} ${body.model}`;
  const words = slot.split("_").join(" ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function paramView(p: Param, confirmed: boolean): ParamView {
  const view: ParamView = { type: p.type, outOfRange: p.outOfRange ?? "reject", confirmed };
  if (p.values !== undefined) view.values = [...p.values];
  if (p.min !== undefined) view.min = p.min;
  if (p.max !== undefined) view.max = p.max;
  if (p.exclusiveMin !== undefined) view.exclusiveMin = p.exclusiveMin;
  if (p.exclusiveMax !== undefined) view.exclusiveMax = p.exclusiveMax;
  if (p.default !== undefined) view.default = p.default as NonNullable<ParamView["default"]> | null;
  if (p.unit !== undefined) view.unit = p.unit;
  if (p.nullable !== undefined) view.nullable = p.nullable;
  if (p.fixed !== undefined) view.fixed = p.fixed as NonNullable<ParamView["fixed"]> | null;
  return view;
}

/** A slot's sensor type and its POI action as the view serves them (F-15d TP §4, §6). */
function slotSensor(
  slot: SensorPlatformType["slots"][number],
  sensorTypes: ReadonlyMap<string, { version: string; body: Descriptor }>,
): Pick<SlotView, "sensorType" | "action"> {
  const key = `${slot.sensorType.id}@${slot.sensorType.major}`;
  const entry = sensorTypes.get(key);
  if (entry === undefined || entry.body.kind !== "SensorType") {
    return { sensorType: null, action: null };
  }
  const body = entry.body;
  const sensorType = {
    id: slot.sensorType.id,
    major: slot.sensorType.major,
    version: entry.version,
    name: sensorName(body, slot.slot),
  };
  const index = body.actions.findIndex((a) => a.scope === "poi");
  const action = index < 0 ? undefined : body.actions[index];
  if (action === undefined) return { sensorType, action: null };
  const runLevel = RUN_LEVEL_PARAMS[key] ?? [];
  const params: Record<string, ParamView> = {};
  for (const [name, p] of Object.entries(action.params ?? {})) {
    if (runLevel.includes(name)) continue;
    const pointer = `/actions/${index}/params/${escape(name)}`;
    params[name] = paramView(p, !covered(body.unconfirmed, pointer));
  }
  return {
    sensorType,
    action: {
      id: action.id,
      params,
      runLevel: runLevel.filter((name) => name in (action.params ?? {})),
    },
  };
}

export function platformTypeView(
  body: SensorPlatformType,
  major: number,
  held: boolean,
  sensorTypes: ReadonlyMap<string, { version: string; body: Descriptor }> = new Map(),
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
      ...slotSensor(s, sensorTypes),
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
  // F-15d (TP §4): the slots' sensor types, known only once the platform types are loaded.
  const platforms = refs.flatMap((ref) => {
    const entry = catalogue.get(`${ref.id}@${ref.major}`);
    return entry === undefined || entry.body.kind !== "SensorPlatformType"
      ? []
      : [{ ref, body: entry.body }];
  });
  const sensorRefs = new Map(
    platforms.flatMap(({ body }) =>
      body.slots.map((s) => [`${s.sensorType.id}@${s.sensorType.major}`, s.sensorType] as const),
    ),
  );
  const sensorTypes = await catalogueFor(q, [...sensorRefs.values()]);
  const out: SensorPlatformTypeView[] = [];
  for (const { ref, body } of platforms) {
    out.push(
      platformTypeView(body, ref.major, heldKeys.has(`${ref.id}@${ref.major}`), sensorTypes),
    );
  }
  return out.sort((a, b) => a.id.localeCompare(b.id) || a.major - b.major);
}
