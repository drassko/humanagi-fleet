// F-13 (design §2–§5, plans P2 and P4): the map tables, the site checks, the
// commit and the imports sweep against the real database. Imports are recorded
// through api's tenant entry point; the P2 commit tests run as humanagi_owner
// with the tenant set, under forced row-level security; from P4 the worker's own
// roles commit, fail and sweep. The route rows come from the real reduced
// fixture of site C (CLAUDE.md §5.2); tenants, sites, ids, keys and hashes are
// synthetic.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkPoseGraph, type GraphCheck } from "@humanagi/shared/maps";
import { decodeLiveEvent } from "@humanagi/shared/live/schema";
import { createCoreDb, type CoreDb } from "@humanagi/db";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb, type Db } from "../../src/db/index.js";
import {
  cancelImport,
  currentVersionId,
  importState,
  listMaps,
  makeCurrent,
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
  SEED,
  type Seeded,
} from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig, expectSqlState } from "./support/connections.js";

let superuser: pg.Client;
let platform: pg.Client;
let db: Db;
let seed: Seeded;
let workerLogin: pg.Client;
let worker: CoreDb;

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
  workerLogin = await connect("humanagi_worker");
  worker = createCoreDb(dbConfig("humanagi_worker"), {
    tenantRole: "humanagi_worker_rw",
    applicationName: "maps-test",
    max: 2,
  });
});

