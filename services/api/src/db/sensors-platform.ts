/**
 * Platform data access for the sensor catalogue, units and kits (F-11,
 * Technical Plan §4–§5). Every helper takes a query function first, so it runs
 * inside a `platformTx` or, after the platform rows are appended, on the
 * `AuditTail` of `q.afterAudit` (where `q` itself is already closed).
 */
import type { Descriptor, Origin, StoredDescriptor } from "@humanagi/sensor-schema";
import { ProvisionRefused, type RefusalCode } from "../provision/refused.js";
import { pgCode, pgConstraint } from "../robots/store.js";
import type { Query } from "./index.js";
import { hasHint } from "./platform.js";

type Q = Pick<Query, "query">;

/** A sensor unit's identity and where it sits. */
export interface SensorUnitRow {
  id: string;
  typeId: string;
  typeMajor: number;
  vendor: string | null;
  identifierKind: "vendor_serial" | "asset_tag";
  identifier: string;
  retiredAt: Date | null;
  /** The kit it is in now, and that kit's holder. */
  kitId: string | null;
  kitHolder: string | null;
}

export interface KitRow {
  id: string;
  typeId: string;
  typeMajor: number;
  label: string;
  retiredAt: Date | null;
  currentAssignmentId: string | null;
  currentTenantId: string | null;
  members: { slot: string; sensorUnitId: string }[];
}

const UNIQUE_REFUSALS: Record<string, RefusalCode> = {
  sensor_units_identifier_current: "unit-exists",
  sensor_platform_units_label_current: "label-taken",
  sensor_platform_unit_members_unit_current: "unit-in-kit",
  sensor_platform_unit_members_slot_current: "slot-mismatch",
};

const HINT_REFUSALS: RefusalCode[] = [
  "unit-not-found",
  "unit-retired",
  "unit-held",
  "not-assigned",
  "tenant-not-found",
  "tenant-not-active",
];

/** The refusal a database error stands for, or null when it is a failure. */
export function mapSensorDbError(err: unknown): RefusalCode | null {
  if (pgCode(err) === "23505") {
    const constraint = pgConstraint(err);
    return typeof constraint === "string" ? (UNIQUE_REFUSALS[constraint] ?? null) : null;
  }
  return HINT_REFUSALS.find((code) => hasHint(err, `humanagi:${code}`)) ?? null;
}

/** Runs `fn`, turning a mapped database error into a `ProvisionRefused`. */
export async function refusing<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const code = mapSensorDbError(err);
    if (code !== null) throw new ProvisionRefused(code, undefined, { cause: err });
    throw err;
  }
}

// --- catalogue ---------------------------------------------------------------

export async function storedCatalogue(q: Q): Promise<StoredDescriptor[]> {
  const rows = await q.query<{
    id: string;
    version: string;
    major: number;
    minor: number;
    sha256: string;
    origin: Origin;
    body: Descriptor;
  }>("SELECT id, version, major, minor, sha256, origin, body FROM app.sensor_descriptors");
  return rows;
}

export async function insertDescriptor(
  q: Q,
  d: Descriptor,
  major: number,
  minor: number,
  sha256: string,
  origin: Origin,
): Promise<string> {
  const rows = await q.query<{ uid: string }>(
    `INSERT INTO app.sensor_descriptors (id, version, major, minor, kind, origin, body, sha256)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8) RETURNING uid`,
    [d.id, d.version, major, minor, d.kind, origin, JSON.stringify(d), sha256],
  );
  const uid = rows[0]?.uid;
  if (uid === undefined) throw new Error("descriptor insert returned no row");
  return uid;
}

export async function robotModelCodes(q: Q): Promise<Set<string>> {
  const rows = await q.query<{ code: string }>("SELECT code FROM app.robot_models");
  return new Set(rows.map((r) => r.code));
}

/** The highest stored minor of a type's major, or of its highest major when `major` is absent. */
export async function latestDescriptor(
  q: Q,
  id: string,
  major?: number,
): Promise<StoredDescriptor | null> {
  const rows = await q.query<StoredDescriptor>(
    `SELECT id, version, major, minor, sha256, origin, body FROM app.sensor_descriptors
     WHERE id = $1 AND ($2::int IS NULL OR major = $2)
     ORDER BY major DESC, minor DESC LIMIT 1`,
    [id, major ?? null],
  );
  return rows[0] ?? null;
}

// --- sensor units ------------------------------------------------------------

