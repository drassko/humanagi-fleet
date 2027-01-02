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
import { SimRobot, type SimRobotOptions } from "@humanagi/robot-sim";
import { PgLiveBus } from "@humanagi/db";
import type { LiveEvent } from "@humanagi/shared/live";
import { hashSessionId } from "../../src/auth/session.js";
import { createDb, type Db } from "../../src/db/index.js";
import {
  SEED,
  seedGrant,
  seedMembership,
  seedPerson,
  seedRobotWithCertificate,
  seedSite,
  seedTenant,
} from "../db/fixtures/synthetic/tenants.js";
import { connect, dbConfig } from "../db/support/connections.js";

export const ROBOT_LINK = process.env["ROBOT_LINK_TARGET"] ?? "robot-link:8443";
/** api on the internal network: commands go through it, as the console's do (F-08 §14). */
const API = process.env["API_TARGET"] ?? "https://api:8443";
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
export function simRobot(
  r: LinkRobot,
  opts: Partial<
    Pick<
      SimRobotOptions,
      "positionHz" | "inventory" | "waypointMs" | "setup" | "delivery" | "reportSteps"
    >
  > = {},
): SimRobot {
  return new SimRobot({
    target: ROBOT_LINK,
    serverName: "robot-link",
    ...r.files,
    robotId: r.robotId,
    tenantId: r.tenantId,
    positionHz: 0,
    reconnectMinMs: 500,
    log: () => undefined,
    ...opts,
  });
}

// --- commands through api (build phase 3) -----------------------------------

export interface CommandRow {
  state: string;
  reject_reason: string | null;
  mission_result: string | null;
  correlation_id: string;
}

export interface Operator {
  /** POSTs a command; returns the status, the body and the correlation ID sent. */
  post(
    robot: LinkRobot,
    body: Record<string, unknown>,
  ): Promise<{ status: number; body: Record<string, unknown>; correlationId: string }>;
  state(robot: LinkRobot): Promise<Record<string, unknown>>;
  /** Another console session for the same person: its own 30-a-minute command budget. */
  another(): Promise<Operator>;
}

/**
 * An operator at the fleet's site with a console session written directly
 * (as audit-coverage's drivers do), calling the real api container.
 */
export async function operator(c: Clients, fleet: Fleet): Promise<Operator> {
  await grantOperator(c, fleet);
  return session(c, fleet);
}

/** Grants the fleet's person the operator role at the fleet's site. */
export async function grantOperator(c: Clients, fleet: Fleet): Promise<void> {
  await c.db.tx(
    { tenantId: fleet.tenantId, requestId: randomUUID(), actor: { kind: "system" } },
    (q) => seedGrant(q, fleet.tenantId, fleet.personId, "operator", fleet.siteId),
    SEED,
  );
}

/**
 * A console session row for the fleet's person, written directly; returns the
 * cookie and the tenant context header a console request carries.
 */
export async function consoleSession(
  c: Clients,
  fleet: Pick<Fleet, "tenantId" | "personId">,
): Promise<{ cookie: string; context: string }> {
  const cookie = randomUUID();
  const now = new Date();
  await c.db.sessionCreate({
    idHash: hashSessionId(cookie),
    personId: fleet.personId,
    authority: "tenant",
    tenantId: fleet.tenantId,
    orgAlias: "link-org",
    kcSid: randomUUID(),
    stepUpAt: null,
    now,
    expiresAt: new Date(now.getTime() + 3_600_000),
  });
  return { cookie: `__Host-hf_session=${cookie}`, context: `tenant:${fleet.tenantId}` };
}

/** A console session for the fleet's person, calling the real api container. */
async function session(c: Clients, fleet: Fleet): Promise<Operator> {
  const { cookie, context } = await consoleSession(c, fleet);
  const headers = {
    cookie,
    "x-hf-context": context,
    "sec-fetch-site": "same-origin",
  };
  const base = (r: LinkRobot) => `${API}/v1/sites/${r.siteId}/robots/${r.robotId}`;
  return {
    async post(robot, body) {
      const correlationId = `link-${randomUUID()}`;
      const res = await fetch(`${base(robot)}/commands`, {
        method: "POST",
        headers: {
          ...headers,
          "content-type": "application/json",
          "x-correlation-id": correlationId,
        },
        body: JSON.stringify({ commandId: randomUUID(), ...body }),
      });
      return {
        status: res.status,
        body: (await res.json()) as Record<string, unknown>,
        correlationId,
      };
    },
    async state(robot) {
      const res = await fetch(`${base(robot)}/state`, { headers });
      if (res.status !== 200) throw new Error(`state read answered ${res.status}`);
      return (await res.json()) as Record<string, unknown>;
    },
    another: () => session(c, fleet),
  };
}

