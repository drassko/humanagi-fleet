// The dev fleet's registration (F-10, Technical Plan §11): `pnpm dev:fleet`
// runs this in the tools-profile `dev-fleet` container on the internal network.
// Dev only, with the dev robot CA; never part of an install.
//
//   dev-fleet.ts --tenant <name or id> [--scene <file> | --robots <n> [--kits]] [--site <name>] [--prefix <p>]
//
// It finds the tenant, creates the site "Dev fleet" if missing, and registers
// the scene's robots there the way F-07's enrollment does: the tenant's first
// tenant admin is created_by and issued_by, one used enrollment token per
// robot, and the audit rows robots.robot.registered and
// robots.certificate.issued with actor system. It writes each robot's
// certificate and key, root.pem and robots.json to /out for robot-sim's --fleet
// mode, and publishes robot.certificate.changed. Running it again reuses the
// robots, and their certificates while /out still holds them.
//
// Sensor kits (F-11, item 26): with a scene, and with --robots only when --kits
// is given, every A2-W inspection robot but the last gets a kit, and one spare
// kit is assigned to the tenant but not attached. Kits are registered and
// assigned through the sensor host commands (platform chain) and attached
// through app.attach_sensor_kit (tenant chain). The names are SYNTHETIC, made
// up here, not real hardware: kit labels "DEV <tenant8> <robot name>" and
// "DEV <tenant8> spare", sensor serials "SYN-<tenant8>-<robot name>-<slot>"
// (an asset tag of the same form for the microphone, which has no vendor), where
// tenant8 is the first eight characters of the tenant ID. A run again reuses a
// kit or sensor unit with the same label or identifier. The catalogue must be
// imported first (`pnpm catalogue:import`).
import { createHash, randomUUID } from "node:crypto";
import {
  chownSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { PgLiveBus } from "@humanagi/db";
import type { SensorPlatformType, SensorType } from "@humanagi/sensor-schema";
import { LAUNCH_DESCRIPTORS_DIR } from "@humanagi/sensor-schema/node";
import { readScene, type SceneRobot } from "@humanagi/robot-sim";
import { createDb, type Query } from "../src/db/index.js";
import { createPlatformDb, type PlatformDb } from "../src/db/platform.js";
import { findKit, latestDescriptor, listCatalogue } from "../src/db/sensors-platform.js";
import {
  runSensorCommand,
  type SensorCommand,
  type SensorValues,
} from "../src/provision/sensors.js";
import { endCurrentCertificate } from "../src/robots/store.js";
import {
  seedCertificate,
  seedRobotWithCertificate,
} from "../test/db/fixtures/synthetic/tenants.js";
import { connect, dbConfig } from "../test/db/support/connections.js";
import { issueFor } from "../test/link/support.js";

const DEFAULT_SCENE = new URL(
  "../../../packages/robot-sim/fixtures/synthetic/dev-fleet/dev-fleet.json",
  import.meta.url,
).pathname;
const OUT = process.env["LINK_OUT_DIR"] ?? "/out";
/** F-14a: the dev map, fixture site A (real data, input 5), imported by hand on the Maps page. */
const SITE_A_CLOUD = new URL(
  "../../../packages/shared/fixtures/maps/site-a/cloud.pcd",
  import.meta.url,
);
const MAP_FILE = "map.json";

/**
 * Writes map.json (`{version}`, the site's current version) when the site's
 * current Map has fixture site A's point cloud (the same SHA-256); otherwise
 * removes an old map.json and says how to get one.
 */
async function writeMapFile(
  db: ReturnType<typeof createDb>,
  context: Parameters<ReturnType<typeof createDb>["tx"]>[0],
  siteId: string,
): Promise<void> {
  const sha = createHash("sha256").update(readFileSync(SITE_A_CLOUD)).digest();
  const current = await db.tx(context, async (q: Query) =>
    q.query<{ number: number; sha256: Buffer }>(
      `SELECT v.number, b.sha256 FROM app.site_maps sm
       JOIN app.maps m ON m.id = sm.current_map_id
       JOIN app.map_versions v ON v.id = m.current_version_id
       JOIN app.map_bases b ON b.id = v.base_id
       WHERE sm.site_id = $1`,
      [siteId],
    ),
  );
  const row = current[0];
  const path = join(OUT, MAP_FILE);
  if (row !== undefined && Buffer.from(row.sha256).equals(sha)) {
    writeFileSync(path, `${JSON.stringify({ version: row.number })}\n`);
    console.log(
      `dev-fleet: robots walk fixture site A's graph, reporting map version ${row.number}`,
    );
    return;
  }
  rmSync(path, { force: true });
  console.log(
    "dev-fleet: Import packages/shared/fixtures/maps/site-a on the Maps page to see robots move on a map",
  );
}
const REGISTRY_FILE = "registry.json";

/**
 * F-18a: writes registry.json, the map registry the dev robots report: one
 * entry for the site's current Map when it has a robot map ID (the point cloud
 * file names are synthetic; dispatch checks only the map ID). Without one the
 * registry is empty, and dispatch says the map is not on the robot.
 */
async function writeRegistryFile(
  db: ReturnType<typeof createDb>,
  context: Parameters<ReturnType<typeof createDb>["tx"]>[0],
  siteId: string,
): Promise<void> {
  const rows = await db.tx(context, async (q: Query) =>
    q.query<{ robot_map_id: string | null }>(
      `SELECT m.robot_map_id::text AS robot_map_id FROM app.site_maps sm
       JOIN app.maps m ON m.id = sm.current_map_id WHERE sm.site_id = $1`,
      [siteId],
    ),
  );
  const mapId = rows[0]?.robot_map_id ?? null;
  const entries =
    mapId === null ? [] : [{ mapId, pcdFile: "cloud.pcd", pcdDir: "/home/unitree/maps/dev-fleet" }];
  writeFileSync(join(OUT, REGISTRY_FILE), `${JSON.stringify(entries, null, 2)}\n`);
  console.log(
    mapId === null
      ? "dev-fleet: the site's current Map has no robot map ID; robots report an empty map registry"
      : `dev-fleet: robots report the site's current Map (${mapId}) in their map registry`,
  );
}

const CA_DIR = process.env["ROBOT_CA_DIR"] ?? "/etc/humanagi/robot-ca";
const KIT_TYPE = "humanagi.a2w-inspection-kit";
const LABEL_MAX = 64;

type Wanted = Pick<SceneRobot, "name" | "model" | "role">;

export interface Registered {
  name: string;
  robotId: string;
  siteId: string;
}

function usage(message: string): never {
  console.error(`dev-fleet: ${message}`);
  console.error(
    "usage: dev-fleet.ts --tenant <name or id> [--scene <file> | --robots <n> [--kits]] [--site <name>] [--prefix <p>]",
  );
  process.exit(2);
}

/** The robots to register: the scene's, or `count` idle inspection robots. */
function wanted(values: { scene?: string; robots?: string; prefix?: string }): Wanted[] {
  if (values.robots !== undefined) {
    if (values.scene !== undefined) usage("give --scene or --robots, not both");
    const count = Number(values.robots);
    if (!Number.isInteger(count) || count < 1 || count > 500) usage("--robots is 1 to 500");
    const prefix = values.prefix ?? "DEV";
    return Array.from({ length: count }, (_, i) => ({
      name: `${prefix}-${String(i + 1).padStart(3, "0")}`,
      model: "A2-W",
      role: "inspection" as const,
    }));
  }
  return readScene(values.scene ?? DEFAULT_SCENE).robots;
}

/** Files and folders under `dir` owned by the host user (LINK_OUT_OWNER, uid:gid). */
function chownTree(dir: string, owner: string | undefined): void {
  if (!owner) return;
  const [uid, gid] = owner.split(":").map(Number);
  if (uid === undefined || gid === undefined || Number.isNaN(uid) || Number.isNaN(gid)) return;
  const walk = (path: string): void => {
    chownSync(path, uid, gid);
    if (statSync(path).isDirectory()) for (const name of readdirSync(path)) walk(join(path, name));
  };
  walk(dir);
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      tenant: { type: "string" },
      scene: { type: "string" },
      robots: { type: "string" },
      site: { type: "string", default: "Dev fleet" },
      prefix: { type: "string" },
      kits: { type: "boolean", default: false },
    },
    allowPositionals: false,
  });
  if (!values.tenant) usage("--tenant is required");
  const robots = wanted(values);
  const seedKits = values.robots === undefined || values.kits;

  // The tenant, by name or ID, through the platform login (tenant aliases
  // live only in Keycloak).
  const platform = await connect("humanagi_platform");
  let tenant: { id: string; name: string } | undefined;
  try {
    const r = await platform.query<{ id: string; name: string }>(
      "SELECT id, name FROM app.tenants WHERE (id::text = $1 OR name = $1) AND status = 'active'",
      [values.tenant],
    );
    tenant = r.rows[0];
  } finally {
    await platform.end();
  }
  if (!tenant) {
    console.error(`dev-fleet: no active tenant named or with ID "${values.tenant}"`);
    return 1;
  }

  let platformDb: PlatformDb | undefined;
  if (seedKits) {
    platformDb = createPlatformDb(dbConfig("humanagi_platform"), {
      applicationName: "humanagi-dev-fleet",
    });
    const kitType = await platformDb.platformTx(
      { requestId: `dev-fleet-${randomUUID()}`, actor: { kind: "system" } },
      (q) => latestDescriptor(q, KIT_TYPE),
    );
    if (kitType === null) {
      await platformDb.close();
      console.error("dev-fleet: the sensor catalogue is empty. Run `pnpm catalogue:import` first");
      return 1;
    }
  }

  const db = createDb(dbConfig("humanagi_api"), { max: 2 });
  const bus = new PgLiveBus(dbConfig("humanagi_api"), { applicationName: "humanagi-dev-fleet" });
  const tenantId = tenant.id;
  const ctx = () => ({
    tenantId,
    requestId: `dev-fleet-${randomUUID()}`,
    actor: { kind: "system" as const },
  });
  try {
    const admin = await db.tx(ctx(), async (q: Query) => {
      const rows = await q.query<{ person_id: string }>(
        `SELECT person_id FROM app.role_grants WHERE role = 'tenant_admin'
         ORDER BY created_at, id LIMIT 1`,
      );
      return rows[0]?.person_id;
    });
    if (!admin) {
      console.error(`dev-fleet: tenant "${tenant.name}" has no tenant admin`);
      return 1;
    }

    const siteName = values.site;
    const siteId = await db.tx(ctx(), async (q: Query) => {
      const found = await q.query<{ id: string }>("SELECT id FROM app.sites WHERE name = $1", [
        siteName,
      ]);
      if (found[0]) return found[0].id;
      const created = await q.query<{ id: string }>(
        "INSERT INTO app.sites (tenant_id, name, timezone) VALUES (app.current_tenant(), $1, 'UTC') RETURNING id",
        [siteName],
      );
      const id = created[0]?.id;
      if (!id) throw new Error("site insert returned no row");
      q.audit({
        action: "sites.site.created",
        target: { kind: "site", id },
        details: { site_id: id },
      });
      return id;
    });

    mkdirSync(join(OUT, "robots"), { recursive: true });
    copyFileSync(join(CA_DIR, "root.pem"), join(OUT, "root.pem"));
    const registered: Registered[] = [];
    let issuedCount = 0;
    for (const want of robots) {
      const robotId = await db.tx(ctx(), async (q: Query) => {
        const existing = await q.query<{ id: string; current_certificate_id: string | null }>(
          "SELECT id, current_certificate_id FROM app.robots WHERE site_id = $1 AND name = $2 AND retired_at IS NULL",
          [siteId, want.name],
        );
        const found = existing[0];
        const outDir = (id: string) => join(OUT, "robots", id);
        if (
          found &&
          found.current_certificate_id &&
          existsSync(join(outDir(found.id), "cert.pem"))
        ) {
          return found.id; // reused, with its certificate
        }
        const id = found?.id ?? randomUUID();
        const { issued, files } = await issueFor(tenantId, id);
        let superseded: string | null = null;
        let stored: { certificateId: string; tokenId: string };
        if (found) {
          superseded = await endCurrentCertificate(q, id, "superseded", admin);
          stored = await seedCertificate(q, tenantId, id, admin, issued);
        } else {
          stored = await seedRobotWithCertificate(
            q,
            tenantId,
            siteId,
            admin,
            id,
            want.name,
            issued,
            {
              role: want.role,
              modelCode: want.model,
            },
          );
          const model = await q.query<{ model_id: string }>(
            "SELECT model_id FROM app.robots WHERE id = $1",
            [id],
          );
          q.audit({
            action: "robots.robot.registered",
            target: { kind: "robot", id },
            details: { site_id: siteId, model_id: model[0]?.model_id ?? "", role: want.role },
          });
        }
        q.audit({
          action: "robots.certificate.issued",
          target: { kind: "robot", id },
          details: {
            certificate_id: stored.certificateId,
            serial_hex: issued.serialHex,
            fingerprint_sha256: issued.fingerprintSha256.toString("hex"),
            not_after: issued.notAfter.toISOString(),
            token_id: stored.tokenId,
            superseded_certificate_id: superseded,
          },
        });
        await bus.publish(
          {
            v: 1,
            type: "robot.certificate.changed",
            tenantId,
            siteId,
            robotId: id,
            at: new Date().toISOString(),
          },
          q,
        );
        mkdirSync(outDir(id), { recursive: true });
        copyFileSync(files.cert, join(outDir(id), "cert.pem"));
        copyFileSync(files.key, join(outDir(id), "key.pem"));
        issuedCount += 1;
        return id;
      });
      registered.push({ name: want.name, robotId, siteId });
    }
    writeFileSync(join(OUT, "robots.json"), `${JSON.stringify(registered, null, 2)}\n`);
    // F-14a (§10): in scene mode, when the site's current Map is fixture site
    // A's point cloud, the robots walk its graph and report its version.
    if (values.robots === undefined) {
      await writeMapFile(db, ctx(), siteId);
      await writeRegistryFile(db, ctx(), siteId);
    }
    chownTree(OUT, process.env["LINK_OUT_OWNER"]);
    console.log(
      `dev-fleet: ${registered.length} robot(s) at "${siteName}" of tenant "${tenant.name}" ` +
        `(${issuedCount} certificate(s) issued); files in ${OUT}`,
    );

    if (platformDb !== undefined) {
      const inspection = robots.flatMap((want, i) => {
        const r = registered[i];
        return want.model === "A2-W" && want.role === "inspection" && r ? [r] : [];
      });
      const kits = new KitSeeder(platformDb, tenantId);
      let attached = 0;
      for (const r of inspection.slice(0, -1)) {
        const assignmentId = await kits.ensure(r.name);
        if (assignmentId === null) continue;
        const created = await db.tx({ ...ctx(), personId: admin }, async (q: Query) => {
          const held = await q.query(
            `SELECT 1 FROM app.sensor_attachments
               WHERE detached_at IS NULL AND (robot_id = $1 OR assignment_id = $2)`,
            [r.robotId, assignmentId],
          );
          if (held.length > 0) return false; // attached on an earlier run
          const rows = await q.query<{ out_created: boolean }>(
            "SELECT out_created FROM app.attach_sensor_kit($1::uuid, $2::uuid, $3::uuid)",
            [siteId, r.robotId, assignmentId],
          );
          if (rows[0]?.out_created !== true) return false;
          q.audit({
            action: "sensors.platform_unit.attached",
            target: { kind: "robot", id: r.robotId },
            details: { assignment_id: assignmentId, site_id: siteId },
          });
          await bus.publish(
            {
              v: 1,
              type: "robot.sensors.changed",
              tenantId,
              siteId,
              robotId: r.robotId,
              at: new Date().toISOString(),
            },
            q,
          );
          return true;
        });
        if (created) attached += 1;
      }
      await kits.ensure("spare");
      console.log(
        `dev-fleet: ${Math.max(inspection.length - 1, 0)} sensor kit(s) for A2-W inspection robots ` +
          `(${attached} attached now) and one spare kit`,
      );
    }
    return 0;
  } finally {
    await bus.close();
    await db.close();
    await platformDb?.close();
  }
}

