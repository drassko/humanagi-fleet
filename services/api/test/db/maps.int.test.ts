// F-13 (design §2–§5, plan P2): the map tables, the site checks and the commit
// against the real database. Imports are recorded through api's tenant entry
// point; the commit runs as humanagi_owner with the tenant set, under forced
// row-level security as the worker will (its role arrives with F-20a). The route
// rows come from the real reduced fixture of site C (CLAUDE.md §5.2); tenants,
// sites, ids, keys and hashes are synthetic.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkPoseGraph, type GraphCheck } from "@humanagi/shared/maps";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db } from "../../src/db/index.js";
import {
  cancelImport,
  importState,
  listMaps,
  recordImport,
  siteChecks,
  versionDetail,
  versionGraph,
  type NewImport,
} from "../../src/db/maps.js";
import {
  newRequestId,
  resetTenantTables,
  seedTwoTenants,
  type Seeded,
} from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig, expectSqlState } from "./support/connections.js";

let superuser: pg.Client;
let platform: pg.Client;
let db: Db;
let seed: Seeded;

const FIXTURES = fileURLToPath(
  new URL("../../../../packages/shared/fixtures/maps/", import.meta.url),
);
const siteC = checkPoseGraph(readFileSync(`${FIXTURES}site-c/graph.json`));
if (!siteC.ok) throw new Error("fixture site C is refused");
const SITE_C: Extract<GraphCheck, { ok: true }> = siteC;

const sha = (s: string): Buffer => createHash("sha256").update(s).digest();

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
});

const A = () => seed.A;

function tx<T>(fn: Parameters<Db["tx"]>[1], tenant = A().tenantId): Promise<T> {
  return db.tx(
    { tenantId: tenant, requestId: newRequestId(), actor: { kind: "system" } },
    fn,
  ) as Promise<T>;
}

interface ImportOptions {
  site?: string;
  cloud?: string;
  graph?: string;
  mapId?: string;
  robotMapId?: string | null;
  robotGraphId?: string | null;
}

/** Records an import (through api) and returns its id and the map it targets. */
async function record(o: ImportOptions = {}): Promise<{ importId: string; mapId: string }> {
  const importId = randomUUID();
  const mapId = o.mapId ?? randomUUID();
  const site = o.site ?? A().siteIds[0];
  const graph = o.graph ?? "graph-1";
  const input: NewImport = {
    importId,
    siteId: site,
    mapId,
    pcd: { fileName: "site.pcd", size: 1200, sha256: sha(o.cloud ?? "cloud-1"), points: 100 },
    graph: {
      fileName: "site.json",
      bytes: Buffer.from(graph),
      sha256: sha(graph),
      header: {
        ...SITE_C.header,
        map_id: o.robotMapId ?? null,
        graph_id: o.robotGraphId ?? null,
      },
      edgeSettings: undefined,
      rows: SITE_C.rows,
      warnings: SITE_C.warnings,
    },
    incomingKey: `t/${A().tenantId}/sites/${site}/maps/${mapId}/incoming/${importId}.pcd`,
    linkSignedAt: new Date(),
    createdBy: seed.persons.p1,
    correlationId: "test-correlation",
  };
  await tx((q) => {
    recordImport(q, input);
    return Promise.resolve();
  });
  return { importId, mapId };
}

/** The worker's step: verifying, then the commit, as humanagi_owner under the tenant. */
async function commit(importId: string, mapId: string): Promise<number | null> {
  await superuser.query(
    "UPDATE app.map_imports SET state = 'verifying', uploaded_at = now() WHERE id = $1",
    [importId],
  );
  await superuser.query("BEGIN");
  try {
    await superuser.query("SET LOCAL ROLE humanagi_owner");
    await superuser.query(
      `SELECT set_config('app.tenant_id', $1, true), set_config('app.actor_kind', 'system', true),
              set_config('app.request_id', $2, true)`,
      [A().tenantId, `commit-${importId}`],
    );
    const result = await superuser.query<{ n: number | null }>(
      "SELECT app.map_import_commit($1, $2) AS n",
      [
        importId,
        {
          object_key: `t/x/maps/${mapId}/bases/b.pcd`,
          size: 1200,
          point_count: 100,
          bounds: { min: [0, 0, 0], max: [1, 1, 1] },
          pcd_header: { version: "0.7" },
          graph_file_key: `t/x/maps/${mapId}/graphs/${importId}.json`,
        },
      ],
    );
    await superuser.query("COMMIT");
    return result.rows[0]?.n ?? null;
  } catch (err) {
    await superuser.query("ROLLBACK");
    throw err;
  }
}

