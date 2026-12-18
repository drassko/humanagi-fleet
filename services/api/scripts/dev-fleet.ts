// The dev fleet's registration (F-10, Technical Plan §11): `pnpm dev:fleet`
// runs this in the tools-profile `dev-fleet` container on the internal network.
// Dev only, with the dev robot CA; never part of an install.
//
//   dev-fleet.ts --tenant <name or id> [--scene <file> | --robots <n>] [--site <name>] [--prefix <p>]
//
// It finds the tenant, creates the site "Dev fleet" if missing, and registers
// the scene's robots there the way F-07's enrollment does: the tenant's first
// tenant admin is created_by and issued_by, one used enrollment token per
// robot, and the audit rows robots.robot.registered and
// robots.certificate.issued with actor system. It writes each robot's
// certificate and key, root.pem and robots.json to /out for robot-sim's --fleet
// mode, and publishes robot.certificate.changed. Running it again reuses the
// robots, and their certificates while /out still holds them.
import { randomUUID } from "node:crypto";
import {
  chownSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { PgLiveBus } from "@humanagi/db";
import { readScene, type SceneRobot } from "@humanagi/robot-sim";
import { createDb, type Query } from "../src/db/index.js";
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
const CA_DIR = process.env["ROBOT_CA_DIR"] ?? "/etc/humanagi/robot-ca";

type Wanted = Pick<SceneRobot, "name" | "model" | "role">;

export interface Registered {
  name: string;
  robotId: string;
  siteId: string;
}

function usage(message: string): never {
  console.error(`dev-fleet: ${message}`);
  console.error(
    "usage: dev-fleet.ts --tenant <name or id> [--scene <file> | --robots <n>] [--site <name>] [--prefix <p>]",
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
    },
    allowPositionals: false,
  });
  if (!values.tenant) usage("--tenant is required");
  const robots = wanted(values);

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
    chownTree(OUT, process.env["LINK_OUT_OWNER"]);
    console.log(
      `dev-fleet: ${registered.length} robot(s) at "${siteName}" of tenant "${tenant.name}" ` +
        `(${issuedCount} certificate(s) issued); files in ${OUT}`,
    );
    return 0;
  } finally {
    await bus.close();
    await db.close();
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`dev-fleet: ${(err as Error).message}`);
    process.exit(1);
  },
);
