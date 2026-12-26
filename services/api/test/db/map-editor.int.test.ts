// F-15a (plan item 9; design Technical Plan §2, §8, §9, §12): the editor's
// database functions against the real database. The worker's commits run as
// humanagi_owner with the tenant set, under forced row-level security, as
// maps.int.test.ts does; handovers and id reservations run through api's
// tenant entry point. The route rows come from the real reduced fixture of
// site C (CLAUDE.md §5.2), through seedMapSite; zones, notes, docks, tenants,
// ids, keys and hashes are synthetic.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkPoseGraph, type GraphCheck } from "@humanagi/shared/maps";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db } from "../../src/db/index.js";
import {
  currentVersionId,
  makeCurrent,
  recordImport,
  type RemapConfirmed,
} from "../../src/db/maps.js";
import {
  newRequestId,
  resetTenantTables,
  SEED,
  seedTwoTenants,
  type Seeded,
} from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig, expectSqlState } from "./support/connections.js";
import { seedMapSite } from "./support/maps.js";

let superuser: pg.Client;
let platform: pg.Client;
let workerLogin: pg.Client;
let db: Db;
let seed: Seeded;
let site: { siteId: string; mapId: string };

const FIXTURES = fileURLToPath(
  new URL("../../../../packages/shared/fixtures/maps/", import.meta.url),
);
const siteC = checkPoseGraph(readFileSync(`${FIXTURES}site-c/graph.json`));
if (!siteC.ok) throw new Error("fixture site C is refused");
const SITE_C: Extract<GraphCheck, { ok: true }> = siteC;

const sha = (s: string): Buffer => createHash("sha256").update(s).digest();
const tenant = () => seed.A.tenantId;
const person = () => seed.persons.p1;

beforeAll(async () => {
  superuser = await connect("postgres");
  platform = await connect("humanagi_platform");
  workerLogin = await connect("humanagi_worker");
  db = createDb(dbConfig("humanagi_api"));
});