async function importAndCommit(
  o: ImportOptions = {},
): Promise<{ number: number | null; mapId: string; importId: string }> {
  const r = await record(o);
  return { ...r, number: await commit(r.importId, r.mapId) };
}

async function rows<R extends object>(sql: string, params: unknown[] = []): Promise<R[]> {
  return (await superuser.query<R>(sql, params)).rows;
}

/** Technical Plan §5's invariant until F-15. */
async function expectInvariant(site: string): Promise<void> {
  const bad = await rows(
    `SELECT m.id FROM app.maps m
     JOIN app.map_versions cv ON cv.id = m.current_version_id
     WHERE m.site_id = $1
       AND cv.number <> (SELECT max(v.number) FROM app.map_versions v WHERE v.map_id = m.id)
     UNION ALL
     SELECT s.site_id FROM app.site_maps s JOIN app.maps m ON m.id = s.current_map_id
     JOIN app.map_versions cv ON cv.id = m.current_version_id
     WHERE s.site_id = $1
       AND cv.number <> (SELECT max(v.number) FROM app.map_versions v WHERE v.site_id = s.site_id)`,
    [site],
  );
  expect(bad).toEqual([]);
}

describe("recording an import (§2 step 2)", () => {
  it("records it awaiting its upload, with the request's audit sequence", async () => {
    const { importId } = await record();
    const [imp] = await rows<{ state: string; requested_seq: string }>(
      "SELECT state, requested_seq FROM app.map_imports WHERE id = $1",
      [importId],
    );
    const [audit] = await rows<{ seq: string; stage: string }>(
      "SELECT seq, stage FROM app.audit_events WHERE action = 'maps.import.requested' AND target_id = $1",
      [importId],
    );
    expect(imp?.state).toBe("awaiting_upload");
    expect(audit?.stage).toBe("requested");
    expect(imp?.requested_seq).toBe(audit?.seq);
    expect(await tx((q) => importState(q, A().siteIds[0], importId))).toMatchObject({
      state: "awaiting_upload",
      version_number: null,
    });
  });

  it("allows one import in flight per site", async () => {
    await record();
    expect(
      await tx((q) =>
        siteChecks(q, {
          siteId: A().siteIds[0],
          pcdSha256: sha("x"),
          graphSha256: sha("y"),
          robotMapId: null,
          robotGraphId: null,
          excludeImport: null,
        }),
      ),
    ).toEqual(["import_in_progress"]);
    await expectSqlState(record(), "23505");
    // Another site is free.
    await record({ site: A().siteIds[1] });
  });

  it("cancels an import awaiting its upload, audited; nothing else", async () => {
    const { importId, mapId } = await record();
    const site = A().siteIds[0];
    await tx((q) => cancelImport(q, site, importId));
    expect(await rows("SELECT state FROM app.map_imports WHERE id = $1", [importId])).toEqual([
      { state: "cancelled" },
    ]);
    expect(
      await rows(
        "SELECT 1 FROM app.audit_events WHERE action = 'maps.import.cancelled' AND target_id = $1",
        [importId],
      ),
    ).toHaveLength(1);
    await expect(tx((q) => cancelImport(q, site, importId))).rejects.toThrow();
    const second = await importAndCommit();
    await expect(tx((q) => cancelImport(q, site, second.importId))).rejects.toThrow();
    expect(mapId).toBeTruthy();
  });
});

