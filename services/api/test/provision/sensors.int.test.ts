// The sensor host commands against the dev database (F-11, Technical Plan §5;
// item 18), through runSensorCommand with no process. Each test starts from an
// empty catalogue (the reset truncates it). Synthetic tenants, serials, tags,
// labels and descriptors (CLAUDE.md §5.2); the launch descriptors are the real ones.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LAUNCH_DESCRIPTORS_DIR } from "@humanagi/sensor-schema/node";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db } from "../../src/db/index.js";
import { createPlatformDb, type PlatformDb } from "../../src/db/platform.js";
import { ProvisionRefused, type RefusalCode } from "../../src/provision/refused.js";
import {
  runSensorCommand,
  type SensorCommand,
  type SensorValues,
} from "../../src/provision/sensors.js";
import {
  newRequestId,
  resetTenantTables,
  seedTwoTenants,
  type Seeded,
} from "../db/fixtures/synthetic/tenants.js";
import { connect, dbConfig } from "../db/support/connections.js";

const SYNTHETIC = fileURLToPath(
  new URL("../../../../packages/sensor-schema/fixtures/synthetic/", import.meta.url),
);

let superuser: pg.Client;
let platform: pg.Client;
let db: Db;
let platformDb: PlatformDb;
let seed: Seeded;

beforeAll(async () => {
  superuser = await connect("postgres");
  platform = await connect("humanagi_platform");
  db = createDb(dbConfig("humanagi_api"));
  platformDb = createPlatformDb(dbConfig("humanagi_platform"));
});

afterAll(async () => {
  await platformDb.close();
  await db.close();
  await platform.end();
  await superuser.end();
});

beforeEach(async () => {
  await resetTenantTables(superuser);
  seed = await seedTwoTenants(platform, db);
});

interface Run {
  lines: string[];
  requestId: string;
}

async function run(
  command: SensorCommand,
  values: SensorValues = {},
  options: { stdin?: string; descriptorsDir?: string; json?: boolean } = {},
): Promise<Run> {
  const lines: string[] = [];
  const requestId = `cli:${command}:${newRequestId()}`;
  await runSensorCommand(command, values, {
    platformDb,
    stdin: options.stdin ?? "",
    out: (line) => lines.push(line),
    requestId,
    descriptorsDir: options.descriptorsDir ?? LAUNCH_DESCRIPTORS_DIR,
    json: options.json ?? false,
  });
  return { lines, requestId };
}

async function refusal(promise: Promise<unknown>): Promise<RefusalCode> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof ProvisionRefused) return err.code;
    throw err;
  }
  throw new Error("expected a refusal");
}

