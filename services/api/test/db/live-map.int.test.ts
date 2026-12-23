// Synthetic test data (CLAUDE.md §5.2): tenants, sites, people, robots, Maps and
// positions are made up; no real map or robot is described.
// F-14a plan item 31: the positions read against PostgreSQL. P4's case table
// (packages/shared/fixtures/synthetic/maps/map-rule-cases.json) runs through the
// route on database rows; the 2-second buckets and rounding; rows without a
// site, at another site, of another frame or over an hour old are left out;
// another tenant's robots return nothing; the errors.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PROBLEM_TYPES } from "../../src/plugins/problem.js";
import { usersHarness, type TestTenant, type UsersHarness } from "../users/harness.js";

interface CaseFile {
  periods: { number: number; mapId: string; currentFrom: string }[];
  cases: {
    name: string;
    mapVersion: number;
    at: string;
    expected: { mapId: string; version: number; basis: string } | { reason: string };
  }[];
}

const CASES = JSON.parse(
  readFileSync(
    new URL(
      "../../../../packages/shared/fixtures/synthetic/maps/map-rule-cases.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as CaseFile;
/** The case table's Maps: the first one is made current again last, so it is drawn. */
const MAP_1 = "4a000000-0000-4000-8000-000000000001";
const MAP_2 = "4a000000-0000-4000-8000-000000000002";
const RANDOM_32 = "decode(md5(random()::text) || md5(random()::text), 'hex')";

let h: UsersHarness;
let t: TestTenant;

beforeAll(async () => {
  h = await usersHarness();
});
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  await h.reset();
  t = await h.tenant();
});

async function admin() {
  const a = await h.member(t, "tenant_admin");
  return { ...a, headers: await h.headers(t, a.personId) };
}

/** A robot registered on `siteId` (default the first site), as the superuser. */
async function robot(tenant: TestTenant, siteId = tenant.siteIds[0]): Promise<string> {
  const id = randomUUID();
  const creator = await h.person("Robot creator");
  await h.superuser.query(
    `INSERT INTO app.robots (id, tenant_id, site_id, name, model_id, hardware_serial, role, created_by)
     VALUES ($1, $2, $3, $4, (SELECT id FROM app.robot_models WHERE code = 'A2-W'), $5, 'inspection', $6)`,
    [id, tenant.tenantId, siteId, `R-${id.slice(0, 6)}`, `SN-${id}`, creator.personId],
  );
  return id;
}

/**
 * The case table's two Maps on the first site, with their versions and current
 * periods, written as the superuser: Map 2 replaced Map 1, then Map 1 was made
 * current again (version 4), so Map 2 is the replaced one.
 */
async function seedCaseMaps(personId: string): Promise<void> {
  const site = t.siteIds[0];
  const s = h.superuser;
  await s.query("BEGIN");
  try {
    for (const mapId of [MAP_1, MAP_2]) {
      await s.query(
        `INSERT INTO app.maps (id, tenant_id, site_id, import_id, created_by)
         VALUES ($1, $2, $3, gen_random_uuid(), $4)`,
        [mapId, t.tenantId, site, personId],
      );
      await s.query(
        `INSERT INTO app.map_bases (tenant_id, map_id, object_key, file_name, size, sha256,
           point_count, bounds, pcd_header)
         VALUES ($1, $2, 'k', 'seed.pcd', 1, ${RANDOM_32}, 1, '{}', '{}')`,
        [t.tenantId, mapId],
      );
    }
    let last = "";
    for (const p of CASES.periods) {
      const v = await s.query<{ id: string }>(
        `INSERT INTO app.map_versions (tenant_id, site_id, map_id, base_id, number, origin,
           graph_file_name, graph_file_key, graph_file_sha256, graph_header, created_by, created_at)
         VALUES ($1, $2, $3, (SELECT id FROM app.map_bases WHERE map_id = $3), $4, 'import',
           'seed.json', 'k', ${RANDOM_32}, '{}', $5, $6)
         RETURNING id`,
        [t.tenantId, site, p.mapId, p.number, personId, p.currentFrom],
      );
      last = v.rows[0]?.id ?? "";
      await s.query(
        `INSERT INTO app.site_map_periods (tenant_id, site_id, map_id, version_id, number, current_from)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [t.tenantId, site, p.mapId, last, p.number, p.currentFrom],
      );
    }
    await s.query(`UPDATE app.maps SET current_version_id = $2 WHERE id = $1`, [MAP_1, last]);
    await s.query(
      `UPDATE app.maps SET replaced_by_map_id = $2, replaced_at = now() WHERE id = $1`,
      [MAP_2, MAP_1],
    );
    await s.query(
      `INSERT INTO app.site_maps (tenant_id, site_id, current_map_id, next_version)
       VALUES ($1, $2, $3, 5)`,
      [t.tenantId, site, MAP_1],
    );
    await s.query("COMMIT");
  } catch (err) {
    await s.query("ROLLBACK");
    throw err;
  }
}

/** A sample at `time` (an SQL expression), as robot-link writes it. */
async function sample(
  tenant: TestTenant,
  robotId: string,
  siteId: string | null,
  time: string,
  values: { frame?: string; x?: number; y?: number; h?: number; v?: number } = {},
): Promise<void> {
  const frame = values.frame ?? "map";
  await h.superuser.query(
    `INSERT INTO app.telemetry_samples (tenant_id, robot_id, site_id, time, frame, x_m, y_m,
       heading_rad, map_version, confidence, latitude_deg, longitude_deg)
     VALUES ($1, $2, $3, ${time}, $4, $5, $6, $7, $8, 0.8, $9, $10)`,
    [
      tenant.tenantId,
      robotId,
      siteId,
      frame,
      frame === "map" ? (values.x ?? 1) : null,
      frame === "map" ? (values.y ?? 2) : null,
      values.h ?? 0.5,
      values.v ?? 0,
      frame === "geo" ? 45 : null,
      frame === "geo" ? 15 : null,
    ],
  );
}

interface Positions {
  serverTime: string;
  from: string;
  robots: {
    robotId: string;
    topSpeedMps: number | null;
    latest: Record<string, unknown> | null;
    points: { t: number[]; x: number[]; y: number[]; h: (number | null)[] };
  }[];
}

function read(
  headers: Record<string, string>,
  robots: string[],
  mapId = MAP_1,
  siteId = t.siteIds[0],
) {
  return h.inject({
    method: "GET",
    url: `/v1/sites/${siteId}/live-map/positions?mapId=${mapId}&robots=${robots.join(",")}`,
    headers,
  });
}

describe("the positions read (F-14a §5)", () => {
  it("places each latest position by the Map rule: P4's case table on database rows", async () => {
    const a = await admin();
    await seedCaseMaps(a.personId);
    const ids: string[] = [];
    for (const c of CASES.cases) {
      const id = await robot(t);
      ids.push(id);
      await sample(t, id, t.siteIds[0], `'${c.at}'::timestamptz`, { v: c.mapVersion });
    }
    const res = await read(a.headers, ids);
    expect(res.statusCode).toBe(200);
    const out = res.json<Positions>();
    CASES.cases.forEach((c, i) => {
      const latest = out.robots.find((r) => r.robotId === ids[i])?.latest;
      const e = c.expected;
      const want =
        "reason" in e
          ? { onMap: false, basis: null, reason: e.reason }
          : e.mapId === MAP_1
            ? { onMap: true, basis: e.basis }
            : { onMap: false, basis: e.basis, reason: "replaced_map", reasonMapId: e.mapId };
      expect({ case: c.name, ...latest }).toMatchObject({
        case: c.name,
        at: new Date(c.at).toISOString(),
        mapVersion: c.mapVersion,
        ...want,
      });
      if (want.onMap) expect(latest).not.toHaveProperty("reason");
    });
  });

  it("keeps the last sample per 2 s of the last hour on the Map asked for, rounded", async () => {
    const a = await admin();
    await seedCaseMaps(a.personId);
    const id = await robot(t);
    // A bucket-aligned start ten minutes ago (time_bucket counts from the epoch).
    const base = "date_trunc('minute', now()) - interval '10 minutes'";
    await sample(t, id, t.siteIds[0], `${base} + interval '200 ms'`, { x: 9, v: 4 });
    await sample(t, id, t.siteIds[0], `${base} + interval '1500 ms'`, {
      x: 1.23456,
      y: -2.34567,
      h: 0.123456,
      v: 4,
    });
    await sample(t, id, t.siteIds[0], `${base} + interval '2100 ms'`, { x: 2, v: 0 });
    // Left out: on the replaced Map, no site, another site, not localized,
    // GPS, and over an hour old.
    await sample(t, id, t.siteIds[0], `${base} + interval '4100 ms'`, { x: 3, v: 3 });
    await sample(t, id, null, `${base} + interval '6100 ms'`, { x: 4, v: 4 });
    await sample(t, id, t.siteIds[1], `${base} + interval '8100 ms'`, { x: 5, v: 4 });
    await sample(t, id, t.siteIds[0], `${base} + interval '10100 ms'`, { frame: "unknown" });
    await sample(t, id, t.siteIds[0], `${base} + interval '12100 ms'`, { frame: "geo" });
    await sample(t, id, t.siteIds[0], "now() - interval '61 minutes'", { x: 6, v: 4 });

    const res = await read(a.headers, [id]);
    expect(res.statusCode).toBe(200);
    const out = res.json<Positions>();
    expect(Date.parse(out.serverTime) - Date.parse(out.from)).toBe(3_600_000);
    const r = out.robots[0];
    expect(r?.topSpeedMps).toBeNull();
    expect(r?.points.x).toEqual([1.23, 2]);
    expect(r?.points.y).toEqual([-2.35, 2]);
    expect(r?.points.h).toEqual([0.12, 0.5]);
    // Whole seconds from `from`, which has a fraction: 0.6 s apart rounds to 0 or 1.
    const [t0 = -1, t1 = -1] = r?.points.t ?? [];
    expect(t1 - t0).toBeGreaterThanOrEqual(0);
    expect(t1 - t0).toBeLessThanOrEqual(1);
    expect(t0).toBeGreaterThanOrEqual(2_930);
    expect(t0).toBeLessThanOrEqual(3_010);
    // The newest sample at the site is the GPS one: drawn nowhere, with its reason.
    expect(r?.latest).toMatchObject({ frame: "geo", onMap: false, reason: "gps", x: null });
  });

  it("answers a robot with no position at the site with latest null, and skips robots of other sites", async () => {
    const a = await admin();
    await seedCaseMaps(a.personId);
    const here = await robot(t);
    const elsewhere = await robot(t, t.siteIds[1]);
    await sample(t, elsewhere, t.siteIds[1], "now()");
    // Rows from before F-14a have no site: never returned.
    await sample(t, here, null, "now()");
    const out = (await read(a.headers, [here, elsewhere])).json<Positions>();
    expect(out.robots).toEqual([
      { robotId: here, topSpeedMps: null, latest: null, points: { t: [], x: [], y: [], h: [] } },
    ]);
  });

  it("says when the latest position is not localized", async () => {
    const a = await admin();
    await seedCaseMaps(a.personId);
    const id = await robot(t);
    await sample(t, id, t.siteIds[0], "now()", { frame: "unknown" });
    const latest = (await read(a.headers, [id])).json<Positions>().robots[0]?.latest;
    expect(latest).toMatchObject({ frame: "unknown", onMap: false, reason: "not_localized" });
  });

  it("returns nothing for another tenant's robots (cross-tenant)", async () => {
    const a = await admin();
    await seedCaseMaps(a.personId);
    const other = await h.tenant();
    const theirs = await robot(other);
    await sample(other, theirs, other.siteIds[0], "now()", { v: 4 });
    const res = await read(a.headers, [theirs]);
    expect(res.statusCode).toBe(200);
    expect(res.json<Positions>().robots).toEqual([]);
    // Their site is not found in this tenant.
    expect((await read(a.headers, [theirs], MAP_1, other.siteIds[0])).statusCode).toBe(404);
  });

  // CUJ 5: a robot moved S → T; a person limited to T never sees what it recorded at S.
  it("shows a person limited to the new site nothing recorded at the old one", async () => {
    const a = await admin();
    await seedCaseMaps(a.personId);
    const id = await robot(t);
    await sample(t, id, t.siteIds[0], "now() - interval '5 minutes'", { v: 4 });
    const moved = await h.inject({
      method: "POST",
      url: `/v1/sites/${t.siteIds[0]}/robots/${id}/move`,
      headers: await h.headers(t, a.personId, true),
      payload: { toSiteId: t.siteIds[1] },
    });
    expect(moved.statusCode).toBe(200);
    const atT = await h.member(t, "viewer", { siteId: t.siteIds[1] });
    const asT = await h.headers(t, atT.personId);
    // Site T has no Map: asking for site S's Map there is unknown-map …
    expect((await read(asT, [id], MAP_1, t.siteIds[1])).statusCode).toBe(404);
    // … and site S itself is refused to a person limited to T.
    expect((await read(asT, [id], MAP_1, t.siteIds[0])).statusCode).toBe(403);
  });

  it("refuses more than 50 robots, a Map of no site of the tenant, and a person without fleet.view there", async () => {
    const a = await admin();
    await seedCaseMaps(a.personId);
    const many = Array.from({ length: 51 }, () => randomUUID());
    const tooMany = await read(a.headers, many);
    expect(tooMany.statusCode).toBe(400);
    expect(tooMany.json()).toMatchObject({ type: PROBLEM_TYPES["too-many-robots"].type });
    // 50 distinct robots, one repeated, is within the limit.
    expect((await read(a.headers, [...many.slice(0, 50), many[0] ?? ""])).statusCode).toBe(200);
    const unknown = await read(a.headers, [many[0] ?? ""], randomUUID());
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toMatchObject({ type: PROBLEM_TYPES["unknown-map"].type });
    // The other site's Map is not this site's.
    expect((await read(a.headers, [many[0] ?? ""], MAP_1, t.siteIds[1])).json()).toMatchObject({
      type: PROBLEM_TYPES["unknown-map"].type,
    });
    const viewerElsewhere = await h.member(t, "viewer", { siteId: t.siteIds[1] });
    const res = await read(await h.headers(t, viewerElsewhere.personId), [many[0] ?? ""]);
    expect(res.statusCode).toBe(403);
  });
});
