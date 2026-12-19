// Sensor catalogue and kit seeding for the database tests (F-11, item 17).
// The launch descriptors are the real ones (packages/sensor-schema); the units,
// serials and kit labels are synthetic test data (CLAUDE.md §5.2).
import { randomUUID } from "node:crypto";
import {
  descriptorSha256,
  majorMinor,
  parseDescriptor,
  type Descriptor,
} from "@humanagi/sensor-schema";
import { LAUNCH_DESCRIPTORS_DIR, loadDescriptorDir } from "@humanagi/sensor-schema/node";
import type pg from "pg";
import type { Db } from "../../../src/db/index.js";
import { newRequestId, type Seeded } from "../fixtures/synthetic/tenants.js";

export const KIT_TYPE = "humanagi.a2w-inspection-kit";

/** Inserts the launch descriptors as `release` versions, unless already stored. */
export async function ensureLaunchCatalogue(superuser: pg.Client): Promise<void> {
  for (const { text } of await loadDescriptorDir(LAUNCH_DESCRIPTORS_DIR)) {
    const d = parseDescriptor(text) as Descriptor;
    const { major, minor } = majorMinor(d.version);
    await superuser.query(
      `INSERT INTO app.sensor_descriptors (id, version, major, minor, kind, origin, body, sha256)
       VALUES ($1, $2, $3, $4, $5, 'release', $6::jsonb, $7)
       ON CONFLICT (id, version) DO NOTHING`,
      [d.id, d.version, major, minor, d.kind, JSON.stringify(d), await descriptorSha256(d)],
    );
  }
}

/** A registered thermal sensor unit and a kit holding it (synthetic serial and label). */
export async function seedKit(
  superuser: pg.Client,
  label = `Kit ${randomUUID()}`,
): Promise<string> {
  const unit = await superuser.query<{ id: string }>(
    `INSERT INTO app.sensor_units (type_id, type_major, vendor, identifier_kind, identifier)
     VALUES ('optris.pi-thermal', 1, 'Optris', 'vendor_serial', $1) RETURNING id`,
    [`SYN-${randomUUID()}`],
  );
  const kit = await superuser.query<{ id: string }>(
    "INSERT INTO app.sensor_platform_units (type_id, type_major, label) VALUES ($1, 1, $2) RETURNING id",
    [KIT_TYPE, label],
  );
  const kitId = kit.rows[0]?.id ?? "";
  await superuser.query(
    "INSERT INTO app.sensor_platform_unit_members (platform_unit_id, slot, sensor_unit_id) VALUES ($1, 'thermal', $2)",
    [kitId, unit.rows[0]?.id],
  );
  return kitId;
}

/** Writes the platform audit row an assignment or withdrawal names; answers its sequence number. */
/** F-12: a kit with a visual and a thermal unit (synthetic serials), for `luxonis.oak-camera` 1.1's image output. */
export async function seedVisualKit(superuser: pg.Client): Promise<string> {
  const unit = async (typeId: string, vendor: string) =>
    (
      await superuser.query<{ id: string }>(
        `INSERT INTO app.sensor_units (type_id, type_major, vendor, identifier_kind, identifier)
         VALUES ($1, 1, $2, 'vendor_serial', $3) RETURNING id`,
        [typeId, vendor, `SYN-${randomUUID()}`],
      )
    ).rows[0]?.id;
  const kit = await superuser.query<{ id: string }>(
    "INSERT INTO app.sensor_platform_units (type_id, type_major, label) VALUES ($1, 1, $2) RETURNING id",
    [KIT_TYPE, `Kit ${randomUUID()}`],
  );
  const kitId = kit.rows[0]?.id ?? "";
  for (const [slot, typeId, vendor] of [
    ["visual", "luxonis.oak-camera", "Luxonis"],
    ["thermal", "optris.pi-thermal", "Optris"],
  ] as const) {
    await superuser.query(
      "INSERT INTO app.sensor_platform_unit_members (platform_unit_id, slot, sensor_unit_id) VALUES ($1, $2, $3)",
      [kitId, slot, await unit(typeId, vendor)],
    );
  }
  return kitId;
}

