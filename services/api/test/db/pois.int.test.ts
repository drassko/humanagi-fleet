// F-15b (plan item 12; design TP §2, §6): POI placements through the publish
// commit, their foreign keys and append-only rows, a poi_id that belongs to one
// site, and the re-map gate's POI count. The route rows come from the real
// reduced fixture of site C (seedMapSite); POIs, tenants and ids are synthetic.
import { randomUUID } from "node:crypto";
import { poiRowTasks, type DocPoi } from "@humanagi/shared/maps/editor";
import { A2W_KIT } from "@humanagi/shared/maps/editor/fixtures";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db } from "../../src/db/index.js";
import { readPois } from "../../src/db/map-editor.js";
import { editorChecks } from "../../src/db/maps.js";
import {
  newRequestId,
  resetTenantTables,
  SEED,
  seedTwoTenants,
  type Seeded,
} from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig, expectSqlState } from "./support/connections.js";
import { publishSeedVersion, seedMapSite } from "./support/maps.js";

let superuser: pg.Client;
let platform: pg.Client;
let db: Db;
let seed: Seeded;
let site: { siteId: string; mapId: string };

const KIT = { id: "humanagi.a2w-inspection-kit", major: 1 };
const tenant = () => seed.A.tenantId;
const person = () => seed.persons.p1;
const poi = (nodeId: number, name: string, id: string = randomUUID()): DocPoi => ({
  id,
  nodeId,
  name,
  sensorPlatformType: KIT,
  aim: [{ gimbal: { panDeg: -20, tiltDeg: 0 }, capture: ["thermal"] }],
  tasks: {},
});

beforeAll(async () => {
  superuser = await connect("postgres");
  platform = await connect("humanagi_platform");
  db = createDb(dbConfig("humanagi_api"));
});

afterAll(async () => {
  await db.close();
  await platform.end();
  await superuser.end();
});

beforeEach(async () => {
  await resetTenantTables(superuser);
  seed = await seedTwoTenants(platform, db);
  site = await seedMapSite(superuser, db, tenant(), person());
});

async function rows<R extends object>(sql: string, params: unknown[] = []): Promise<R[]> {
  return (await superuser.query<R>(sql, params)).rows;
}

const publish = (siteId: string, pois: DocPoi[], withTasks = false) =>
  publishSeedVersion(
    superuser,
    db,
    tenant(),
    person(),
    siteId,
    (d) => ({ ...d, pois }),
    withTasks ? poiRowTasks({ ...emptyDoc, pois }, [A2W_KIT]) : new Map(),
  );

const emptyDoc = {
  nodes: [],
  edges: [],
  zones: [],
  notes: [],
  pois: [],
  settings: { assumedRobotSpeedMps: 0.5 },
  extraKeys: [],
  header: { mapId: null, mapName: null, graphId: null, graphName: null },
};

function asPerson<T>(fn: Parameters<Db["tx"]>[1]): Promise<T> {
  return db.tx(
    {
      tenantId: tenant(),
      requestId: newRequestId(),
      actor: { kind: "person" },
      personId: person(),
    },
    fn,
    SEED,
  ) as Promise<T>;
}

