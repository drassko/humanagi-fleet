// Synthetic test data (CLAUDE.md §5.2): robots registered for the stack run's synthetic tenant; not real data.
/**
 * Support for the fleet measures on the dev stack (F-10, plan item 21):
 * - robots are registered in the run's tenant by the `dev-fleet` container
 *   (`--robots n --prefix p`), which writes their certificates to
 *   deploy/compose/certs/dev-fleet-out;
 * - SimRobots run in the test process, dialling robot-link on the host port,
 *   and are driven with their setters;
 * - whether a robot is online is read from `GET /v1/fleet?robotId=` through
 *   Nginx as the signed-in tenant admin (the database is not reachable here);
 * - robot-link is frozen with `docker compose pause` and always unpaused in
 *   `finally`; the specs run serially.
 * - F-14a: fixture site A (real data, input 5) is imported at the site through
 *   the Maps page, and robots walk its real graph with `simRobot`'s `graph`
 *   and `mapVersion`.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import {
  ingestClient,
  loadGraph,
  probeIngest,
  robotIdentity,
  SimRobot,
  syntheticMission,
  type SimRobotOptions,
  type WalkGraph,
} from "@humanagi/robot-sim";
import { readPeople, REPO_ROOT } from "../auth/stack";

const COMPOSE_DIR = join(REPO_ROOT, "deploy/compose");
const OUT = join(COMPOSE_DIR, "certs/dev-fleet-out");
const LINK_PORT = process.env["ROBOT_LINK_PORT"] ?? "9443";
/** ingest's host port (F-12): the dev stack publishes it as INGEST_PORT, 9444. */
export const INGEST_TARGET = `localhost:${process.env["INGEST_PORT"] ?? "9444"}`;
export const SITE_NAME = "Fleet e2e";

/** F-14a: fixture site A, the dev map (real data, input 5). */
export const SITE_A_CLOUD = join(REPO_ROOT, "packages/shared/fixtures/maps/site-a/cloud.pcd");
export const SITE_A_GRAPH = join(REPO_ROOT, "packages/shared/fixtures/maps/site-a/graph.json");
export const siteAGraph = (): WalkGraph => loadGraph(SITE_A_GRAPH);

/**
 * F-14a: imports fixture site A at `site` on the Maps page, with the page's
 * session (it needs maps.manage), unless the site already has a map; answers
 * the site's current version number (the flow of maps.spec.ts).
 */
export async function importSiteA(page: Page, site: string): Promise<number> {
  await page.goto("/maps");
  await page.getByRole("combobox", { name: "Site" }).click();
  await page.getByRole("option", { name: site, exact: true }).click();
  const current = page.getByRole("heading", { name: /^Current map · version \d+$/ });
  const empty = page.getByText(`${site} has no map yet.`, { exact: false });
  await expect(current.or(empty)).toBeVisible();
  if (await empty.isVisible()) {
    await page.getByRole("button", { name: "Import map" }).click();
    const dialog = page.getByRole("dialog", { name: `Import a map at ${site}` });
    await dialog.getByLabel("Point cloud").setInputFiles(SITE_A_CLOUD);
    await dialog.getByLabel("Pose graph").setInputFiles(SITE_A_GRAPH);
    await dialog.getByRole("button", { name: "Import map" }).click();
    await expect(dialog.getByText(/^Map imported as version \d+/)).toBeVisible({
      timeout: 120_000,
    });
    await dialog.getByRole("button", { name: "Done" }).click();
  }
  const text = (await current.textContent()) ?? "";
  return Number(/version (\d+)$/.exec(text)?.[1] ?? "0");
}

/** A mission the running robots hold; 200 waypoints, so a run outlasts a spec. */
export const MISSION = syntheticMission("fleet-e2e.json", 200);