async function count(sql: string, params: unknown[] = []): Promise<number> {
  const rows = await superuser.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM (${sql}) x`,
    params,
  );
  return Number(rows.rows[0]?.n);
}

/** A temporary descriptor directory with the given files. */
function dir(files: Record<string, string>): string {
  const path = mkdtempSync(join(tmpdir(), "f11-descriptors-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(path, name), text);
  return path;
}

const fixture = (name: string) => readFileSync(join(SYNTHETIC, name), "utf8");

/** The launch catalogue, then the four sensor units an A2-W kit takes; answers their IDs by slot. */
async function registerKitUnits(prefix = "SYN"): Promise<Record<string, string>> {
  await run("catalogue:import");
  const unit = async (type: string, flag: "serial" | "asset-tag", id: string) =>
    (await run("sensor:register-unit", { type, [flag]: id }, { json: true })).lines.map(
      (l) => JSON.parse(l) as { id: string },
    )[0]?.id ?? "";
  return {
    thermal: await unit("optris.pi-thermal", "serial", `${prefix}-T1`),
    acoustic: await unit("sorama.l642v-plus", "serial", `${prefix}-A1`),
    ultrasonic: await unit("generic.ultrasonic-microphone", "asset-tag", `${prefix}-U1`),
    visual: await unit("luxonis.oak-camera", "serial", `${prefix}-V1`),
  };
}

const members = (units: Record<string, string>) =>
  Object.entries(units).map(([slot, id]) => `${slot}=${id}`);

describe("catalogue:import (CUJ 1)", () => {
  it("stores the launch descriptors once, then reports them unchanged", async () => {
    expect((await run("catalogue:import")).lines[0]).toBe("5 stored, 0 unchanged");
    expect((await run("catalogue:import")).lines).toEqual(["0 stored, 5 unchanged"]);
    expect(await count("SELECT 1 FROM app.sensor_descriptors WHERE origin = 'release'")).toBe(5);
    const audit = await superuser.query<{ details: { command: string; origin: string } }>(
      "SELECT details FROM app.platform_audit_events WHERE action = 'sensors.descriptor.imported'",
    );
    expect(audit.rows).toHaveLength(5);
    expect(audit.rows[0]?.details).toMatchObject({
      command: "catalogue:import",
      origin: "release",
    });
  });

  it("stores nothing when one file is refused (all-or-nothing)", async () => {
    const descriptorsDir = dir({
      "a-camera.yaml": fixture("same.stored.yaml"),
      "b-broken.yaml": fixture("default-out-of-bounds.yaml"),
    });
    expect(await refusal(run("catalogue:import", {}, { descriptorsDir }))).toBe(
      "descriptor-invalid",
    );
    expect(await count("SELECT 1 FROM app.sensor_descriptors")).toBe(0);
  });

  it("refuses a kit type whose robot model is unknown", async () => {
    const descriptorsDir = dir({
      "camera.yaml": fixture("same.stored.yaml"),
      "kit.yaml": fixture("adds-robot-model.stored.yaml").replace("[A2-W]", "[X-99]"),
    });
    expect(await refusal(run("catalogue:import", {}, { descriptorsDir }))).toBe(
      "unknown-robot-model",
    );
  });

  it("refuses a changed file under a stored version", async () => {
    await run(
      "catalogue:import",
      {},
      { descriptorsDir: dir({ "c.yaml": fixture("same.stored.yaml") }) },
    );
    const changed = dir({ "c.yaml": fixture("changed-content.incoming.yaml") });
    expect(await refusal(run("catalogue:import", {}, { descriptorsDir: changed }))).toBe(
      "descriptor-conflict",
    );
  });
});

describe("catalogue:import --file - (CUJ 5)", () => {
  it("stores a local. descriptor as operator, and refuses any other ID", async () => {
    const local = fixture("same.stored.yaml").replace(
      "id: synthetic.camera",
      "id: local.synthetic-camera",
    );
    expect((await run("catalogue:import", { file: "-" }, { stdin: local })).lines[0]).toBe(
      "1 stored, 0 unchanged",
    );
    expect(
      await count(
        "SELECT 1 FROM app.sensor_descriptors WHERE id = 'local.synthetic-camera' AND origin = 'operator'",
      ),
    ).toBe(1);
    expect(
      await refusal(run("catalogue:import", { file: "-" }, { stdin: fixture("same.stored.yaml") })),
    ).toBe("descriptor-id-not-local");
  });
});

describe("units and kits (CUJ 2)", () => {
  it("registers units and a kit, assigns it, and refuses a second assignment", async () => {
    const units = await registerKitUnits();
    const kit = await run("sensor:register-kit", {
      type: "humanagi.a2w-inspection-kit",
      label: "A2-W kit 1",
      member: members(units),
    });
    const kitId = kit.lines[0] ?? "";
    await run("sensor:assign", { kit: "A2-W kit 1", tenant: seed.A.tenantId });
    const holder = await superuser.query<{ current_tenant_id: string }>(
      "SELECT current_tenant_id FROM app.sensor_platform_units WHERE id = $1",
      [kitId],
    );
    expect(holder.rows[0]?.current_tenant_id).toBe(seed.A.tenantId);
    expect(
      await count(
        "SELECT 1 FROM app.audit_events WHERE tenant_id = $1 AND action = 'sensors.platform_unit.assigned'",
        [seed.A.tenantId],
      ),
    ).toBe(1);
    expect(await refusal(run("sensor:assign", { kit: kitId, tenant: seed.B.tenantId }))).toBe(
      "unit-held",
    );
    // The microphone is registered by asset tag, with the descriptor's null vendor.
    const mic = await superuser.query<{ vendor: string | null; identifier_kind: string }>(
      "SELECT vendor, identifier_kind FROM app.sensor_units WHERE id = $1",
      [units["ultrasonic"]],
    );
    expect(mic.rows).toEqual([{ vendor: null, identifier_kind: "asset_tag" }]);
  });

  it("leaves an empty slot out of the snapshot", async () => {
    const units = await registerKitUnits();
    await run("sensor:register-kit", {
      type: "humanagi.a2w-inspection-kit",
      label: "Partial kit",
      member: [`thermal=${units["thermal"]}`],
    });
    await run("sensor:assign", { kit: "Partial kit", tenant: seed.A.tenantId });
    const snapshot = await superuser.query<{ snapshot: { slots: { slot: string }[] } }>(
      "SELECT snapshot FROM app.sensor_platform_assignments WHERE tenant_id = $1",
      [seed.A.tenantId],
    );
    expect(snapshot.rows[0]?.snapshot.slots.map((s) => s.slot)).toEqual(["thermal"]);
  });

  it("records --performed-by on the platform chain only, and the command always", async () => {
    const units = await registerKitUnits();
    await run("sensor:register-kit", {
      type: "humanagi.a2w-inspection-kit",
      label: "Labelled kit",
      member: members(units),
    });
    await run("sensor:assign", {
      kit: "Labelled kit",
      tenant: seed.A.tenantId,
      "performed-by": "Field team",
    });
    const platformRows = await superuser.query<{ details: Record<string, unknown> }>(
      "SELECT details FROM app.platform_audit_events WHERE action = 'sensors.platform_unit.assigned'",
    );
    expect(platformRows.rows[0]?.details).toMatchObject({
      command: "sensor:assign",
      performed_by: "Field team",
      tenant_id: seed.A.tenantId,
    });
    const tenantRows = await superuser.query<{ details: Record<string, unknown> }>(
      "SELECT details FROM app.audit_events WHERE tenant_id = $1 AND action = 'sensors.platform_unit.assigned'",
      [seed.A.tenantId],
    );
    expect(tenantRows.rows[0]?.details).not.toHaveProperty("performed_by");
    const commands = await superuser.query<{ c: string | null }>(
      "SELECT details->>'command' AS c FROM app.platform_audit_events WHERE action LIKE 'sensors.%'",
    );
    expect(commands.rows.every((r) => r.c !== null)).toBe(true);
  });

  it("answers each refusal the commands reach", async () => {
    const units = await registerKitUnits();
    expect(await refusal(run("sensor:register-unit", { type: "nope.sensor", serial: "X" }))).toBe(
      "unknown-type",
    );
    expect(
      await refusal(run("sensor:register-unit", { type: "optris.pi-thermal", serial: "syn-t1" })),
    ).toBe("unit-exists");
    const kitType = { type: "humanagi.a2w-inspection-kit" };
    expect(
      await refusal(
        run("sensor:register-kit", {
          ...kitType,
          label: "K",
          member: [`visual=${units["thermal"]}`],
        }),
      ),
    ).toBe("slot-mismatch");
    expect(
      await refusal(
        run("sensor:register-kit", { ...kitType, label: "K", member: ["thermal=nope"] }),
      ),
    ).toBe("unit-not-found");
    await run("sensor:register-kit", {
      ...kitType,
      label: "K",
      member: [`thermal=${units["thermal"]}`],
    });
    expect(await refusal(run("sensor:register-kit", { ...kitType, label: "K", member: [] }))).toBe(
      "label-taken",
    );
    expect(
      await refusal(
        run("sensor:register-kit", {
          ...kitType,
          label: "K2",
          member: [`thermal=${units["thermal"]}`],
        }),
      ),
    ).toBe("unit-in-kit");
    expect(await refusal(run("sensor:withdraw", { kit: "K" }))).toBe("not-assigned");
    expect(await refusal(run("sensor:assign", { kit: "K", tenant: "not-a-uuid" }))).toBe(
      "tenant-not-found",
    );
    await run("sensor:assign", { kit: "K", tenant: seed.A.tenantId });
    expect(await refusal(run("sensor:retire", { kit: "K" }))).toBe("unit-held");
    expect(await refusal(run("sensor:retire", { "sensor-unit": units["thermal"] ?? "" }))).toBe(
      "unit-held",
    );
    expect(
      await refusal(run("sensor:assign", { kit: "missing kit", tenant: seed.A.tenantId })),
    ).toBe("unit-not-found");
    // A kit cannot go to a tenant that is unknown or not active.
    await run("sensor:register-kit", { ...kitType, label: "K3", member: [] });
    expect(
      await refusal(
        run("sensor:assign", { kit: "K3", tenant: "6f0b9a0c-0000-4000-8000-00000000dead" }),
      ),
    ).toBe("tenant-not-found");
    await superuser.query("UPDATE app.tenants SET status = 'suspended' WHERE id = $1", [
      seed.B.tenantId,
    ]);
    expect(await refusal(run("sensor:assign", { kit: "K3", tenant: seed.B.tenantId }))).toBe(
      "tenant-not-active",
    );
  });

  it("copies the vendor from the descriptor: null only for a type that lists /vendor as unconfirmed", async () => {
    const units = await registerKitUnits();
    const vendors = await superuser.query<{ id: string; vendor: string | null }>(
      "SELECT id, vendor FROM app.sensor_units WHERE id = ANY($1::uuid[])",
      [[units["thermal"], units["ultrasonic"]]],
    );
    const vendorOf = (id: string | undefined) => vendors.rows.find((r) => r.id === id)?.vendor;
    expect(vendorOf(units["thermal"])).toBe("Optris");
    // generic.ultrasonic-microphone lists /vendor as unconfirmed; the validator refuses a null
    // vendor on any other type (fixture null-vendor-not-listed).
    expect(vendorOf(units["ultrasonic"])).toBeNull();
  });

  it("retires a unit, and its identifier can then be registered again", async () => {
    const units = await registerKitUnits();
    await run("sensor:retire", { "sensor-unit": units["thermal"] ?? "" });
    expect(await refusal(run("sensor:retire", { "sensor-unit": units["thermal"] ?? "" }))).toBe(
      "unit-retired",
    );
    await run("sensor:register-unit", { type: "optris.pi-thermal", serial: "SYN-T1" });
  });

  it("swaps a camera by the §5.1 path; the old assignment keeps its snapshot", async () => {
    const units = await registerKitUnits();
    const kitType = { type: "humanagi.a2w-inspection-kit" };
    await run("sensor:register-kit", { ...kitType, label: "A2-W kit 1", member: members(units) });
    await run("sensor:assign", { kit: "A2-W kit 1", tenant: seed.A.tenantId });
    const withdrawn = await run("sensor:withdraw", { kit: "A2-W kit 1" });
    const oldAssignment = withdrawn.lines[0] ?? "";
    await run("sensor:retire", { kit: "A2-W kit 1" });
    await run("sensor:retire", { "sensor-unit": units["thermal"] ?? "" });
    const replacement =
      (await run("sensor:register-unit", { type: "optris.pi-thermal", serial: "SYN-T2" }))
        .lines[0] ?? "";
    await run("sensor:register-kit", {
      ...kitType,
      label: "A2-W kit 1",
      member: members({ ...units, thermal: replacement }),
    });
    await run("sensor:assign", { kit: "A2-W kit 1", tenant: seed.A.tenantId });
    const snapshots = await superuser.query<{ id: string; thermal: string }>(
      `SELECT id, (SELECT s->>'identifier' FROM jsonb_array_elements(snapshot->'slots') s
                   WHERE s->>'slot' = 'thermal') AS thermal
       FROM app.sensor_platform_assignments WHERE tenant_id = $1 ORDER BY assigned_at`,
      [seed.A.tenantId],
    );
    expect(snapshots.rows.map((r) => r.thermal)).toEqual(["SYN-T1", "SYN-T2"]);
    expect(snapshots.rows[0]?.id).toBe(oldAssignment);
  });
});