describe("placements through the publish commit (TP §2, §6)", () => {
  it("inserts each POI with its site, node, name and aim, and carries none into a version without them", async () => {
    const id = randomUUID();
    const n = await publish(site.siteId, [poi(6, "Pump P-101", id)]);
    const placed = await rows<{
      poi_id: string;
      site_id: string;
      node_id: number;
      name: string;
      aim: unknown;
    }>(
      `SELECT p.poi_id, p.site_id, p.node_id, p.name, p.aim FROM app.map_pois p
       JOIN app.map_versions v ON v.id = p.version_id WHERE v.site_id = $1 AND v.number = $2`,
      [site.siteId, n],
    );
    expect(placed).toEqual([
      {
        poi_id: id,
        site_id: site.siteId,
        node_id: 6,
        name: "Pump P-101",
        aim: [{ gimbal: { panDeg: -20, tiltDeg: 0 }, capture: ["thermal"] }],
      },
    ]);
    // The next publish starts from that version's document, POIs included.
    const next = await publish(site.siteId, [poi(6, "Pump P-101", id), poi(9, "Valve V-7")]);
    expect(
      await rows(
        `SELECT count(*)::int AS n FROM app.map_pois p JOIN app.map_versions v ON v.id = p.version_id
         WHERE v.site_id = $1 AND v.number = $2`,
        [site.siteId, next],
      ),
    ).toEqual([{ n: 2 }]);
  });

  it("refuses a placement on a node the version lacks (the foreign key)", async () => {
    await expectSqlState(publish(site.siteId, [poi(999_999, "Nowhere")]), "23503");
  });

  it("fails the publish with poi_other_site and writes no version when the poi_id is another site's", async () => {
    const id = randomUUID();
    await publish(site.siteId, [poi(6, "Pump P-101", id)]);
    const other = await seedMapSite(superuser, db, tenant(), person());
    const before = await rows<{ n: number }>(
      "SELECT count(*)::int AS n FROM app.map_versions WHERE site_id = $1",
      [other.siteId],
    );
    await expect(publish(other.siteId, [poi(6, "Pump P-101", id)])).rejects.toThrow(
      /didn't commit/,
    );
    expect(
      await rows(
        "SELECT failure_reason FROM app.map_publishes WHERE site_id = $1 AND state = 'failed'",
        [other.siteId],
      ),
    ).toEqual([{ failure_reason: "poi_other_site" }]);
    expect(
      await rows("SELECT count(*)::int AS n FROM app.map_versions WHERE site_id = $1", [
        other.siteId,
      ]),
    ).toEqual(before);
  });

  it("allows one POI per node and one name per version", async () => {
    await expectSqlState(publish(site.siteId, [poi(6, "A"), poi(6, "B")]), "23505");
    await expectSqlState(publish(site.siteId, [poi(6, "Same"), poi(9, "same")]), "23505");
  });

  // F-15d (plan item 26): the commit writes each POI's parked capture settings.
  it("stores the parked capture settings, and {} for a POI parked without them", async () => {
    const id = randomUUID();
    const pump = {
      ...poi(6, "Pump P-101", id),
      tasks: { thermal: { action: "capture", params: { emissivity: 0.85 } } },
    };
    const n = await publish(site.siteId, [pump], true);
    const [row] = await rows<{ tasks: unknown }>(
      `SELECT p.tasks FROM app.map_pois p JOIN app.map_versions v ON v.id = p.version_id
       WHERE v.site_id = $1 AND v.number = $2`,
      [site.siteId, n],
    );
    expect(row?.tasks).toEqual({
      thermal: {
        action: "capture",
        params: { emissivity: 0.85 },
        effective: {
          emissivity: 0.85,
          frames: 1,
          interval_ms: 6000,
          reflected_temp_c: null,
          transmissivity: 1,
        },
        sensorType: { id: "optris.pi-thermal", version: "1.0" },
      },
    });
    const plain = await publish(site.siteId, [poi(9, "Valve V-7")]);
    expect(
      await rows(
        `SELECT p.tasks FROM app.map_pois p JOIN app.map_versions v ON v.id = p.version_id
         WHERE v.site_id = $1 AND v.number = $2`,
        [site.siteId, plain],
      ),
    ).toEqual([{ tasks: {} }]);
  });

  it("refuses capture settings on a POI without a platform type (map_pois_tasks_need_type)", async () => {
    const n = await publish(site.siteId, [poi(6, "Pump P-101")]);
    const [v] = await rows<{ id: string }>(
      "SELECT id FROM app.map_versions WHERE site_id = $1 AND number = $2",
      [site.siteId, n],
    );
    await expectSqlState(
      superuser.query(
        `INSERT INTO app.map_pois (tenant_id, version_id, poi_id, site_id, node_id, name, tasks)
         VALUES ($1, $2, $3, $4, 9, 'Bare', '{"thermal": {}}')`,
        [tenant(), v?.id, randomUUID(), site.siteId],
      ),
      "23514",
    );
  });

  it("reads tasks through readPois, and {} for a row inserted without them (before F-15d)", async () => {
    const n = await publish(site.siteId, [poi(6, "Pump P-101")]);
    const [v] = await rows<{ id: string }>(
      "SELECT id FROM app.map_versions WHERE site_id = $1 AND number = $2",
      [site.siteId, n],
    );
    await superuser.query(
      `INSERT INTO app.map_pois (tenant_id, version_id, poi_id, site_id, node_id, name)
       VALUES ($1, $2, $3, $4, 9, 'Old row')`,
      [tenant(), v?.id, randomUUID(), site.siteId],
    );
    const read = await asPerson<{ name: string; tasks: unknown }[]>((q) =>
      readPois(q, v?.id ?? ""),
    );
    expect(read.map((p) => [p.name, p.tasks])).toEqual([
      ["Pump P-101", {}],
      ["Old row", {}],
    ]);
  });

  it("never changes or deletes a placement", async () => {
    await publish(site.siteId, [poi(6, "Pump P-101")]);
    await expectSqlState(superuser.query("UPDATE app.map_pois SET name = 'x'"), "P0001");
    await expectSqlState(superuser.query("DELETE FROM app.map_pois"), "P0001");
  });
});

describe("the re-map gate counts POIs (TP §6)", () => {
  const otherCloud = Buffer.alloc(32, 7);

  it("needs a POI count while the current version has POIs, and refuses a wrong one", async () => {
    await publish(site.siteId, [poi(6, "Pump P-101")]);
    const check = (remap: Record<string, unknown> | null) =>
      asPerson<string[]>((q) => editorChecks(q, site.siteId, otherCloud, remap as never));
    expect(await check(null)).toEqual(["remap_unconfirmed"]);
    const counts = { mapId: site.mapId, zones: 0, docks: 0, notes: 0 };
    expect(await check(counts)).toEqual(["remap_unconfirmed"]);
    expect(await check({ ...counts, pois: 2 })).toEqual(["remap_counts_changed"]);
    expect(await check({ ...counts, pois: 1 })).toEqual([]);
  });

  it("passes an old client without a POI count when there are no POIs", async () => {
    const check = await asPerson<string[]>((q) =>
      editorChecks(q, site.siteId, otherCloud, { mapId: site.mapId, zones: 0, docks: 0, notes: 0 }),
    );
    expect(check).toEqual([]);
  });
});