describe("committing an import (§2 step 5.3, app.map_import_commit)", () => {
  it("creates the Map, base, version, route graph and pending grid, current, audited", async () => {
    const { number, mapId, importId } = await importAndCommit();
    expect(number).toBe(1);
    const site = A().siteIds[0];
    expect(
      await rows("SELECT current_map_id, next_version FROM app.site_maps WHERE site_id = $1", [
        site,
      ]),
    ).toEqual([{ current_map_id: mapId, next_version: 2 }]);
    const graph = await tx<Awaited<ReturnType<typeof versionGraph>>>((q) =>
      versionGraph(q, site, 1),
    );
    expect(graph.nodes).toHaveLength(SITE_C.rows.nodes.length);
    expect(graph.edges).toHaveLength(SITE_C.rows.edges.length);
    const first = SITE_C.rows.nodes[0];
    expect(graph.nodes.find((n) => n.id === first?.node_id)).toMatchObject({
      x: first?.x,
      y: first?.y,
      z: first?.z,
      neighbors: first?.neighbors,
    });
    expect(await rows("SELECT state, trust FROM app.map_grids")).toEqual([
      { state: "pending", trust: "display" },
    ]);
    const [imp] = await rows<{ state: string; graph_bytes: Buffer | null; route_rows: unknown }>(
      "SELECT state, graph_bytes, route_rows FROM app.map_imports WHERE id = $1",
      [importId],
    );
    expect(imp).toEqual({ state: "committed", graph_bytes: null, route_rows: null });
    const audit = await rows<{
      stage: string;
      correlates_seq: string | null;
      actor_kind: string;
      details: Record<string, unknown>;
    }>(
      "SELECT stage, correlates_seq, actor_kind, details FROM app.audit_events WHERE target_id = $1 ORDER BY seq",
      [importId],
    );
    expect(audit.map((a) => a.stage)).toEqual(["requested", "succeeded"]);
    expect(audit[1]).toMatchObject({
      actor_kind: "system",
      details: { version_number: 1, requested_by: seed.persons.p1 },
    });
    const detail = await tx<Awaited<ReturnType<typeof versionDetail>>>((q) =>
      versionDetail(q, site, 1),
    );
    expect(detail).toMatchObject({
      number: 1,
      map_id: mapId,
      node_count: SITE_C.rows.nodes.length,
    });
    expect(detail.grid).toMatchObject({ state: "pending" });
    await expectInvariant(site);
  });

  it("repeating the commit returns the same number and changes nothing", async () => {
    const { importId, mapId } = await importAndCommit();
    await superuser.query("BEGIN");
    await superuser.query("SET LOCAL ROLE humanagi_owner");
    await superuser.query("SELECT set_config('app.tenant_id', $1, true)", [A().tenantId]);
    const again = await superuser.query<{ n: number }>(
      "SELECT app.map_import_commit($1, '{}') AS n",
      [importId],
    );
    await superuser.query("COMMIT");
    expect(again.rows[0]?.n).toBe(1);
    expect(await rows("SELECT count(*)::int AS n FROM app.map_versions")).toEqual([{ n: 1 }]);
    expect(mapId).toBeTruthy();
  });

  it("a graph change on the same cloud adds a version to the current Map; a re-map replaces it", async () => {
    const first = await importAndCommit();
    const second = await importAndCommit({ graph: "graph-2", mapId: first.mapId });
    expect(second.number).toBe(2);
    expect(await rows("SELECT count(*)::int AS n FROM app.maps")).toEqual([{ n: 1 }]);
    expect(await rows("SELECT count(*)::int AS n FROM app.map_bases")).toEqual([{ n: 1 }]);
    expect(await rows("SELECT count(*)::int AS n FROM app.map_grids")).toEqual([{ n: 1 }]);
    const remap = await importAndCommit({ cloud: "cloud-2", graph: "graph-3" });
    expect(remap.number).toBe(3);
    expect(
      await rows(
        "SELECT id, replaced_by_map_id IS NOT NULL AS replaced FROM app.maps ORDER BY created_at",
      ),
    ).toEqual([
      { id: first.mapId, replaced: true },
      { id: remap.mapId, replaced: false },
    ]);
    const maps = await tx<Awaited<ReturnType<typeof listMaps>>>((q) => listMaps(q, A().siteIds[0]));
    expect(maps.map((m) => [m.id, m.is_current, m.current_version])).toEqual([
      [remap.mapId, true, 3],
      [first.mapId, false, 2],
    ]);
    await expectInvariant(A().siteIds[0]);
  });

  it("fills a Map's unknown robot ids from the first import that carries them, never changing them", async () => {
    const first = await importAndCommit();
    const robotMap = randomUUID();
    const robotGraph = randomUUID();
    await importAndCommit({
      graph: "graph-2",
      mapId: first.mapId,
      robotMapId: robotMap,
      robotGraphId: robotGraph,
    });
    expect(await rows("SELECT robot_map_id, robot_graph_id FROM app.maps")).toEqual([
      { robot_map_id: robotMap, robot_graph_id: robotGraph },
    ]);
  });

  it("a re-check that fails at commit fails the import with the site code, audited", async () => {
    const robotMap = randomUUID();
    const pending = await record({ site: A().siteIds[1], robotMapId: robotMap, cloud: "cloud-x" });
    // Meanwhile the other site commits a graph of the same robot map.
    await importAndCommit({ robotMapId: robotMap });
    expect(await commit(pending.importId, pending.mapId)).toBeNull();
    expect(
      await rows("SELECT state, failure_reason FROM app.map_imports WHERE id = $1", [
        pending.importId,
      ]),
    ).toEqual([{ state: "failed", failure_reason: "map_on_other_site" }]);
    expect(
      await rows<{ stage: string }>(
        "SELECT stage FROM app.audit_events WHERE target_id = $1 ORDER BY seq",
        [pending.importId],
      ),
    ).toEqual([{ stage: "requested" }, { stage: "failed" }]);
    expect(await rows("SELECT count(*)::int AS n FROM app.map_versions")).toEqual([{ n: 1 }]);
  });
});