/** A command's row, read as the superuser. */
export async function commandRow(
  superuser: pg.Client,
  id: string,
): Promise<CommandRow | undefined> {
  const r = await superuser.query<CommandRow>(
    "SELECT state, reject_reason, mission_result, correlation_id FROM app.commands WHERE id = $1",
    [id],
  );
  return r.rows[0];
}

/** The command's audit rows: stage, actor kind and correlation to the requested row. */
export async function commandAudit(
  superuser: pg.Client,
  tenantId: string,
  commandId: string,
): Promise<{ stage: string; actor_kind: string; correlates: boolean; request_id: string }[]> {
  const r = await superuser.query<{
    stage: string;
    actor_kind: string;
    correlates: boolean;
    request_id: string;
  }>(
    `SELECT e.stage, e.actor_kind, e.request_id,
       e.correlates_seq IS NOT NULL AND e.correlates_seq = (
         SELECT r.seq FROM app.audit_events r WHERE r.tenant_id = e.tenant_id
           AND r.action = e.action AND r.stage = 'requested' AND r.details->>'command_id' = $2
       ) AS correlates
     FROM app.audit_events e
     WHERE e.tenant_id = $1 AND e.action = 'robots.command.issued' AND e.details->>'command_id' = $2
     ORDER BY e.seq`,
    [tenantId, commandId],
  );
  return r.rows;
}

/** The synthetic mission file (now in @humanagi/robot-sim, F-10). */
export { syntheticMission } from "@humanagi/robot-sim";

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

/** The service's container; `stopped` includes stopped ones (to start them again). */
export function containerOf(service: string, stopped = false): string {
  const id = execFileSync("docker", [
    "ps",
    ...(stopped ? ["-a"] : []),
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

/** A robot's state-change rows (F-45), in time order, read as the superuser. */
export interface StateChangeRow {
  time: Date;
  connected: boolean;
  gapBefore: boolean;
  changed: string[];
  siteId: string | null;
  activity: string | null;
  errorId: string | null;
}

export async function stateChanges(
  superuser: pg.Client,
  robotId: string,
): Promise<StateChangeRow[]> {
  const r = await superuser.query<StateChangeRow>(
    `SELECT time, connected, gap_before AS "gapBefore", changed, site_id AS "siteId",
       activity, error_id AS "errorId"
     FROM app.robot_state_changes WHERE robot_id = $1 ORDER BY time`,
    [robotId],
  );
  return r.rows;
}

/** A robot's event rows (F-46), in read order, as the superuser. */
export interface EventRowRead {
  time: Date;
  receivedAt: Date;
  fromPreviousBoot: boolean;
  eventId: string;
  type: string;
  gapBefore: boolean;
}

export async function eventRows(superuser: pg.Client, robotId: string): Promise<EventRowRead[]> {
  const r = await superuser.query<EventRowRead>(
    `SELECT time, received_at AS "receivedAt", from_previous_boot AS "fromPreviousBoot",
       event_id AS "eventId", type, gap_before AS "gapBefore"
     FROM app.robot_events WHERE robot_id = $1 ORDER BY time, received_at, received_seq`,
    [robotId],
  );
  return r.rows;
}

/** The event IDs a simulated robot sent from transcript index `since` on, in order (F-46). */
export function sentEventIds(sim: SimRobot, since: number): string[] {
  return sim.transcript.slice(since).flatMap((e) => (e.event ? [e.event.eventId] : []));
}

/** `kill` is a crash: no graceful stop (F-45 CUJ 6). */
export function docker(action: "restart" | "stop" | "start" | "kill", service: string): void {
  execFileSync("docker", [action, containerOf(service, action === "start")], { stdio: "pipe" });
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