/**
 * Registers and assigns the dev kits through the sensor host commands; each
 * answers its JSON line, as `--json` prints it.
 */
class KitSeeder {
  private readonly tenant8: string;

  constructor(
    private readonly platformDb: PlatformDb,
    private readonly tenantId: string,
  ) {
    this.tenant8 = tenantId.slice(0, 8);
  }

  /** The current assignment of the kit for `name`, made if missing; null when another tenant holds it. */
  async ensure(name: string): Promise<string | null> {
    const prefix = `DEV ${this.tenant8} `;
    const label = prefix + name.slice(0, LABEL_MAX - prefix.length);
    let kit = await this.read((q) => findKit(q, label));
    if (kit === null) {
      const members = await this.members(name);
      await this.run("sensor:register-kit", { type: KIT_TYPE, label, member: members });
      kit = await this.read((q) => findKit(q, label));
      if (kit === null) throw new Error(`kit "${label}" not found after registering it`);
    }
    if (kit.currentTenantId !== null && kit.currentTenantId !== this.tenantId) {
      console.error(`dev-fleet: kit "${label}" is held by another tenant; skipped`);
      return null;
    }
    if (kit.currentAssignmentId !== null) return kit.currentAssignmentId;
    const out = (await this.run("sensor:assign", { kit: kit.id, tenant: this.tenantId })) as {
      assignmentId: string;
    };
    return out.assignmentId;
  }