export async function platformRow(
  platform: pg.Client,
  action: "sensors.platform_unit.assigned" | "sensors.platform_unit.withdrawn",
  kitId: string,
  tenantId: string,
  requestId: string,
): Promise<string> {
  const rows = await platform.query<{ seq: string }>(
    "SELECT out_seq::text AS seq FROM app.platform_audit_append($1, 'done', NULL, 'sensor_platform_unit', $2::uuid, NULL, $3::jsonb, 'system', NULL, NULL, $4)",
    [action, kitId, JSON.stringify({ command: "sensor:assign", tenant_id: tenantId }), requestId],
  );
  return rows.rows[0]?.seq ?? "";
}

/** Assigns a kit as `sensor:assign` does: the platform row, then the platform function. */
export async function assignKit(
  platform: pg.Client,
  kitId: string,
  tenantId: string,
): Promise<string> {
  const requestId = newRequestId();
  await platform.query("BEGIN");
  try {
    const seq = await platformRow(
      platform,
      "sensors.platform_unit.assigned",
      kitId,
      tenantId,
      requestId,
    );
    const rows = await platform.query<{ id: string }>(
      "SELECT app.platform_assign_sensor_kit($1::uuid, $2::uuid, $3, $4::bigint) AS id",
      [tenantId, kitId, requestId, seq],
    );
    await platform.query("COMMIT");
    return rows.rows[0]?.id ?? "";
  } catch (err) {
    await platform.query("ROLLBACK");
    throw err;
  }
}

/** Withdraws a kit as `sensor:withdraw` does. */
export async function withdrawKit(
  platform: pg.Client,
  kitId: string,
  tenantId: string,
): Promise<{ assignmentId: string; endedAttachment: boolean }> {
  const requestId = newRequestId();
  await platform.query("BEGIN");
  try {
    const seq = await platformRow(
      platform,
      "sensors.platform_unit.withdrawn",
      kitId,
      tenantId,
      requestId,
    );
    const rows = await platform.query<{ out_assignment_id: string; out_ended_attachment: boolean }>(
      "SELECT * FROM app.platform_withdraw_sensor_kit($1::uuid, $2, $3::bigint)",
      [kitId, requestId, seq],
    );
    await platform.query("COMMIT");
    const r = rows.rows[0];
    return {
      assignmentId: r?.out_assignment_id ?? "",
      endedAttachment: r?.out_ended_attachment ?? false,
    };
  } catch (err) {
    await platform.query("ROLLBACK");
    throw err;
  }
}

/** Attaches an assignment to a robot as the console does, with `personId` as the session person. */
export async function attachKit(
  db: Db,
  t: { tenantId: string; siteId: string; robotId: string; personId: string },
  assignmentId: string,
): Promise<{ attachmentId: string; created: boolean }> {
  return db.tx(
    {
      tenantId: t.tenantId,
      requestId: newRequestId(),
      personId: t.personId,
      actor: { kind: "person" },
    },
    async (q) => {
      const rows = await q.query<{ out_attachment_id: string; out_created: boolean }>(
        "SELECT * FROM app.attach_sensor_kit($1::uuid, $2::uuid, $3::uuid)",
        [t.siteId, t.robotId, assignmentId],
      );
      const r = rows[0];
      if (r === undefined) throw new Error("attach_sensor_kit returned no row");
      if (r.out_created) {
        q.audit({
          action: "sensors.platform_unit.attached",
          target: { kind: "robot", id: t.robotId },
          details: { assignment_id: assignmentId, site_id: t.siteId },
        });
      }
      return { attachmentId: r.out_attachment_id, created: r.out_created };
    },
  );
}

/**
 * One kit per seeded tenant, assigned and attached to the tenant's seeded
 * robot by p1 (its tenant admin), like `seedPresence` (F-08).
 */
export async function seedSensorKits(
  platform: pg.Client,
  superuser: pg.Client,
  db: Db,
  seed: Seeded,
): Promise<Record<"A" | "B", { kitId: string; assignmentId: string }>> {
  await ensureLaunchCatalogue(superuser);
  const out = {} as Record<"A" | "B", { kitId: string; assignmentId: string }>;
  for (const key of ["A", "B"] as const) {
    const t = seed[key];
    const kitId = await seedKit(superuser);
    const assignmentId = await assignKit(platform, kitId, t.tenantId);
    await attachKit(
      db,
      { tenantId: t.tenantId, siteId: t.siteIds[0], robotId: t.robotId, personId: seed.persons.p1 },
      assignmentId,
    );
    out[key] = { kitId, assignmentId };
  }
  return out;
}