const compose = (...args: string[]) =>
  execFileSync(
    "docker",
    ["compose", "-f", "docker-compose.yml", "-f", "docker-compose.dev.yml", ...args],
    { cwd: COMPOSE_DIR, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" },
  );

let built = false;

export interface Registered {
  name: string;
  robotId: string;
  siteId: string;
}

/** The run's tenant, by the name global-setup gave it ("E2e Plant <run>"). */
function tenantName(): string {
  const alias = readPeople().alias;
  return `E2e Plant ${alias.replace(/^e2e-/, "")}`;
}

/**
 * Registers `count` robots named `<prefix>-001`… at the "Fleet e2e" site; reuses existing ones.
 * With `kits`, every robot but the last gets a sensor kit and the tenant a spare one (F-11).
 */
export function registerRobots(
  count: number,
  prefix: string,
  options: { kits?: boolean; site?: string } = {},
): Registered[] {
  if (!built) {
    compose("build", "dev-fleet");
    built = true;
  }
  const owner = `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`;
  compose(
    "run",
    "--rm",
    "-e",
    `LINK_OUT_OWNER=${owner}`,
    "dev-fleet",
    "pnpm",
    "--filter",
    "@humanagi/api",
    "exec",
    "tsx",
    "scripts/dev-fleet.ts",
    "--tenant",
    tenantName(),
    "--robots",
    String(count),
    "--prefix",
    prefix,
    "--site",
    options.site ?? SITE_NAME,
    ...(options.kits === true ? ["--kits"] : []),
  );
  return JSON.parse(readFileSync(join(OUT, "robots.json"), "utf8")) as Registered[];
}

/** A registered robot's certificate, key and the robot root, as robot-sim takes them. */
export function robotFiles(r: Registered): { cert: string; key: string; ca: string } {
  return {
    cert: join(OUT, "robots", r.robotId, "cert.pem"),
    key: join(OUT, "robots", r.robotId, "key.pem"),
    ca: join(OUT, "root.pem"),
  };
}

/** A SimRobot for a registered robot, dialling robot-link on the host. */
export function simRobot(r: Registered, opts: Partial<SimRobotOptions> = {}): SimRobot {
  const cert = join(OUT, "robots", r.robotId, "cert.pem");
  const id = robotIdentity(readFileSync(cert));
  return new SimRobot({
    target: `localhost:${LINK_PORT}`,
    cert,
    key: join(OUT, "robots", r.robotId, "key.pem"),
    ca: join(OUT, "root.pem"),
    robotId: id.robotId,
    tenantId: id.tenantId,
    inventory: [{ name: MISSION.name, content: MISSION.content }],
    positionHz: 0,
    reconnectMinMs: 500,
    waypointMs: 60_000,
    log: () => undefined,
    ...opts,
  });
}

/** The tab's tenant context header value, from /v1/me. */
export async function tenantContext(page: Page): Promise<string> {
  const me = await page.evaluate(async () => {
    const response = await fetch("/v1/me");
    return (await response.json()) as { tenant: { id: string } | null };
  });
  if (me.tenant === null) throw new Error("not a tenant session");
  return `tenant:${me.tenant.id}`;
}

/** One robot's fleet row through Nginx, as the console reads it. */
export async function fleetRow(
  page: Page,
  context: string,
  robotId: string,
): Promise<{ connected: boolean; onlineUntil: string | null; serverTime: string } | null> {
  return page.evaluate(
    async ({ context, robotId }) => {
      const response = await fetch(`/v1/fleet?robotId=${robotId}`, {
        headers: { "X-HF-Context": context },
      });
      if (response.status !== 200) return null;
      const body = (await response.json()) as {
        serverTime: string;
        robots: { connected: boolean; onlineUntil: string | null }[];
      };
      const r = body.robots[0];
      return r === undefined ? null : { ...r, serverTime: body.serverTime };
    },
    { context, robotId },
  );
}

/** Online by the lease, on the server's clock. */
export async function isOnline(page: Page, context: string, robotId: string): Promise<boolean> {
  const row = await fleetRow(page, context, robotId);
  return (
    row !== null &&
    row.connected &&
    row.onlineUntil !== null &&
    Date.parse(row.serverTime) < Date.parse(row.onlineUntil)
  );
}

/** Polls until `check` holds or `timeoutMs` passes. */
export async function until(check: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out after ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

/**
 * Freezes robot-link (`docker compose pause`), as a crash or a hung process
 * would: it renews no lease and marks no robot disconnected, so robots turn
 * Offline only when their 60 s lease runs out. Runs `fn` with the moment of
 * the pause, and always unpauses robot-link.
 */
export async function withRobotLinkFrozen<T>(fn: (frozenAt: number) => Promise<T>): Promise<T> {
  const frozenAt = Date.now();
  compose("pause", "robot-link");
  try {
    return await fn(frozenAt);
  } finally {
    compose("unpause", "robot-link");
  }
}

/**
 * Waits until ingest accepts a newly registered robot (F-12): `dev-fleet`
 * publishes robot.certificate.changed, and ingest reloads its certificate
 * list a moment later. The probe records nothing the robot page shows.
 */
export async function untilIngestAccepts(r: Registered, timeoutMs = 60_000): Promise<void> {
  const client = ingestClient(INGEST_TARGET, robotFiles(r));
  try {
    await until(async () => {
      if ((await probeIngest(client)).accepted) return true;
      await new Promise((resolve) => setTimeout(resolve, 500));
      return false;
    }, timeoutMs);
  } finally {
    client.close();
  }
}

/**
 * F-17a: an API call from the page with its session, as the console makes it (the tenant
 * named in x-hf-context); answers the status and the parsed body.
 */
export async function apiCall<T = unknown>(
  page: Page,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  return page.evaluate(
    async ({ method, path, body }) => {
      const me = (await (await fetch("/v1/me")).json()) as { tenant?: { id: string } };
      const res = await fetch(path, {
        method,
        headers: {
          "x-hf-context": `tenant:${me.tenant?.id ?? ""}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      return { status: res.status, body: (text === "" ? null : JSON.parse(text)) as T };
    },
    { method, path, body },
  );
}

/**
 * F-17a: publishes the site's current version with `edit` applied to its document, through the
 * map editor's API (open the draft, save, publish, wait for the worker's map.publish job);
 * answers the new version number.
 */
export async function publishEdit(
  page: Page,
  siteId: string,
  edit: (doc: { pois: unknown[] } & Record<string, unknown>) => Record<string, unknown>,
): Promise<number> {
  const maps = await apiCall<{ currentMapId: string }>(page, "GET", `/v1/sites/${siteId}/maps`);
  const draftUrl = `/v1/sites/${siteId}/maps/${maps.body.currentMapId}/draft`;
  const draft = await apiCall<{
    revision: number;
    fencing: number;
    document: { pois: unknown[] } & Record<string, unknown>;
  }>(page, "POST", draftUrl);
  const saved = await apiCall<{ revision: number }>(page, "PUT", draftUrl, {
    revision: draft.body.revision,
    fencing: draft.body.fencing,
    document: edit(draft.body.document),
  });
  expect(saved.status).toBe(200);
  const findings = await apiCall<{ inheritable: { rule: string; id: string }[] }>(
    page,
    "GET",
    `${draftUrl}/findings`,
  );
  const published = await apiCall<{ publishId: string }>(page, "POST", `${draftUrl}/publish`, {
    fencing: draft.body.fencing,
    revision: saved.body.revision,
    acknowledged: findings.body.inheritable.map((x) => `${x.rule}:${x.id}`),
  });
  expect(published.status).toBe(202);
  for (let i = 0; i < 240; i += 1) {
    const p = await apiCall<{ state: string; versionNumber: number | null }>(
      page,
      "GET",
      `/v1/sites/${siteId}/map-publishes/${published.body.publishId}`,
    );
    if (p.body.state === "committed") return p.body.versionNumber ?? 0;
    if (p.body.state !== "queued") throw new Error(`map publish ${p.body.state}`);
    await page.waitForTimeout(500);
  }
  throw new Error("map publish still queued");
}

/** F-17a: seeds POIs on `nodeIds` of the site's current version; answers the new version. */
export function seedPois(page: Page, siteId: string, nodeIds: readonly number[]): Promise<number> {
  return publishEdit(page, siteId, (doc) => ({
    ...doc,
    pois: [
      ...doc.pois,
      ...nodeIds.map((n) => ({
        id: crypto.randomUUID(),
        nodeId: n,
        name: `POI at node ${n}`,
        sensorPlatformType: null,
        aim: [],
        tasks: {},
      })),
    ],
  }));
}

/**
 * F-15d: publishes a POI typed with the A2-W kit that captures with `thermal` on
 * `nodeId` of the site's current version; answers the new version.
 */
export function seedTypedPoi(
  page: Page,
  siteId: string,
  nodeId: number,
  name: string,
): Promise<number> {
  return publishEdit(page, siteId, (doc) => ({
    ...doc,
    pois: [
      ...doc.pois,
      {
        id: crypto.randomUUID(),
        nodeId,
        name,
        sensorPlatformType: { id: "humanagi.a2w-inspection-kit", major: 1 },
        aim: [{ capture: ["thermal"] }],
        tasks: {},
      },
    ],
  }));
}
