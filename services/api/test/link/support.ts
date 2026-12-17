// Support for the link stack tests (F-08 §14): run by the robot-link-test
// container on the internal network, against the real robot-link, api and
// PostgreSQL. Dev and CI only. Robot certificates are issued here with the
// signer core and the dev robot CA's intermediate, then stored as each robot's
// current certificate; the Docker socket controls the stack.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { issueRobotCertificate } from "@humanagi/robot-identity";
import { makeTestCsr } from "@humanagi/robot-identity/testing";
import { SimRobot } from "@humanagi/robot-sim";
import { PgLiveBus } from "@humanagi/db";
import type { LiveEvent } from "@humanagi/shared/live";
import { createDb, type Db } from "../../src/db/index.js";
import {
  SEED,
  seedMembership,
  seedPerson,
  seedRobotWithCertificate,
  seedSite,
  seedTenant,
} from "../db/fixtures/synthetic/tenants.js";
import { connect, dbConfig } from "../db/support/connections.js";

export const ROBOT_LINK = process.env["ROBOT_LINK_TARGET"] ?? "robot-link:8443";
const CA_DIR = process.env["ROBOT_CA_DIR"] ?? "/etc/humanagi/robot-ca";
const PROJECT = process.env["COMPOSE_PROJECT"] ?? "humanagi";

export interface LinkRobot {
  tenantId: string;
  siteId: string;
  robotId: string;
  /** PEM files for SimRobot: the certificate (with the intermediate), its key and the robot root. */
  files: { cert: string; key: string; ca: string };
  fingerprint: Buffer;
}

export interface Fleet {
  tenantId: string;
  siteId: string;
  personId: string;
  robots: LinkRobot[];
}

export interface Clients {
  superuser: pg.Client;
  platform: pg.Client;
  db: Db;
  close(): Promise<void>;
}

export async function clients(): Promise<Clients> {
  const superuser = await connect("postgres");
  const platform = await connect("humanagi_platform");
  const db = createDb(dbConfig("humanagi_api"), { max: 4 });
  return {
    superuser,
    platform,
    db,
    async close() {
      await db.close();
      await platform.end();
      await superuser.end();
    },
  };
}

const ca = () => ({
  certPem: readFileSync(join(CA_DIR, "intermediate.pem"), "utf8"),
  keyPem: readFileSync(join(CA_DIR, "intermediate.key"), "utf8"),
});

/** Issues a certificate for a robot and writes its files; returns them with the issued record. */
export async function issueFor(tenantId: string, robotId: string) {
  const dir = mkdtempSync(join(tmpdir(), "link-robot-"));
  const signer = ca();
  const csr = await makeTestCsr();
  const issued = await issueRobotCertificate({ csrPem: csr.csrPem, tenantId, robotId, ca: signer });
  const files = {
    cert: join(dir, "cert.pem"),
    key: join(dir, "key.pem"),
    ca: join(dir, "root.pem"),
  };
  writeFileSync(files.cert, `${issued.certificatePem.trim()}\n${signer.certPem.trim()}\n`);
  writeFileSync(files.key, csr.keyPem, { mode: 0o600 });
  writeFileSync(files.ca, readFileSync(join(CA_DIR, "root.pem")));
  return { issued, files };
}

/** A fresh tenant with one site and `count` robots, each with a real current certificate. */
export async function seedFleet(c: Clients, count: number, label = "link"): Promise<Fleet> {
  const tenantId = await seedTenant(
    c.platform,
    `Link ${label} ${randomUUID()} (synthetic)`,
    `org-${randomUUID()}`,
  );
  const personId = await seedPerson(c.platform, "Link Admin (synthetic)");
  const robots: LinkRobot[] = [];
  const ctx = { tenantId, requestId: randomUUID(), actor: { kind: "system" as const } };
  const siteId = await c.db.tx(
    ctx,
    async (q) => {
      await seedMembership(q, tenantId, personId);
      return seedSite(q, tenantId, `Link site ${label}`);
    },
    SEED,
  );
  const issued = await Promise.all(
    Array.from({ length: count }, async () => {
      const robotId = randomUUID();
      return { robotId, ...(await issueFor(tenantId, robotId)) };
    }),
  );
  await c.db.tx(
    { ...ctx, requestId: randomUUID() },
    async (q) => {
      for (const [i, r] of issued.entries()) {
        await seedRobotWithCertificate(
          q,
          tenantId,
          siteId,
          personId,
          r.robotId,
          `L-${i + 1}`,
          r.issued,
        );
        robots.push({
          tenantId,
          siteId,
          robotId: r.robotId,
          files: r.files,
          fingerprint: r.issued.fingerprintSha256,
        });
      }
    },
    SEED,
  );
  await certificatesChanged(robots[0]);
  return { tenantId, siteId, personId, robots };
}

