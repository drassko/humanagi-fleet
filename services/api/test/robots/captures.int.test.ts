// Synthetic test data (CLAUDE.md §5.2): tenants, sites, people, robots, runs and captures; not real data.
// The capture and upload reads against PostgreSQL (F-12 §10): every tenant
// role may read; cross-tenant and cross-site refusals; a robot moved between
// sites; newest first; the backlog figure; kitChanged; refusals with and
// without a run; the signed links' expiry.
import { randomUUID } from "node:crypto";
import { SIGNED_LINK_TTL_S } from "@humanagi/shared/files";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { assignKit, ensureLaunchCatalogue, seedVisualKit } from "../db/support/sensors.js";
import { usersHarness, type Role, type TestTenant, type UsersHarness } from "../users/harness.js";

let h: UsersHarness;
let t: TestTenant;

beforeAll(async () => {
  h = await usersHarness({
    objectStore: {
      endpoint: "https://objectstore:9000",
      bucket: "humanagi",
      accessKey: "access-synthetic",
      secretKey: "secret-synthetic",
    },
  });
});
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  await h.reset();
  await ensureLaunchCatalogue(h.superuser);
  t = await h.tenant();
});

const HASH = "decode(md5(random()::text) || md5(random()::text), 'hex')";

async function robot(tenant = t, siteId = tenant.siteIds[0]): Promise<string> {
  const creator = (await h.person()).personId;
  const rows = await h.superuser.query<{ id: string }>(
    `INSERT INTO app.robots (tenant_id, site_id, name, model_id, hardware_serial, role, created_by)
     VALUES ($1, $2, $3, (SELECT id FROM app.robot_models WHERE code = 'A2-W'), $4, 'inspection', $5)
     RETURNING id`,
    [tenant.tenantId, siteId, `Q-${randomUUID().slice(0, 6)}`, `SN-${randomUUID()}`, creator],
  );
  return rows.rows[0]?.id ?? "";
}

/** A run of the robot recorded at `siteId`, with its first manifest; returns its IDs. */
async function run(
  robotId: string,
  siteId: string,
  options: { kitChanged?: boolean; status?: string; tenant?: TestTenant } = {},
) {
  const tenant = options.tenant ?? t;
  const assignment = await assignKit(h.platform, await seedVisualKit(h.superuser), tenant.tenantId);
  const id = randomUUID();
  const robotRunId = randomUUID();
  await h.superuser.query(
    `INSERT INTO app.mission_runs (id, tenant_id, site_id, robot_id, robot_run_id, assignment_id, kit_changed, data_status, ended_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $8 = 'awaiting_files' THEN NULL ELSE now() END)`,
    [
      id,
      tenant.tenantId,
      siteId,
      robotId,
      robotRunId,
      assignment,
      options.kitChanged ?? false,
      options.status ?? "awaiting_files",
    ],
  );
  const manifestId = randomUUID();
  await h.superuser.query(
    `INSERT INTO app.run_manifests (id, tenant_id, run_id, seq, file_id, sha256, size, object_key,
       entry_count, final, correlation_id)
     VALUES ($1, $2, $3, 1, 'manifest.0001', ${HASH}, 100, $4, 1, false, 'seed')`,
    [
      manifestId,
      tenant.tenantId,
      id,
      `t/${tenant.tenantId}/robots/${robotId}/runs/${id}/manifests/1.json`,
    ],
  );
  return { id, robotRunId, manifestId, assignment, tenant, robotId };
}