describe("the site checks (§3, app.map_site_checks)", () => {
  const check = (o: {
    site?: string;
    cloud: string;
    graph: string;
    robotMapId?: string | null;
    robotGraphId?: string | null;
  }) =>
    tx<string[]>((q) =>
      siteChecks(q, {
        siteId: o.site ?? A().siteIds[0],
        pcdSha256: sha(o.cloud),
        graphSha256: sha(o.graph),
        robotMapId: o.robotMapId ?? null,
        robotGraphId: o.robotGraphId ?? null,
        excludeImport: null,
      }),
    );

  it("finds nothing for a new cloud on an empty site", async () => {
    expect(await check({ cloud: "c", graph: "g" })).toEqual([]);
  });

  it("refuses the current version again (already_current), last", async () => {
    await importAndCommit();
    expect(await check({ cloud: "cloud-1", graph: "graph-1" })).toEqual(["already_current"]);
    expect(await check({ cloud: "cloud-1", graph: "graph-2" })).toEqual([]);
  });

  it("refuses a replaced Map's cloud or robot map id (replaced_map)", async () => {
    const robotMap = randomUUID();
    await importAndCommit({ robotMapId: robotMap });
    await importAndCommit({ cloud: "cloud-2", graph: "graph-2" });
    expect(await check({ cloud: "cloud-1", graph: "graph-9" })).toEqual(["replaced_map"]);
    expect(await check({ cloud: "cloud-9", graph: "graph-9", robotMapId: robotMap })).toEqual([
      "replaced_map",
    ]);
  });

  it("refuses a robot map id used on another site (map_on_other_site)", async () => {
    const robotMap = randomUUID();
    await importAndCommit({ robotMapId: robotMap });
    expect(
      await check({ site: A().siteIds[1], cloud: "c", graph: "g", robotMapId: robotMap }),
    ).toEqual(["map_on_other_site"]);
  });

  it("refuses a different map id on the same cloud (map_id_conflict) and a second graph (second_graph)", async () => {
    const robotMap = randomUUID();
    const robotGraph = randomUUID();
    await importAndCommit({ robotMapId: robotMap, robotGraphId: robotGraph });
    expect(await check({ cloud: "cloud-1", graph: "graph-2", robotMapId: randomUUID() })).toEqual([
      "map_id_conflict",
    ]);
    expect(
      await check({
        cloud: "cloud-2",
        graph: "graph-2",
        robotMapId: robotMap,
        robotGraphId: randomUUID(),
      }),
    ).toEqual(["second_graph"]);
    // Without a header, the identity checks are skipped.
    expect(await check({ cloud: "cloud-1", graph: "graph-2" })).toEqual([]);
  });

  it("does not see another tenant's maps", async () => {
    const robotMap = randomUUID();
    await importAndCommit({ robotMapId: robotMap });
    const b = seed.B;
    expect(
      await tx<string[]>(
        (q) =>
          siteChecks(q, {
            siteId: b.siteIds[0],
            pcdSha256: sha("c"),
            graphSha256: sha("g"),
            robotMapId: robotMap,
            robotGraphId: null,
            excludeImport: null,
          }),
        b.tenantId,
      ),
    ).toEqual([]);
  });
});

describe("append-only tables (§4)", () => {
  it("refuses changing a base, a version or its route graph", async () => {
    await importAndCommit();
    for (const sql of [
      "UPDATE app.map_bases SET size = 1",
      "DELETE FROM app.map_versions",
      "UPDATE app.route_nodes SET name = 'x'",
      "DELETE FROM app.route_edges",
    ]) {
      const err = await expectSqlState(superuser.query(sql), "P0001");
      expect(err.hint, sql).toBe("humanagi:immutable");
    }
  });
});