/**
 * Publishes robot.certificate.changed, as api does when it issues, revokes or
 * retires a certificate (F-07), so robot-link reloads its list at once.
 */
export async function certificatesChanged(r: LinkRobot | undefined): Promise<void> {
  if (!r) return;
  const bus = new PgLiveBus(dbConfig("humanagi_api"), {
    applicationName: "humanagi-link-test-pub",
  });
  try {
    await bus.publish({
      v: 1,
      type: "robot.certificate.changed",
      tenantId: r.tenantId,
      siteId: r.siteId,
      robotId: r.robotId,
      at: new Date().toISOString(),
    });
  } finally {
    await bus.close();
  }
  // robot-link debounces the reload by 200 ms.
  await sleep(1_000);
}

/** A SimRobot dialling the real robot-link. */
export function simRobot(r: LinkRobot, opts: { positionHz?: number } = {}): SimRobot {
  return new SimRobot({
    target: ROBOT_LINK,
    serverName: "robot-link",
    ...r.files,
    robotId: r.robotId,
    tenantId: r.tenantId,
    positionHz: opts.positionHz ?? 0,
    reconnectMinMs: 500,
    log: () => undefined,
  });
}

/** Robot IDs whose presence row says connected and online now. */
export async function onlineRobots(superuser: pg.Client, robotIds: string[]): Promise<Set<string>> {
  const r = await superuser.query<{ robot_id: string }>(
    `SELECT robot_id FROM app.robot_presence
     WHERE robot_id = ANY($1::uuid[]) AND connected AND online_until > now()`,
    [robotIds],
  );
  return new Set(r.rows.map((x) => x.robot_id));
}

/** A LiveBus subscriber as api, collecting events (F-09). */
export async function liveEvents(): Promise<{
  events: { at: number; event: LiveEvent }[];
  bus: PgLiveBus;
}> {
  const bus = new PgLiveBus(dbConfig("humanagi_api"), {
    applicationName: "humanagi-link-test-live",
  });
  const events: { at: number; event: LiveEvent }[] = [];
  bus.subscribe(
    (event) => events.push({ at: Date.now(), event }),
    () => undefined,
  );
  await bus.start();
  return { events, bus };
}

// The Docker socket (tools profile only; ADR-0045's test-only exception).

function containerOf(service: string): string {
  const id = execFileSync("docker", [
    "ps",
    "-q",
    "--filter",
    `label=com.docker.compose.project=${PROJECT}`,
    "--filter",
    `label=com.docker.compose.service=${service}`,
  ])
    .toString()
    .trim()
    .split("\n")[0];
  if (!id) throw new Error(`no running container for ${service}`);
  return id;
}

export function docker(action: "restart" | "stop" | "start", service: string): void {
  execFileSync("docker", [action, containerOf(service)], { stdio: "pipe" });
}

/** robot-link's log lines since `sinceIso`, parsed. */
export function robotLinkLogs(sinceIso: string): Record<string, unknown>[] {
  const out = execFileSync("docker", ["logs", "--since", sinceIso, containerOf("robot-link")], {
    maxBuffer: 64 * 1024 * 1024,
  }).toString();
  return out
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function until(
  check: () => Promise<boolean> | boolean,
  timeoutMs: number,
): Promise<number> {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out after ${timeoutMs} ms`);
    await sleep(100);
  }
  return Date.now() - started;
}