export async function insertSensorUnit(
  q: Q,
  unit: {
    typeId: string;
    typeMajor: number;
    vendor: string | null;
    identifierKind: "vendor_serial" | "asset_tag";
    identifier: string;
    calibration: unknown;
  },
): Promise<string> {
  const rows = await refusing(() =>
    q.query<{ id: string }>(
      `INSERT INTO app.sensor_units (type_id, type_major, vendor, identifier_kind, identifier, calibration)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb) RETURNING id`,
      [
        unit.typeId,
        unit.typeMajor,
        unit.vendor,
        unit.identifierKind,
        unit.identifier,
        unit.calibration === null ? null : JSON.stringify(unit.calibration),
      ],
    ),
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error("sensor unit insert returned no row");
  return id;
}

export async function findSensorUnit(q: Q, id: string): Promise<SensorUnitRow | null> {
  const rows = await q.query<{
    id: string;
    type_id: string;
    type_major: number;
    vendor: string | null;
    identifier_kind: "vendor_serial" | "asset_tag";
    identifier: string;
    retired_at: Date | null;
    kit_id: string | null;
    kit_holder: string | null;
  }>(
    `SELECT s.id, s.type_id, s.type_major, s.vendor, s.identifier_kind, s.identifier, s.retired_at,
            m.platform_unit_id AS kit_id, k.current_tenant_id AS kit_holder
     FROM app.sensor_units s
     LEFT JOIN app.sensor_platform_unit_members m
       ON m.sensor_unit_id = s.id AND m.released_at IS NULL
     LEFT JOIN app.sensor_platform_units k ON k.id = m.platform_unit_id
     WHERE s.id = $1`,
    [id],
  );
  const r = rows[0];
  return r === undefined
    ? null
    : {
        id: r.id,
        typeId: r.type_id,
        typeMajor: r.type_major,
        vendor: r.vendor,
        identifierKind: r.identifier_kind,
        identifier: r.identifier,
        retiredAt: r.retired_at,
        kitId: r.kit_id,
        kitHolder: r.kit_holder,
      };
}

/** Retires a sensor unit, releasing it from its kit first (the kit must not be held). */
export async function retireSensorUnit(q: Q, id: string): Promise<void> {
  await refusing(() =>
    q.query(
      "UPDATE app.sensor_platform_unit_members SET released_at = now() WHERE sensor_unit_id = $1 AND released_at IS NULL",
      [id],
    ),
  );
  await q.query("UPDATE app.sensor_units SET retired_at = now() WHERE id = $1", [id]);
}

// --- kits --------------------------------------------------------------------

export async function insertKit(
  q: Q,
  kit: { typeId: string; typeMajor: number; label: string },
  members: readonly { slot: string; sensorUnitId: string }[],
): Promise<string> {
  const rows = await refusing(() =>
    q.query<{ id: string }>(
      "INSERT INTO app.sensor_platform_units (type_id, type_major, label) VALUES ($1, $2, $3) RETURNING id",
      [kit.typeId, kit.typeMajor, kit.label],
    ),
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error("kit insert returned no row");
  for (const m of members) {
    await refusing(() =>
      q.query(
        "INSERT INTO app.sensor_platform_unit_members (platform_unit_id, slot, sensor_unit_id) VALUES ($1, $2, $3)",
        [id, m.slot, m.sensorUnitId],
      ),
    );
  }
  return id;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A kit by ID, or by the label of a kit that is not retired. */
export async function findKit(q: Q, idOrLabel: string): Promise<KitRow | null> {
  const byId = UUID.test(idOrLabel);
  const rows = await q.query<{
    id: string;
    type_id: string;
    type_major: number;
    label: string;
    retired_at: Date | null;
    current_assignment_id: string | null;
    current_tenant_id: string | null;
  }>(
    `SELECT id, type_id, type_major, label, retired_at, current_assignment_id, current_tenant_id
     FROM app.sensor_platform_units
     WHERE ${byId ? "id = $1::uuid" : "label = $1 AND retired_at IS NULL"}`,
    [idOrLabel],
  );
  const r = rows[0];
  if (r === undefined) return null;
  const members = await q.query<{ slot: string; sensor_unit_id: string }>(
    `SELECT slot, sensor_unit_id FROM app.sensor_platform_unit_members
     WHERE platform_unit_id = $1 AND released_at IS NULL ORDER BY slot`,
    [r.id],
  );
  return {
    id: r.id,
    typeId: r.type_id,
    typeMajor: r.type_major,
    label: r.label,
    retiredAt: r.retired_at,
    currentAssignmentId: r.current_assignment_id,
    currentTenantId: r.current_tenant_id,
    members: members.map((m) => ({ slot: m.slot, sensorUnitId: m.sensor_unit_id })),
  };
}

/** Retires a kit that no tenant holds and releases its members; answers how many. */
export async function retireKit(q: Q, id: string): Promise<number> {
  const released = await refusing(() =>
    q.query<{ slot: string }>(
      "UPDATE app.sensor_platform_unit_members SET released_at = now() WHERE platform_unit_id = $1 AND released_at IS NULL RETURNING slot",
      [id],
    ),
  );
  await q.query("UPDATE app.sensor_platform_units SET retired_at = now() WHERE id = $1", [id]);
  return released.length;
}

// --- assignment (the platform functions, §4.3) -------------------------------

export async function callAssign(
  q: Q,
  tenantId: string,
  kitId: string,
  requestId: string,
  platformSeq: bigint,
): Promise<string> {
  const rows = await refusing(() =>
    q.query<{ id: string }>(
      "SELECT app.platform_assign_sensor_kit($1::uuid, $2::uuid, $3, $4::bigint) AS id",
      [tenantId, kitId, requestId, platformSeq.toString()],
    ),
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error("platform_assign_sensor_kit returned no row");
  return id;
}

export async function callWithdraw(
  q: Q,
  kitId: string,
  requestId: string,
  platformSeq: bigint,
): Promise<{ assignmentId: string; endedAttachment: boolean }> {
  const rows = await refusing(() =>
    q.query<{ out_assignment_id: string; out_ended_attachment: boolean }>(
      "SELECT out_assignment_id, out_ended_attachment FROM app.platform_withdraw_sensor_kit($1::uuid, $2, $3::bigint)",
      [kitId, requestId, platformSeq.toString()],
    ),
  );
  const r = rows[0];
  if (r === undefined) throw new Error("platform_withdraw_sensor_kit returned no row");
  return { assignmentId: r.out_assignment_id, endedAttachment: r.out_ended_attachment };
}

// --- listing -----------------------------------------------------------------

export interface Catalogue {
  types: { id: string; version: string; kind: string; origin: Origin }[];
  sensorUnits: {
    id: string;
    type: string;
    major: number;
    vendor: string | null;
    identifierKind: string;
    identifier: string;
    retired: boolean;
  }[];
  kits: {
    id: string;
    label: string;
    type: string;
    major: number;
    retired: boolean;
    currentTenantId: string | null;
    members: { slot: string; sensorUnitId: string }[];
  }[];
}

export async function listCatalogue(q: Q): Promise<Catalogue> {
  const types = await q.query<{ id: string; version: string; kind: string; origin: Origin }>(
    `SELECT DISTINCT ON (id) id, version, kind, origin FROM app.sensor_descriptors
     ORDER BY id, major DESC, minor DESC`,
  );
  const units = await q.query<{
    id: string;
    type_id: string;
    type_major: number;
    vendor: string | null;
    identifier_kind: string;
    identifier: string;
    retired_at: Date | null;
  }>(
    `SELECT id, type_id, type_major, vendor, identifier_kind, identifier, retired_at
     FROM app.sensor_units ORDER BY type_id, identifier`,
  );
  const kits = await q.query<{
    id: string;
    label: string;
    type_id: string;
    type_major: number;
    retired_at: Date | null;
    current_tenant_id: string | null;
    members: { slot: string; sensorUnitId: string }[] | null;
  }>(
    `SELECT k.id, k.label, k.type_id, k.type_major, k.retired_at, k.current_tenant_id,
            (SELECT json_agg(json_build_object('slot', m.slot, 'sensorUnitId', m.sensor_unit_id) ORDER BY m.slot)
             FROM app.sensor_platform_unit_members m
             WHERE m.platform_unit_id = k.id AND m.released_at IS NULL) AS members
     FROM app.sensor_platform_units k ORDER BY k.label, k.registered_at`,
  );
  return {
    types,
    sensorUnits: units.map((u) => ({
      id: u.id,
      type: u.type_id,
      major: u.type_major,
      vendor: u.vendor,
      identifierKind: u.identifier_kind,
      identifier: u.identifier,
      retired: u.retired_at !== null,
    })),
    kits: kits.map((k) => ({
      id: k.id,
      label: k.label,
      type: k.type_id,
      major: k.type_major,
      retired: k.retired_at !== null,
      currentTenantId: k.current_tenant_id,
      members: k.members ?? [],
    })),
  };
}