/** A capture of a run: verified at `verifiedAt`, or listed (verifiedAt null). */
async function capture(
  r: Awaited<ReturnType<typeof run>>,
  fileId: string,
  verifiedAt: string | null,
  size = 1000,
): Promise<string> {
  const id = randomUUID();
  await h.superuser.query(
    `INSERT INTO app.captures (id, tenant_id, run_id, robot_id, file_id, poi_ref, slot, output, assignment_id,
       descriptor_id, descriptor_version, data_kind, content_type, captured_at, size, sha256, state,
       verified_at, object_key, manifest_id, correlation_id)
     VALUES ($1, $2, $3, $4, $5, 'POI-1', 'visual', 'image', $6, 'luxonis.oak-camera', '1.1', 'image',
       'image/jpeg', now(), $7, ${HASH}, $8, $9, $10, $11, 'seed')`,
    [
      id,
      r.tenant.tenantId,
      r.id,
      r.robotId,
      fileId,
      r.assignment,
      size,
      verifiedAt === null ? "listed" : "verified",
      verifiedAt,
      `t/${r.tenant.tenantId}/robots/${r.robotId}/runs/${r.id}/raw/${id}`,
      r.manifestId,
    ],
  );
  return id;
}

async function refusal(robotId: string, robotRunId: string, fileId: string, reason: string) {
  await h.superuser.query(
    `INSERT INTO app.upload_refusals (tenant_id, robot_id, robot_run_id, file_id, reason, count)
     VALUES ($1, $2, $3, $4, $5, 3)`,
    [t.tenantId, robotId, robotRunId, fileId, reason],
  );
}

async function as(role: Role, siteId: string | null = t.siteIds[0], tenant = t) {
  const m = await h.member(tenant, role, { siteId });
  return h.headers(tenant, m.personId, role === "tenant_admin");
}

const get = (headers: Record<string, string>, url: string) =>
  h.inject({ method: "GET", url, headers });

const urls = (robotId: string, siteId = t.siteIds[0]) => ({
  captures: `/v1/sites/${siteId}/robots/${robotId}/captures`,
  uploads: `/v1/sites/${siteId}/robots/${robotId}/uploads`,
});

interface Page {
  items: { fileId: string; fileUrl: string | null; verifiedAt: string }[];
  nextCursor: string | null;
}