  /** `<slot>=<sensor unit id>` for every slot, reusing units with the same identifier. */
  private async members(name: string): Promise<string[]> {
    const { kitType, slotTypes, catalogue } = await this.read(async (q) => {
      const kitType = (await latestDescriptor(q, KIT_TYPE))?.body as SensorPlatformType;
      const slotTypes = new Map<string, SensorType>();
      for (const s of kitType.slots) {
        const d = await latestDescriptor(q, s.sensorType.id, s.sensorType.major);
        if (d === null) throw new Error(`sensor type ${s.sensorType.id} is not in the catalogue`);
        slotTypes.set(s.slot, d.body as SensorType);
      }
      return { kitType, slotTypes, catalogue: await listCatalogue(q) };
    });
    const members: string[] = [];
    for (const s of kitType.slots) {
      const identifier = `SYN-${this.tenant8}-${name}-${s.slot}`;
      const reuse = catalogue.sensorUnits.find(
        (u) => !u.retired && u.type === s.sensorType.id && u.identifier === identifier,
      );
      let unitId = reuse?.id;
      if (unitId === undefined) {
        const byTag = slotTypes.get(s.slot)?.vendor === null;
        const out = (await this.run("sensor:register-unit", {
          type: s.sensorType.id,
          [byTag ? "asset-tag" : "serial"]: identifier,
        })) as { id: string };
        unitId = out.id;
      }
      members.push(`${s.slot}=${unitId}`);
    }
    return members;
  }

  private read<T>(fn: (q: Query) => Promise<T>): Promise<T> {
    return this.platformDb.platformTx(
      { requestId: `dev-fleet-${randomUUID()}`, actor: { kind: "system" } },
      fn,
    );
  }

  private async run(command: SensorCommand, values: SensorValues): Promise<unknown> {
    let line = "";
    await runSensorCommand(command, values, {
      platformDb: this.platformDb,
      stdin: "",
      out: (l) => {
        line = l;
      },
      requestId: `cli:${command}:${randomUUID()}`,
      descriptorsDir: LAUNCH_DESCRIPTORS_DIR,
      json: true,
    });
    return JSON.parse(line) as unknown;
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`dev-fleet: ${(err as Error).message}`);
    process.exit(1);
  },
);