afterAll(async () => {
  await worker.close();
  await workerLogin.end();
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
  /** F-15a: the base version recorded; the site's current version when omitted. */
  baseVersionId?: string | null;
  remapConfirmed?: NewImport["remapConfirmed"];
  extraKeys?: NewImport["extraKeys"];
}

/** Records an import (through api) and returns its id and the map it targets. */
async function record(o: ImportOptions = {}): Promise<{ importId: string; mapId: string }> {
  const importId = randomUUID();
  const mapId = o.mapId ?? randomUUID();
  const site = o.site ?? A().siteIds[0];
  const graph = o.graph ?? "graph-1";
  const input: Omit<NewImport, "baseVersionId"> = {
    importId,
    siteId: site,
    mapId,
    remapConfirmed: o.remapConfirmed ?? null,
    extraKeys: o.extraKeys ?? [],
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
  await tx(async (q) => {
    const baseVersionId =
      o.baseVersionId !== undefined ? o.baseVersionId : await currentVersionId(q, site);
    recordImport(q, { ...input, baseVersionId });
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
    // §5: the invariant holds after every import, committed or refused at commit.
    await expectInvariant();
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

/** Technical Plan §5's invariant until F-15, at one site or at every site. */
async function expectInvariant(site: string | null = null): Promise<void> {
  const bad = await rows(
    `SELECT m.id FROM app.maps m
     JOIN app.map_versions cv ON cv.id = m.current_version_id
     WHERE ($1::uuid IS NULL OR m.site_id = $1)
       AND cv.number <> (SELECT max(v.number) FROM app.map_versions v WHERE v.map_id = m.id)
     UNION ALL
     SELECT s.site_id FROM app.site_maps s JOIN app.maps m ON m.id = s.current_map_id
     JOIN app.map_versions cv ON cv.id = m.current_version_id
     WHERE ($1::uuid IS NULL OR s.site_id = $1)
       AND cv.number <> (SELECT max(v.number) FROM app.map_versions v WHERE v.site_id = s.site_id)`,
    [site],
  );
  expect(bad).toEqual([]);
  // F-14a: every version has exactly one current period, starting when it was
  // created (import and make-current both make the new version current).
  const unperiodised = await rows(
    `SELECT v.id FROM app.map_versions v
     WHERE ($1::uuid IS NULL OR v.site_id = $1)
       AND (SELECT count(*) FROM app.site_map_periods p
            WHERE p.version_id = v.id AND p.current_from = v.created_at
              AND p.number = v.number AND p.map_id = v.map_id) <> 1`,
    [site],
  );
  expect(unperiodised).toEqual([]);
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

  it("compares with the base the current version uses, not the Map's oldest base", async () => {
    const { mapId } = await importAndCommit();
    // An older base on the same Map that no version uses (as F-15's derived bases will be).
    await superuser.query(
      `INSERT INTO app.map_bases (tenant_id, map_id, object_key, file_name, size, sha256,
         point_count, bounds, pcd_header, created_at)
       VALUES ($1, $2, 'k', 'older.pcd', 1, $3, 1, '{}', '{}', now() - interval '1 day')`,
      [A().tenantId, mapId, sha("cloud-older")],
    );
    expect(await check({ cloud: "cloud-1", graph: "graph-1" })).toEqual(["already_current"]);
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

describe("site.maps.changed (F-14a)", () => {
  it("is notified on hf_live_site when an import commits, and not when a check refuses it", async () => {
    const listener = await connect("postgres");
    const heard: string[] = [];
    listener.on("notification", (n) => {
      if (n.channel === "hf_live_site" && n.payload) heard.push(n.payload);
    });
    await listener.query("LISTEN hf_live_site");
    try {
      await importAndCommit();
      await vi.waitFor(() => expect(heard).toHaveLength(1));
      expect(decodeLiveEvent(heard[0] ?? "")).toMatchObject({
        type: "site.maps.changed",
        tenantId: A().tenantId,
        siteId: A().siteIds[0],
      });
      // The same cloud and graph again: refused at commit by the site checks.
      const again = await record();
      expect(await commit(again.importId, again.mapId)).toBeNull();
      await new Promise((r) => setTimeout(r, 200));
      expect(heard).toHaveLength(1);
    } finally {
      await listener.end();
    }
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
      // F-14a: the current periods.
      "UPDATE app.site_map_periods SET number = 1",
      "DELETE FROM app.site_map_periods",
    ]) {
      const err = await expectSqlState(superuser.query(sql), "P0001");
      expect(err.hint, sql).toBe("humanagi:immutable");
    }
  });
});

// P4: the worker's own roles (design §7; the F-20a note) ---------------------

/**
 * Runs `sql` as the worker in tenant A's transaction, as the system. The
 * TypeScript entry point's audit check counts only queued entries, so these
 * calls pass the fixture exemption; the worker's own (Python) check also counts
 * the rows these functions append (ADR-0051), and the tests read those rows.
 */
function asWorker<R extends object>(sql: string, params: unknown[]): Promise<R[]> {
  return worker.tx(
    { tenantId: A().tenantId, requestId: newRequestId(), actor: { kind: "system" } },
    (q) => q.query<R>(sql, params),
    SEED,
  );
}

async function markVerifying(
  importId: string,
  uploadedAgo = "0 seconds",
  jobId: string | null = null,
) {
  await superuser.query(
    `UPDATE app.map_imports SET state = 'verifying', uploaded_at = now() - $2::interval, job_id = $3
     WHERE id = $1`,
    [importId, uploadedAgo, jobId],
  );
}

interface Sweep {
  skipped?: boolean;
  expired?: number;
  failed?: number;
  cleanup?: { tenant_id: string; import_id: string; key: string }[];
  ended?: {
    tenant_id: string;
    site_id: string;
    import_id: string;
    correlation_id: string;
    state: string;
    reason: string;
  }[];
}

async function sweep(): Promise<Sweep> {
  const r = await workerLogin.query<{ s: Sweep }>(
    "SELECT app.map_imports_sweep('1 hour', '30 minutes') AS s",
  );
  return r.rows[0]?.s ?? {};
}

async function outcome(
  importId: string,
): Promise<{ stage: string; reason: unknown; correlates: boolean }[]> {
  return rows(
    `SELECT e.stage, e.details -> 'failure_reason' AS reason,
            e.correlates_seq IS NOT DISTINCT FROM i.requested_seq AS correlates
     FROM app.audit_events e JOIN app.map_imports i ON i.id = e.target_id
     WHERE e.target_id = $1 AND e.stage <> 'requested' ORDER BY e.seq`,
    [importId],
  );
}

/** A job in tenant A on a queue no worker serves, then dead with `reason`. */
async function deadJob(reason: "failed" | "expired"): Promise<string> {
  const id = await db.tx(
    { tenantId: A().tenantId, requestId: newRequestId(), actor: { kind: "system" } },
    async (q) => {
      const r = await q.query<{ id: string }>("SELECT app.job_enqueue('dbtest.maps', '{}') AS id");
      return r[0]?.id as string;
    },
    SEED,
  );
  await superuser.query(
    `UPDATE app.job_slots SET state = 'dead', dead_reason = $2, finished_at = now() WHERE id = $1`,
    [id, reason],
  );
  return id;
}

describe("the worker's commit and failure (P4)", () => {
  it("the worker commits an import in the job's tenant; the commit's audit row satisfies its audit check", async () => {
    const { importId, mapId } = await record();
    await markVerifying(importId);
    const n = await asWorker<{ n: number }>("SELECT app.map_import_commit($1, $2) AS n", [
      importId,
      {
        object_key: `t/x/maps/${mapId}/bases/b.pcd`,
        size: 1200,
        point_count: 100,
        bounds: { min_x: 0 },
        pcd_header: { VERSION: "0.7" },
        graph_file_key: `t/x/maps/${mapId}/graphs/${importId}.json`,
      },
    ]);
    expect(n).toEqual([{ n: 1 }]);
    expect(await outcome(importId)).toEqual([
      { stage: "succeeded", reason: null, correlates: true },
    ]);
    await expectInvariant(A().siteIds[0]);
  });

  it("app.map_import_fail fails a verifying import once, audited; a retry changes nothing", async () => {
    const { importId } = await record();
    await markVerifying(importId);
    const fail = () =>
      asWorker<{ done: boolean }>("SELECT app.map_import_fail($1, 'upload_mismatch', $2) AS done", [
        importId,
        { detail: "SHA-256 differs" },
      ]);
    expect(await fail()).toEqual([{ done: true }]);
    expect(await fail()).toEqual([{ done: false }]);
    expect(
      await rows(
        "SELECT state, failure_reason, graph_bytes IS NULL AS cleared FROM app.map_imports WHERE id = $1",
        [importId],
      ),
    ).toEqual([{ state: "failed", failure_reason: "upload_mismatch", cleared: true }]);
    expect(await outcome(importId)).toEqual([
      { stage: "failed", reason: "upload_mismatch", correlates: true },
    ]);
  });

  it("every ending of an import with an upload leaves its incoming key to clean up", async () => {
    const cancelled = await record();
    await tx((q) => cancelImport(q, A().siteIds[0], cancelled.importId));
    const committed = await importAndCommit({ site: A().siteIds[1] });
    const pending = await rows<{ id: string; same: boolean }>(
      "SELECT id, cleanup_pending = incoming_key AS same FROM app.map_imports ORDER BY created_at",
    );
    expect(pending).toEqual([
      { id: cancelled.importId, same: true },
      { id: committed.importId, same: true },
    ]);
  });

  it("the worker's login reaches no map table outside a tenant transaction", async () => {
    await expectSqlState(workerLogin.query("SELECT 1 FROM app.map_imports"), "42501");
  });
});

describe("the imports sweep (§2; the F-20a note, app.map_imports_sweep)", () => {
  it("expires an import whose link is older than an hour, audited, and hands its key out until cleaned", async () => {
    const { importId } = await record();
    await superuser.query(
      "UPDATE app.map_imports SET link_signed_at = now() - interval '2 hours' WHERE id = $1",
      [importId],
    );
    const first = await sweep();
    expect(first).toMatchObject({ expired: 1, failed: 0 });
    // Each import it ends is returned, for the worker's maps.import.failed line.
    expect(first.ended).toHaveLength(1);
    expect(first.ended?.[0]).toMatchObject({
      tenant_id: A().tenantId,
      site_id: A().siteIds[0],
      import_id: importId,
      state: "expired",
      reason: "expired",
    });
    expect(first.ended?.[0]?.correlation_id).toMatch(/.+/);
    expect(
      await rows("SELECT state, failure_reason FROM app.map_imports WHERE id = $1", [importId]),
    ).toEqual([{ state: "expired", failure_reason: "expired" }]);
    expect(await outcome(importId)).toEqual([
      { stage: "failed", reason: "expired", correlates: true },
    ]);
    const key = first.cleanup?.find((c) => c.import_id === importId);
    expect(key).toMatchObject({ tenant_id: A().tenantId });
    // Not cleaned yet: handed out again on the next tick.
    expect((await sweep()).cleanup?.some((c) => c.import_id === importId)).toBe(true);
    const cleaned = await workerLogin.query<{ n: number }>(
      "SELECT app.map_imports_cleaned($1) AS n",
      [JSON.stringify([key])],
    );
    expect(cleaned.rows).toEqual([{ n: 1 }]);
    expect((await sweep()).cleanup?.some((c) => c.import_id === importId)).toBe(false);
  });

  it("fails a verifying import whose job is dead (processing_error) or expired (expired)", async () => {
    const failed = await record();
    await markVerifying(failed.importId, "0 seconds", await deadJob("failed"));
    const expired = await record({ site: A().siteIds[1] });
    await markVerifying(expired.importId, "0 seconds", await deadJob("expired"));
    const ended = await sweep();
    expect(ended).toMatchObject({ expired: 0, failed: 2 });
    expect(ended.ended?.map((e) => [e.import_id, e.state, e.reason]).sort()).toEqual(
      [
        [failed.importId, "failed", "processing_error"],
        [expired.importId, "failed", "expired"],
      ].sort(),
    );
    expect(
      await rows(
        "SELECT id, state, failure_reason FROM app.map_imports WHERE id = ANY($1::uuid[]) ORDER BY failure_reason",
        [[failed.importId, expired.importId]],
      ),
    ).toEqual([
      { id: expired.importId, state: "failed", failure_reason: "expired" },
      { id: failed.importId, state: "failed", failure_reason: "processing_error" },
    ]);
    expect(await outcome(failed.importId)).toEqual([
      { stage: "failed", reason: "processing_error", correlates: true },
    ]);
  });

  it("fails a verifying import 30 minutes after its upload whatever its job (the backstop)", async () => {
    const { importId } = await record();
    await markVerifying(importId, "31 minutes");
    expect(await sweep()).toMatchObject({ failed: 1 });
    expect(
      await rows("SELECT state, failure_reason FROM app.map_imports WHERE id = $1", [importId]),
    ).toEqual([{ state: "failed", failure_reason: "processing_error" }]);
  });

  it("leaves recent imports alone, and other tenants' imports to their own tenant", async () => {
    const waiting = await record();
    const verifying = await record({ site: A().siteIds[1] });
    await markVerifying(verifying.importId, "5 minutes");
    expect(await sweep()).toMatchObject({ expired: 0, failed: 0, cleanup: [], ended: [] });
    expect(
      await rows("SELECT state FROM app.map_imports WHERE id = ANY($1::uuid[]) ORDER BY state", [
        [waiting.importId, verifying.importId],
      ]),
    ).toEqual([{ state: "awaiting_upload" }, { state: "verifying" }]);
  });

  it("is skipped while another session holds its lock", async () => {
    const holder = await connect("postgres");
    try {
      await holder.query("BEGIN");
      await holder.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('humanagi.maps.imports-sweep', 0))",
      );
      expect(await sweep()).toEqual({ skipped: true });
      await holder.query("COMMIT");
    } finally {
      await holder.end();
    }
    expect(await sweep()).toMatchObject({ expired: 0 });
  });

  it("only the worker's login may run the sweep", async () => {
    await expectSqlState(
      superuser.query(
        "SET ROLE humanagi_api; SELECT app.map_imports_sweep('1 hour', '30 minutes')",
      ),
      "42501",
    );
    await superuser.query("RESET ROLE");
  });
});

// P5: make-current (§5) -------------------------------------------------------

describe("make-current (§5)", () => {
  const make = (n: number) =>
    tx<{ number: number; mapId: string }>((q) =>
      makeCurrent(q, A().siteIds[0], n, seed.persons.p1),
    );

  async function version(n: number) {
    return (
      await rows<{
        map_id: string;
        origin: string;
        made_current_from: number | null;
        note: string | null;
        nodes: number;
        edges: number;
      }>(
        `SELECT v.map_id, v.origin, v.made_current_from, v.note,
           (SELECT count(*)::int FROM app.route_nodes n WHERE n.version_id = v.id) AS nodes,
           (SELECT count(*)::int FROM app.route_edges e WHERE e.version_id = v.id) AS edges
         FROM app.map_versions v WHERE v.site_id = $1 AND v.number = $2`,
        [A().siteIds[0], n],
      )
    )[0];
  }

  async function current() {
    return (
      await rows<{ map_id: string; number: number }>(
        `SELECT s.current_map_id AS map_id, v.number FROM app.site_maps s
         JOIN app.maps m ON m.id = s.current_map_id JOIN app.map_versions v ON v.id = m.current_version_id
         WHERE s.site_id = $1`,
        [A().siteIds[0]],
      )
    )[0];
  }

  it("copies a version of the current Map under the next number and makes it current, audited", async () => {
    const first = await importAndCommit();
    await importAndCommit({ graph: "graph-2", mapId: first.mapId });
    expect(await make(1)).toEqual({ number: 3, mapId: first.mapId });
    const v1 = await version(1);
    expect(await version(3)).toEqual({
      ...v1,
      origin: "made_current",
      made_current_from: 1,
      note: "Made current again from version 1",
    });
    expect(await current()).toEqual({ map_id: first.mapId, number: 3 });
    expect(
      await rows<{ action: string; details: unknown }>(
        "SELECT action, details FROM app.audit_events WHERE action = 'maps.version.made_current'",
      ),
    ).toEqual([
      {
        action: "maps.version.made_current",
        details: { site_id: A().siteIds[0], map_id: first.mapId, from_number: 1, new_number: 3 },
      },
    ]);
    await expectInvariant(A().siteIds[0]);
  });

  it("makes a replaced Map current again and marks the one that was current as replaced by it", async () => {
    const old = await importAndCommit();
    const remap = await importAndCommit({ cloud: "cloud-2", graph: "graph-2" });
    expect(await make(1)).toEqual({ number: 3, mapId: old.mapId });
    expect(await current()).toEqual({ map_id: old.mapId, number: 3 });
    expect(
      await rows("SELECT id, replaced_by_map_id FROM app.maps ORDER BY created_at", []),
    ).toEqual([
      { id: old.mapId, replaced_by_map_id: null },
      { id: remap.mapId, replaced_by_map_id: old.mapId },
    ]);
    await expectInvariant(A().siteIds[0]);
    // And back again: version 2 of the re-mapped Map becomes number 4.
    expect(await make(2)).toEqual({ number: 4, mapId: remap.mapId });
    await expectInvariant(A().siteIds[0]);
  });

  it("refuses the site's current version (already-current) and any version while an import is in flight", async () => {
    const first = await importAndCommit();
    await importAndCommit({ graph: "graph-2", mapId: first.mapId });
    await expect(make(2)).rejects.toMatchObject({ slug: "already-current" });
    await record();
    await expect(make(1)).rejects.toMatchObject({ slug: "import-in-progress" });
    expect(await rows("SELECT count(*)::int AS n FROM app.map_versions")).toEqual([{ n: 2 }]);
  });

  it("answers not-found for a version or a site with none", async () => {
    await expect(make(1)).rejects.toMatchObject({ slug: "not-found" });
    await importAndCommit();
    await expect(make(7)).rejects.toMatchObject({ slug: "not-found" });
  });
});

describe("F-15a: what an import records and commits (plan item 9)", () => {
  it("records the site's current version as the base, and commits the file's unknown keys in order", async () => {
    const first = await importAndCommit({ extraKeys: [["vendor", { a: 1 }]] });
    expect(first.number).toBe(1);
    const [v1] = await rows<{ id: string }>(
      "SELECT id FROM app.map_versions WHERE map_id = $1 AND number = 1",
      [first.mapId],
    );
    expect(
      await rows("SELECT extra_keys FROM app.map_version_extras WHERE version_id = $1", [v1?.id]),
    ).toEqual([{ extra_keys: [["vendor", { a: 1 }]] }]);
    expect(
      await rows("SELECT base_version_id FROM app.map_imports WHERE id = $1", [first.importId]),
    ).toEqual([{ base_version_id: null }]);

    const second = await importAndCommit({
      mapId: first.mapId,
      graph: "graph-2",
      extraKeys: [
        ["z", 1],
        ["a", 2],
      ],
    });
    expect(second.number).toBe(2);
    expect(
      await rows("SELECT base_version_id FROM app.map_imports WHERE id = $1", [second.importId]),
    ).toEqual([{ base_version_id: v1?.id }]);
    expect(
      await rows(
        `SELECT x.extra_keys FROM app.map_version_extras x JOIN app.map_versions v ON v.id = x.version_id
         WHERE v.map_id = $1 AND v.number = 2`,
        [first.mapId],
      ),
    ).toEqual([
      {
        extra_keys: [
          ["z", 1],
          ["a", 2],
        ],
      },
    ]);
  });
});