describe("captures and uploads", () => {
  it("lets every tenant role read, newest first, with signed links that last 5 minutes", async () => {
    const q = await robot();
    const r = await run(q, t.siteIds[0]);
    await capture(r, "capture-1", "2026-12-19T10:00:00Z");
    await capture(r, "capture-2", "2026-12-19T10:02:00Z");
    await capture(r, "capture-3", "2026-12-19T10:01:00Z");
    for (const role of ["tenant_admin", "site_manager", "operator", "analyst", "viewer"] as const) {
      const res = await get(
        await as(role, role === "tenant_admin" ? null : t.siteIds[0]),
        urls(q).captures,
      );
      expect(res.statusCode, role).toBe(200);
      const page = res.json<Page>();
      expect(page.items.map((i) => i.fileId)).toEqual(["capture-2", "capture-3", "capture-1"]);
      const link = new URL(page.items[0]?.fileUrl ?? "", "https://console.example");
      expect(link.pathname).toMatch(/^\/files\/humanagi\/t\/[0-9a-f-]{36}\/robots\//);
      expect(link.searchParams.get("X-Amz-Expires")).toBe(String(SIGNED_LINK_TTL_S));
    }
  });

  it("pages with a cursor, and shows no listed or lost capture", async () => {
    const q = await robot();
    const r = await run(q, t.siteIds[0]);
    for (let i = 0; i < 5; i += 1) await capture(r, `capture-${i}`, `2026-12-19T10:0${i}:00Z`);
    await capture(r, "listed-1", null);
    const viewer = await as("viewer");
    const first = (await get(viewer, `${urls(q).captures}?limit=3`)).json<Page>();
    expect(first.items.map((i) => i.fileId)).toEqual(["capture-4", "capture-3", "capture-2"]);
    const second = (
      await get(viewer, `${urls(q).captures}?limit=3&cursor=${first.nextCursor ?? ""}`)
    ).json<Page>();
    expect(second.items.map((i) => i.fileId)).toEqual(["capture-1", "capture-0"]);
    expect(second.nextCursor).toBeNull();
  });

  it("refuses another tenant's robot (404), another site's person (403), and a robot never at the site (404)", async () => {
    const other = await h.tenant();
    const theirs = await robot(other);
    await capture(
      await run(theirs, other.siteIds[0], { tenant: other }),
      "capture-1",
      "2026-12-19T10:00:00Z",
    );
    const viewer = await as("viewer");
    expect((await get(viewer, urls(theirs).captures)).statusCode).toBe(404);
    expect((await get(viewer, urls(theirs).uploads)).statusCode).toBe(404);

    const ours = await robot();
    const elsewhere = await as("viewer", t.siteIds[1]);
    expect((await get(elsewhere, urls(ours).captures)).statusCode).toBe(403);
    const admin = await as("tenant_admin", null);
    expect((await get(admin, urls(ours, t.siteIds[1]).captures)).statusCode).toBe(404);
  });

  it("shows a moved robot's runs on the site that recorded them only", async () => {
    const q = await robot();
    const first = await run(q, t.siteIds[0]);
    await capture(first, "at-first", "2026-12-19T10:00:00Z");
    await h.superuser.query("UPDATE app.robots SET site_id = $2 WHERE id = $1", [q, t.siteIds[1]]);
    const second = await run(q, t.siteIds[1]);
    await capture(second, "at-second", "2026-12-19T11:00:00Z");
    const admin = await as("tenant_admin", null);
    const atFirst = (await get(admin, urls(q, t.siteIds[0]).captures)).json<Page>();
    const atSecond = (await get(admin, urls(q, t.siteIds[1]).captures)).json<Page>();
    expect(atFirst.items.map((i) => i.fileId)).toEqual(["at-first"]);
    expect(atSecond.items.map((i) => i.fileId)).toEqual(["at-second"]);
  });

  it("counts what is listed, not yet verified, in runs awaiting files, and the kit change", async () => {
    const q = await robot();
    const awaiting = await run(q, t.siteIds[0], { kitChanged: true });
    await capture(awaiting, "verified", "2026-12-19T10:00:00Z", 5000);
    await capture(awaiting, "listed-1", null, 1000);
    await capture(awaiting, "listed-2", null, 2000);
    const done = await run(q, t.siteIds[0], { status: "abandoned" });
    await capture(done, "listed-abandoned", null, 7000);
    const res = await get(await as("viewer"), urls(q).uploads);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      listedFiles: 2,
      listedBytes: 3000,
      runsAwaiting: 1,
      kitChanged: true,
      refusals: [],
    });
  });

  it("lists refusals of the site's runs, and refusals of no run on the current site only", async () => {
    const q = await robot();
    const atFirst = await run(q, t.siteIds[0]);
    await refusal(q, atFirst.robotRunId, "capture-1", "FILE_SHA256_CONFLICT");
    await refusal(q, "not-a-uuid", "capture-9", "UNKNOWN_RUN");
    const admin = await as("tenant_admin", null);
    const here = (await get(admin, urls(q, t.siteIds[0]).uploads)).json<{
      refusals: { runId: string | null; fileId: string; reason: string; count: number }[];
    }>();
    expect(here.refusals.map((f) => [f.runId, f.fileId, f.reason, f.count]).sort()).toEqual(
      [
        [atFirst.id, "capture-1", "FILE_SHA256_CONFLICT", 3],
        [null, "capture-9", "UNKNOWN_RUN", 3],
      ].sort(),
    );
    // Moved: the run's refusal stays on the first site; the no-run one follows the robot.
    await h.superuser.query("UPDATE app.robots SET site_id = $2 WHERE id = $1", [q, t.siteIds[1]]);
    const first = (await get(admin, urls(q, t.siteIds[0]).uploads)).json<{
      refusals: { fileId: string }[];
    }>();
    const second = (await get(admin, urls(q, t.siteIds[1]).uploads)).json<{
      refusals: { fileId: string }[];
    }>();
    expect(first.refusals.map((f) => f.fileId)).toEqual(["capture-1"]);
    expect(second.refusals.map((f) => f.fileId)).toEqual(["capture-9"]);
  });
});