afterAll(async () => {
  await db.close();
  await workerLogin.end();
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

/** Runs `fn` as humanagi_owner under tenant A, with the system as the actor (the worker's commits). */
async function asWorker<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  await superuser.query("BEGIN");
  try {
    await superuser.query("SET LOCAL ROLE humanagi_owner");
    await superuser.query(
      `SELECT set_config('app.tenant_id', $1, true), set_config('app.actor_kind', 'system', true),
              set_config('app.request_id', $2, true)`,
      [tenant(), newRequestId()],
    );
    const result = await fn(superuser);
    await superuser.query("COMMIT");
    return result;
  } catch (err) {
    await superuser.query("ROLLBACK");
    throw err;
  }
}

/** api's tenant entry point, as tenant A's person p1 (unaudited test writes: SEED). */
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

async function current(): Promise<{ id: string; number: number }> {
  const [row] = await rows<{ id: string; number: number }>(
    `SELECT v.id, v.number FROM app.maps m JOIN app.map_versions v ON v.id = m.current_version_id
     WHERE m.id = $1`,
    [site.mapId],
  );
  if (!row) throw new Error("no current version");
  return row;
}

interface PublishRows {
  nodes: Record<string, unknown>[];
  edges: Record<string, unknown>[];
  zones: Record<string, unknown>[];
  notes: Record<string, unknown>[];
  header: Record<string, unknown>;
  settings: Record<string, unknown>;
  extra_keys: unknown[];
  edge_settings: unknown[];
}

/** Technical Plan §8's rows from a version's stored rows, as toRows would build them. */
async function rowsOf(versionId: string): Promise<PublishRows> {
  const nodes = await rows<Record<string, unknown>>(
    `SELECT node_id, name, public.ST_X(position) AS x, public.ST_Y(position) AS y, public.ST_Z(position) AS z,
       q_w, q_x, q_y, q_z, neighbors, dock, z_source
     FROM app.route_nodes WHERE version_id = $1 ORDER BY node_id`,
    [versionId],
  );
  const edges = await rows<Record<string, unknown>>(
    `SELECT node_a, node_b, length_m, blind, speed, direction, cost_factor
     FROM app.route_edges WHERE version_id = $1 ORDER BY node_a, node_b`,
    [versionId],
  );
  return {
    nodes,
    edges,
    zones: [],
    notes: [],
    header: { map_id: null, map_name: "Site C", graph_id: null, graph_name: null },
    settings: { assumed_robot_speed_mps: 0.5 },
    extra_keys: [["vendor_note", { kept: true }]],
    edge_settings: [],
  };
}

const ZONE = {
  zone_id: randomUUID(),
  kind: "speed",
  geometry: {
    type: "Polygon",
    coordinates: [
      [
        [0, 0],
        [2, 0],
        [2, 2],
        [0, 2],
        [0, 0],
      ],
    ],
  },
  speed_limit_mps: 0.3,
  z_min: null,
  z_max: null,
  name: "Slow corridor",
};

interface PublishOptions {
  rows?: PublishRows;
  siteVersionId?: string;
  baseVersionId?: string;
  acknowledged?: Record<string, unknown>;
  createdAgo?: string;
  withDraft?: boolean;
}

/** Parks a publish as api's requestPublish does (audit row first, then the publish), and a draft in `publishing`. */
async function park(o: PublishOptions = {}): Promise<{ id: string; versionId: string }> {
  const cur = await current();
  const id = randomUUID();
  const versionId = randomUUID();
  const r = o.rows ?? (await rowsOf(cur.id));
  await asWorker(async (c) => {
    const audit = await c.query<{ out_seq: string }>(
      `SELECT out_seq FROM app.audit_append('maps.publish.requested', 'requested', NULL, 'map_publish', $1, -- audit-reviewed: F-15a test, the publish's request row
         NULL, $2)`,
      [id, { site_id: site.siteId, map_id: site.mapId }],
    );
    if (o.withDraft !== false) {
      await c.query(
        `INSERT INTO app.map_drafts (tenant_id, map_id, site_id, base_version_id, document, revision, state,
           created_by)
         VALUES ($1, $2, $3, $4, '{"v":"before"}', 4, 'publishing', $5)
         ON CONFLICT (map_id) DO UPDATE SET state = 'publishing'`,
        [tenant(), site.mapId, site.siteId, cur.id, person()],
      );
    }
    await c.query(
      `INSERT INTO app.map_publishes (id, tenant_id, site_id, map_id, draft_fencing, base_version_id,
         site_version_id, version_id, window_start, rows, document, graph_bytes, graph_sha256,
         graph_canonical_sha256, acknowledged, findings, note, requested_seq, created_by, correlation_id,
         created_at)
       VALUES ($1, $2, $3, $4, 1, $5, $6, $7, 5000, $8, '{"v":"published"}', '\\x7b7d', $9, $10, $11,
         '[{"rule":"island","id":"node:7","severity":"inheritable","detail":"x"}]', 'Slowed a corridor', $12,
         $13, 'test', now() - $14::interval)`,
      [
        id,
        tenant(),
        site.siteId,
        site.mapId,
        o.baseVersionId ?? cur.id,
        o.siteVersionId ?? cur.id,
        versionId,
        JSON.stringify(r),
        sha("file"),
        sha("canonical"),
        o.acknowledged ?? {},
        audit.rows[0]?.out_seq,
        person(),
        o.createdAgo ?? "0 seconds",
      ],
    );
  });
  return { id, versionId };
}

function commitPublish(id: string, gridWarnings: unknown[] = []): Promise<number | null> {
  return asWorker(async (c) => {
    const r = await c.query<{ n: number | null }>(
      "SELECT app.map_publish_commit($1, $2, $3) AS n",
      [id, `t/x/graphs/${id}.json`, JSON.stringify(gridWarnings)],
    );
    return r.rows[0]?.n ?? null;
  });
}

/** Records an import as api does and commits it as the worker does; returns the version number or null. */
async function importCloud(
  cloud: string,
  o: { remap?: RemapConfirmed | null; baseVersionId?: string | null } = {},
): Promise<{ number: number | null; importId: string; mapId: string }> {
  const importId = randomUUID();
  const sameCloud = cloud === "cloud-1";
  const mapId = sameCloud ? site.mapId : randomUUID();
  await asPerson(async (q) => {
    const base =
      o.baseVersionId !== undefined ? o.baseVersionId : await currentVersionId(q, site.siteId);
    recordImport(q, {
      importId,
      siteId: site.siteId,
      mapId,
      baseVersionId: base,
      remapConfirmed: o.remap ?? null,
      extraKeys: [],
      pcd: { fileName: "site.pcd", size: 1200, sha256: sha(cloud), points: 100 },
      graph: {
        fileName: "site.json",
        bytes: Buffer.from(`graph-${importId}`),
        sha256: sha(`graph-${importId}`),
        header: { ...SITE_C.header, map_id: null, graph_id: null },
        edgeSettings: undefined,
        rows: SITE_C.rows,
        warnings: SITE_C.warnings,
      },
      incomingKey: sameCloud ? null : `t/x/maps/${mapId}/incoming/${importId}.pcd`,
      linkSignedAt: new Date(),
      createdBy: person(),
      correlationId: "test",
    });
  });
  await superuser.query(
    "UPDATE app.map_imports SET state = 'verifying', uploaded_at = now() WHERE id = $1",
    [importId],
  );
  const number = await asWorker(async (c) => {
    const r = await c.query<{ n: number | null }>("SELECT app.map_import_commit($1, $2) AS n", [
      importId,
      {
        object_key: `t/x/maps/${mapId}/bases/b.pcd`,
        size: 1200,
        point_count: 100,
        bounds: {},
        pcd_header: {},
        graph_file_key: `t/x/maps/${mapId}/graphs/${importId}.json`,
      },
    ]);
    return r.rows[0]?.n ?? null;
  });
  return { number, importId, mapId };
}

async function failureOf(importId: string): Promise<string | null> {
  const [row] = await rows<{ failure_reason: string | null }>(
    "SELECT failure_reason FROM app.map_imports WHERE id = $1",
    [importId],
  );
  return row?.failure_reason ?? null;
}

describe("the publish commit (Technical Plan §8)", () => {
  it("creates the version with its rows, zones, notes and keys, resets the draft, and repeats as a no-op", async () => {
    const before = await current();
    const r = await rowsOf(before.id);
    const node = r.nodes[1] as Record<string, unknown>;
    node.dock = true;
    node.z_source = "ground_index";
    (r.edges[0] as Record<string, unknown>).direction = "a_to_b";
    (r.edges[0] as Record<string, unknown>).cost_factor = 2;
    r.zones = [ZONE];
    r.notes = [{ note_id: randomUUID(), x: 1, y: 1, text: "Door sticks" }];
    r.edge_settings = [{ nodes: [0, 1], speed: 0.3 }];
    const { id, versionId } = await park({ rows: r });
    const warning = { rule: "grid_node_unknown", id: "node:3", severity: "warning", detail: "x" };

    const number = await commitPublish(id, [warning]);
    expect(number).toBe(before.number + 1);

    const [v] = await rows<Record<string, unknown>>(
      `SELECT origin, graph_file_name, note, settings, findings, edge_settings, draft_base_version_id,
         graph_header ->> 'next_node_id' AS next_node_id, graph_header ->> 'map_name' AS map_name
       FROM app.map_versions WHERE id = $1`,
      [versionId],
    );
    expect(v).toMatchObject({
      origin: "published",
      graph_file_name: `map-v${String(number)}.json`,
      note: "Slowed a corridor",
      settings: { assumed_robot_speed_mps: 0.5 },
      edge_settings: [{ nodes: [0, 1], speed: 0.3 }],
      draft_base_version_id: before.id,
      next_node_id: "5000",
      map_name: "Site C",
    });
    expect((v?.findings as unknown[]).length).toBe(2);
    expect(
      await rows(
        "SELECT dock, z_source FROM app.route_nodes WHERE version_id = $1 AND node_id = $2",
        [versionId, node.node_id],
      ),
    ).toEqual([{ dock: true, z_source: "ground_index" }]);
    expect(
      await rows(
        "SELECT direction, cost_factor FROM app.route_edges WHERE version_id = $1 ORDER BY node_a, node_b LIMIT 1",
        [versionId],
      ),
    ).toEqual([{ direction: "a_to_b", cost_factor: 2 }]);
    expect(
      await rows(
        "SELECT kind, speed_limit_mps, public.GeometryType(geometry) AS g FROM app.map_zones WHERE version_id = $1",
        [versionId],
      ),
    ).toEqual([{ kind: "speed", speed_limit_mps: 0.3, g: "POLYGON" }]);
    expect(await rows("SELECT text FROM app.map_notes WHERE version_id = $1", [versionId])).toEqual(
      [{ text: "Door sticks" }],
    );
    expect(
      await rows("SELECT extra_keys FROM app.map_version_extras WHERE version_id = $1", [
        versionId,
      ]),
    ).toEqual([{ extra_keys: [["vendor_note", { kept: true }]] }]);
    expect((await current()).id).toBe(versionId);
    expect(
      await rows("SELECT number FROM app.site_map_periods WHERE version_id = $1", [versionId]),
    ).toEqual([{ number }]);
    expect(
      await rows(
        "SELECT state, base_version_id, revision, document FROM app.map_drafts WHERE map_id = $1",
        [site.mapId],
      ),
    ).toEqual([
      { state: "editing", base_version_id: versionId, revision: 5, document: { v: "published" } },
    ]);
    expect(
      await rows("SELECT state, graph_bytes, rows, document FROM app.map_publishes WHERE id = $1", [
        id,
      ]),
    ).toEqual([{ state: "committed", graph_bytes: null, rows: null, document: null }]);
    const outcome = await rows<{ stage: string; details: Record<string, unknown> }>(
      `SELECT stage, details FROM app.audit_events
       WHERE tenant_id = $1 AND action = 'maps.publish.requested' AND target_id = $2 ORDER BY seq`,
      [tenant(), id],
    );
    expect(outcome.map((o) => o.stage)).toEqual(["requested", "succeeded"]);
    expect(outcome[1]?.details).toMatchObject({ version_number: number });

    // A repeated commit returns the same number and changes nothing.
    expect(await commitPublish(id)).toBe(number);
    expect(
      await rows("SELECT count(*)::int AS n FROM app.map_versions WHERE map_id = $1", [site.mapId]),
    ).toEqual([{ n: 3 }]);
  });

  it("raises the counter above the highest node id it stores", async () => {
    const r = await rowsOf((await current()).id);
    await superuser.query("UPDATE app.maps SET next_node_id = 10 WHERE id = $1", [site.mapId]);
    const { id } = await park({ rows: r });
    await commitPublish(id);
    const highest = Math.max(...r.nodes.map((n) => n.node_id as number));
    expect(await rows("SELECT next_node_id FROM app.maps WHERE id = $1", [site.mapId])).toEqual([
      { next_node_id: highest + 1 },
    ]);
  });

  it("fails map_changed when the site moved on, returns NULL, and returns NULL again", async () => {
    const [v1] = await rows<{ id: string }>(
      "SELECT id FROM app.map_versions WHERE map_id = $1 AND number = 1",
      [site.mapId],
    );
    const { id, versionId } = await park({ siteVersionId: v1?.id ?? "" });
    expect(await commitPublish(id)).toBeNull();
    expect(
      await rows(
        "SELECT state, failure_reason, cleanup_pending, graph_bytes FROM app.map_publishes WHERE id = $1",
        [id],
      ),
    ).toEqual([
      {
        state: "failed",
        failure_reason: "map_changed",
        cleanup_pending: `t/${tenant()}/sites/${site.siteId}/maps/${site.mapId}/graphs/${versionId}.json`,
        graph_bytes: null,
      },
    ]);
    expect(await rows("SELECT state FROM app.map_drafts WHERE map_id = $1", [site.mapId])).toEqual([
      { state: "editing" },
    ]);
    expect(await commitPublish(id)).toBeNull();
    expect(
      await rows("SELECT count(*)::int AS n FROM app.map_versions WHERE id = $1", [versionId]),
    ).toEqual([{ n: 0 }]);
  });

  it("fails map_not_current on a Map a re-map replaced", async () => {
    const { id } = await park({ withDraft: false });
    const remap = await importCloud("cloud-2");
    expect(remap.number).not.toBeNull();
    expect(await commitPublish(id)).toBeNull();
    expect(await rows("SELECT failure_reason FROM app.map_publishes WHERE id = $1", [id])).toEqual([
      { failure_reason: "map_not_current" },
    ]);
  });

  it("map_publish_fail changes nothing on a publish that has ended", async () => {
    const { id } = await park();
    await commitPublish(id);
    const ended = await asWorker((c) =>
      c.query<{ r: boolean }>("SELECT app.map_publish_fail($1, 'expired', NULL) AS r", [id]),
    );
    expect(ended.rows[0]?.r).toBe(false);
    expect(await rows("SELECT state FROM app.map_publishes WHERE id = $1", [id])).toEqual([
      { state: "committed" },
    ]);
  });
});

describe("handovers and id windows (Technical Plan §9)", () => {
  it("allocates windows that never overlap, even when requested together", async () => {
    const cur = await current();
    const windows = await Promise.all(
      Array.from({ length: 6 }, () =>
        asPerson((q) =>
          q.query<{ window_start: number; window_end: number }>(
            "SELECT window_start, window_end FROM app.map_handover_create($1, $2, $3, 'export')",
            [site.mapId, cur.id, seed.A.robotId],
          ),
        ),
      ),
    );
    const starts = windows
      .map((w) => (w as { window_start: number }[])[0]?.window_start ?? -1)
      .sort((a, b) => a - b);
    for (let i = 1; i < starts.length; i++)
      expect((starts[i] ?? 0) - (starts[i - 1] ?? 0)).toBe(1000);
    const [map] = await rows<{ next_node_id: number }>(
      "SELECT next_node_id FROM app.maps WHERE id = $1",
      [site.mapId],
    );
    expect(map?.next_node_id).toBe((starts.at(-1) ?? 0) + 1000);
  });

  it("an accepted review keeps the robot's window; reserving ids moves the counter", async () => {
    const cur = await current();
    const [exported] = await asPerson<{ window_start: number; window_end: number }[]>((q) =>
      q.query(
        "SELECT window_start, window_end FROM app.map_handover_create($1, $2, $3, 'export')",
        [site.mapId, cur.id, seed.A.robotId],
      ),
    );
    const [accepted] = await asPerson<{ window_start: number; window_end: number }[]>((q) =>
      q.query(
        "SELECT window_start, window_end FROM app.map_handover_create($1, $2, $3, 'review_accepted')",
        [site.mapId, cur.id, seed.A.robotId],
      ),
    );
    expect(accepted).toEqual(exported);
    const [first] = await asPerson<{ first: number }[]>((q) =>
      q.query("SELECT app.map_ids_reserve($1, 50) AS first", [site.mapId]),
    );
    expect(first?.first).toBe(exported?.window_end);
    await expectSqlState(
      asPerson((q) => q.query("SELECT app.map_ids_reserve($1, 1001)", [site.mapId])),
      "22023",
    );
  });

  it("taking the draft raises its fencing number", async () => {
    const cur = await current();
    await superuser.query(
      `INSERT INTO app.map_drafts (tenant_id, map_id, site_id, base_version_id, document, created_by)
       VALUES ($1, $2, $3, $4, '{}', $5)`,
      [tenant(), site.mapId, site.siteId, cur.id, person()],
    );
    const take = () =>
      asPerson<{ f: number }[]>((q) =>
        q.query("SELECT app.map_draft_take($1, $2) AS f", [site.mapId, person()]),
      );
    expect((await take())[0]?.f).toBe(1);
    expect((await take())[0]?.f).toBe(2);
  });
});

describe("the import commit's F-15a checks (Technical Plan §8, §12)", () => {
  it("fails map_changed when the site's current version moved after the request", async () => {
    const [v1] = await rows<{ id: string }>(
      "SELECT id FROM app.map_versions WHERE map_id = $1 AND number = 1",
      [site.mapId],
    );
    const r = await importCloud("cloud-1", { baseVersionId: v1?.id ?? null });
    expect(r.number).toBeNull();
    expect(await failureOf(r.importId)).toBe("map_changed");
  });

  it("refuses a same-cloud file over a Map with a published version (edits_present, until P5)", async () => {
    const { id } = await park();
    await commitPublish(id);
    const r = await importCloud("cloud-1");
    expect(r.number).toBeNull();
    expect(await failureOf(r.importId)).toBe("edits_present");
    expect(
      await asPerson<{ r: string[] }[]>((q) =>
        q.query("SELECT app.map_editor_checks($1, $2, NULL) AS r", [site.siteId, sha("cloud-1")]),
      ),
    ).toEqual([{ r: ["edits_present"] }]);
  });

  it("a re-map over zones needs the confirmed counts, then closes the old draft", async () => {
    const r = await rowsOf((await current()).id);
    r.zones = [ZONE];
    r.notes = [{ note_id: randomUUID(), x: 1, y: 1, text: "n" }];
    (r.nodes[2] as Record<string, unknown>).dock = true;
    const { id } = await park({ rows: r });
    await commitPublish(id);

    const unconfirmed = await importCloud("cloud-2");
    expect(await failureOf(unconfirmed.importId)).toBe("remap_unconfirmed");
    const wrong = await importCloud("cloud-2", {
      remap: { mapId: site.mapId, zones: 1, docks: 0, notes: 1 },
    });
    expect(await failureOf(wrong.importId)).toBe("remap_counts_changed");

    const right = await importCloud("cloud-2", {
      remap: { mapId: site.mapId, zones: 1, docks: 1, notes: 1 },
    });
    expect(right.number).not.toBeNull();
    expect(await rows("SELECT replaces_map_id FROM app.maps WHERE id = $1", [right.mapId])).toEqual(
      [{ replaces_map_id: site.mapId }],
    );
    expect(
      await rows("SELECT state, holder_id FROM app.map_drafts WHERE map_id = $1", [site.mapId]),
    ).toEqual([{ state: "closed", holder_id: null }]);
    const audit = await rows<{ details: Record<string, unknown> }>(
      `SELECT details FROM app.audit_events
       WHERE tenant_id = $1 AND action = 'maps.draft.discarded' AND target_id = $2`,
      [tenant(), site.mapId],
    );
    expect(audit.map((a) => a.details)).toEqual([{ site_id: site.siteId, reason: "remap" }]);
    const confirmed = await rows<{ details: Record<string, unknown> }>(
      `SELECT details FROM app.audit_events
       WHERE tenant_id = $1 AND action = 'maps.remap.confirmed' AND target_id = $2`,
      [tenant(), right.importId],
    );
    expect(confirmed.map((a) => a.details)).toEqual([
      { site_id: site.siteId, old_map_id: site.mapId, zones: 1, docks: 1, notes: 1 },
    ]);
  });

  it("a re-map with nothing to lose needs no confirmation; the new Map's counter starts above the file", async () => {
    const r = await importCloud("cloud-3");
    expect(r.number).not.toBeNull();
    const highest = Math.max(...SITE_C.rows.nodes.map((n) => n.node_id));
    const fileNext = SITE_C.header.next_node_id ?? 0;
    expect(await rows("SELECT next_node_id FROM app.maps WHERE id = $1", [r.mapId])).toEqual([
      { next_node_id: 1000 + Math.max(fileNext, highest + 1) },
    ]);
  });
});

describe("every platform column is carried forward (Technical Plan §2)", () => {
  /** Columns a copy sets itself: identity, numbering and provenance. */
  const OWN: Record<string, string[]> = {
    map_versions: [
      "id",
      "number",
      "origin",
      "made_current_from",
      "note",
      "created_by",
      "created_at",
      "draft_base_version_id",
      "findings",
    ],
    route_nodes: ["version_id"],
    route_edges: ["version_id"],
  };

  async function columns(table: string): Promise<string[]> {
    return (
      await rows<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'app' AND table_name = $1 ORDER BY ordinal_position`,
        [table],
      )
    ).map((r) => r.column_name);
  }

  it("make-current copies every column of a published version (until P4)", async () => {
    const r = await rowsOf((await current()).id);
    (r.nodes[0] as Record<string, unknown>).dock = true;
    (r.nodes[0] as Record<string, unknown>).z_source = "ground_index";
    (r.edges[0] as Record<string, unknown>).direction = "b_to_a";
    (r.edges[0] as Record<string, unknown>).cost_factor = 3;
    r.settings = { assumed_robot_speed_mps: 0.4 };
    const { id, versionId } = await park({ rows: r });
    const published = await commitPublish(id);
    // Back to version 1, then make the published version current again.
    await asPerson((q) => makeCurrent(q, site.siteId, 1, person()));
    const made = await asPerson<{ number: number }>((q) =>
      makeCurrent(q, site.siteId, published ?? 0, person()),
    );
    const [copy] = await rows<{ id: string }>(
      "SELECT id FROM app.map_versions WHERE site_id = $1 AND number = $2",
      [site.siteId, made.number],
    );
    for (const table of ["map_versions", "route_nodes", "route_edges"]) {
      const compare = (await columns(table)).filter((c) => !(OWN[table] ?? []).includes(c));
      const key = table === "map_versions" ? "id" : "version_id";
      const order =
        table === "route_nodes"
          ? "ORDER BY node_id"
          : table === "route_edges"
            ? "ORDER BY node_a, node_b"
            : "";
      const read = (v: string) =>
        rows(
          `SELECT ${compare.map((c) => `"${c}"`).join(", ")} FROM app.${table} WHERE ${key} = $1 ${order}`,
          [v],
        );
      expect(await read(copy?.id ?? ""), table).toEqual(await read(versionId));
    }
    expect(
      await rows("SELECT extra_keys FROM app.map_version_extras WHERE version_id = $1", [copy?.id]),
    ).toEqual([{ extra_keys: [["vendor_note", { kept: true }]] }]);
  });

  it("the publish commit reads a key for every route column (a new column fails here)", async () => {
    // Derived or set by the commit itself: identity, tenancy, the generated heading and the PostGIS point.
    const derived = new Set(["tenant_id", "version_id", "heading", "position"]);
    const nodeKeys = new Set([
      "node_id",
      "name",
      "q_w",
      "q_x",
      "q_y",
      "q_z",
      "neighbors",
      "dock",
      "z_source",
    ]);
    const edgeKeys = new Set([
      "node_a",
      "node_b",
      "length_m",
      "blind",
      "speed",
      "direction",
      "cost_factor",
    ]);
    expect(
      (await columns("route_nodes")).filter((c) => !derived.has(c) && !nodeKeys.has(c)),
    ).toEqual([]);
    expect(
      (await columns("route_edges")).filter((c) => !derived.has(c) && !edgeKeys.has(c)),
    ).toEqual([]);
  });
});

describe("append-only rows and the sweep", () => {
  it("zones, notes, extras and handovers never change", async () => {
    const { id, versionId } = await park({
      rows: { ...(await rowsOf((await current()).id)), zones: [ZONE] },
    });
    await commitPublish(id);
    await expectSqlState(
      superuser.query("UPDATE app.map_zones SET name = 'x' WHERE version_id = $1", [versionId]),
      "P0001",
    );
    await expectSqlState(
      superuser.query("DELETE FROM app.map_version_extras WHERE version_id = $1", [versionId]),
      "P0001",
    );
  });

  it("fails a publish still queued after 15 minutes, returns its object, and clears it once deleted", async () => {
    const { id, versionId } = await park({ createdAgo: "20 minutes" });
    // The dev stack's worker sweeps every 60 s too: retry while it holds the lock;
    // either sweep may be the one that fails the publish.
    type Swept = {
      skipped?: boolean;
      publish_cleanup: { tenant_id: string; publish_id: string; key: string }[];
    };
    let r: Swept = { skipped: true, publish_cleanup: [] };
    for (let attempt = 0; r.skipped === true && attempt < 20; attempt++) {
      if (attempt > 0) await new Promise((done) => setTimeout(done, 250));
      const result = await workerLogin.query<{ r: Swept }>(
        "SELECT app.map_imports_sweep(interval '1 hour', interval '1 hour') AS r",
      );
      r = result.rows[0]?.r ?? r;
    }
    const key = `t/${tenant()}/sites/${site.siteId}/maps/${site.mapId}/graphs/${versionId}.json`;
    expect(r.publish_cleanup).toContainEqual({ tenant_id: tenant(), publish_id: id, key });
    expect(
      await rows("SELECT state, failure_reason FROM app.map_publishes WHERE id = $1", [id]),
    ).toEqual([{ state: "failed", failure_reason: "expired" }]);
    const cleaned = await workerLogin.query<{ n: number }>(
      "SELECT app.map_publishes_cleaned($1) AS n",
      [JSON.stringify([{ tenant_id: tenant(), publish_id: id, key }])],
    );
    expect(cleaned.rows[0]?.n).toBe(1);
    expect(await rows("SELECT cleanup_pending FROM app.map_publishes WHERE id = $1", [id])).toEqual(
      [{ cleanup_pending: null }],
    );
  });
});
