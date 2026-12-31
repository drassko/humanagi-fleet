// Synthetic test data (CLAUDE.md §5.2): sites, ids, keys and hashes; the route
// rows come from the real reduced fixture of site C.
/**
 * Committed map versions for tests that need them (F-13 plan P5): a new site of
 * the tenant with two versions of one Map on one cloud, committed as the worker
 * does (`app.map_import_commit` as humanagi_owner under the tenant, the system
 * as the actor).
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkPoseGraph } from "@humanagi/shared/maps";
import { ENGINE_VERSION } from "@humanagi/shared/routes";
import {
  canonicalHash,
  compileEdgeSettings,
  generateGraphFile,
  toRows,
  type MapDocument,
  type VersionTask,
} from "@humanagi/shared/maps/editor";
import type pg from "pg";
import type { Db } from "../../../src/db/index.js";
import { currentMap, versionDocument } from "../../../src/db/map-editor.js";
import { currentVersionId, recordImport } from "../../../src/db/maps.js";
import { SEED, seedSite } from "../fixtures/synthetic/tenants.js";

const GRAPH = readFileSync(
  fileURLToPath(
    new URL("../../../../../packages/shared/fixtures/maps/site-c/graph.json", import.meta.url),
  ),
);
const CHECK = checkPoseGraph(GRAPH);
if (!CHECK.ok) throw new Error("fixture site C is refused");
const SITE_C = CHECK;

const sha = (s: string): Buffer => createHash("sha256").update(s).digest();

/**
 * A new site with versions 1 and 2 of one Map; returns the site and the Map.
 * Version 1 is an import; version 2 is a publish of it (F-15a P5: a second
 * graph on the same cloud is a robot review, not an import).
 */
export async function seedMapSite(
  superuser: pg.Client,
  db: Db,
  tenantId: string,
  personId: string,
): Promise<{ siteId: string; mapId: string }> {
  const ctx = () => ({
    tenantId,
    requestId: `test-${randomUUID()}`,
    actor: { kind: "system" as const },
  });
  const siteId = await db.tx(
    ctx(),
    (q) => seedSite(q, tenantId, `Map site ${randomUUID().slice(0, 8)}`),
    SEED,
  );
  const mapId = randomUUID();
  for (const graph of ["graph-1"]) {
    const importId = randomUUID();
    await db.tx(ctx(), async (q) => {
      // F-15a: the site's current version when requested (null for the first import).
      const baseVersionId = await currentVersionId(q, siteId);
      recordImport(q, {
        importId,
        siteId,
        mapId,
        baseVersionId,
        remapConfirmed: null,
        extraKeys: [],
        pcd: { fileName: "site.pcd", size: 1200, sha256: sha("cloud-1"), points: 100 },
        graph: {
          fileName: "site.json",
          bytes: Buffer.from(graph),
          sha256: sha(graph),
          header: { ...SITE_C.header, map_id: null, graph_id: null },
          edgeSettings: undefined,
          rows: SITE_C.rows,
          warnings: SITE_C.warnings,
        },
        incomingKey: `t/${tenantId}/sites/${siteId}/maps/${mapId}/incoming/${importId}.pcd`,
        linkSignedAt: new Date(),
        createdBy: personId,
        correlationId: "test-seed",
      });
    });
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
        [tenantId, `seed-${importId}`],
      );
      await superuser.query("SELECT app.map_import_commit($1, $2)", [
        importId,
        {
          object_key: `t/${tenantId}/sites/${siteId}/maps/${mapId}/bases/b.pcd`,
          size: 1200,
          point_count: 100,
          bounds: { min_x: 0 },
          pcd_header: { VERSION: "0.7" },
          graph_file_key: `t/${tenantId}/sites/${siteId}/maps/${mapId}/graphs/${importId}.json`,
        },
      ]);
      await superuser.query("COMMIT");
    } catch (err) {
      await superuser.query("ROLLBACK");
      throw err;
    }
  }
  await publishSeedVersion(superuser, db, tenantId, personId, siteId);
  return { siteId, mapId };
}

/**
 * F-15a: publishes the site's current version again as the next version,
 * without the worker: the file is generated with the editor core (so its
 * canonical hash matches what a handover regenerates), the publish is parked
 * with its request audit row, and `app.map_publish_commit` runs as the worker
 * does (humanagi_owner under the tenant, the system as the actor). Returns the
 * new version's number.
 */
export async function publishSeedVersion(
  superuser: pg.Client,
  db: Db,
  tenantId: string,
  personId: string,
  siteId: string,
  edit: (doc: MapDocument) => MapDocument = (d) => d,
  /** F-15d: the POIs' stored capture settings, as `poiRowTasks` builds them; none by default. */
  taskRows: ReadonlyMap<string, Record<string, VersionTask>> = new Map(),
): Promise<number> {
  const ctx = () => ({
    tenantId,
    requestId: `test-${randomUUID()}`,
    actor: { kind: "system" as const },
  });
  const current = await db.tx(ctx(), async (q) => {
    const map = await currentMap(q, siteId);
    return { map, doc: edit(await versionDocument(q, siteId, map.number)) };
  });
  const publishId = randomUUID();
  const versionId = randomUUID();
  const windowStart = 900_000 + Math.floor(Math.random() * 1000) * 1000;
  const { edgeSettings } = compileEdgeSettings(current.doc);
  const bytes = generateGraphFile(current.doc, {
    versionId,
    mapId: current.map.mapId,
    nextNodeId: windowStart,
    edgeSettings,
  });
  const canonical = Buffer.from(await canonicalHash(bytes), "hex");
  await superuser.query("BEGIN");
  try {
    await superuser.query("SET LOCAL ROLE humanagi_owner");
    await superuser.query(
      `SELECT set_config('app.tenant_id', $1, true), set_config('app.actor_kind', 'system', true),
              set_config('app.request_id', $2, true)`,
      [tenantId, `seed-${publishId}`],
    );
    const audit = await superuser.query<{ out_seq: string }>(
      `SELECT out_seq FROM app.audit_append('maps.publish.requested', 'requested', NULL, 'map_publish', $1, -- audit-reviewed: F-15a test seed, a publish's request row
         NULL, $2)`,
      [publishId, { site_id: siteId, map_id: current.map.mapId }],
    );
    await superuser.query(
      `INSERT INTO app.map_publishes (id, tenant_id, site_id, map_id, draft_fencing, base_version_id,
         site_version_id, version_id, window_start, rows, document, graph_bytes, graph_sha256,
         graph_canonical_sha256, requested_seq, created_by, correlation_id)
       VALUES ($1, $2, $3, $4, 0, $5, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'seed')`,
      [
        publishId,
        tenantId,
        siteId,
        current.map.mapId,
        current.map.versionId,
        versionId,
        windowStart,
        JSON.stringify(toRows(current.doc, edgeSettings, taskRows)),
        JSON.stringify(current.doc),
        Buffer.from(bytes),
        createHash("sha256").update(bytes).digest(),
        canonical,
        audit.rows[0]?.out_seq,
        personId,
      ],
    );
    const result = await superuser.query<{ n: number | null }>(
      "SELECT app.map_publish_commit($1, $2, '[]') AS n",
      [
        publishId,
        `t/${tenantId}/sites/${siteId}/maps/${current.map.mapId}/graphs/${versionId}.json`,
      ],
    );
    await superuser.query("COMMIT");
    const n = result.rows[0]?.n;
    if (n === null || n === undefined) throw new Error("the seed publish didn't commit");
    return n;
  } catch (err) {
    await superuser.query("ROLLBACK");
    throw err;
  }
}

const TABLES_SITE_C = readFileSync(
  fileURLToPath(
    new URL("../../../../../packages/shared/fixtures/routes/tables-site-c.bin", import.meta.url),
  ),
);

/**
 * F-17a (plan item 11): a version's travel tables as a ready row from the committed
 * site-C blob (its nodes are the fixture's), so a route publish needs no worker.
 */
export async function seedRouteTables(
  superuser: pg.Client,
  tenantId: string,
  siteId: string,
  number: number,
): Promise<void> {
  await superuser.query(
    `INSERT INTO app.route_travel_tables (tenant_id, version_id, engine_version, status, node_count, tables)
     SELECT $1, v.id, $4, 'ready', 38, $5 FROM app.map_versions v
     WHERE v.tenant_id = $1 AND v.site_id = $2 AND v.number = $3
     ON CONFLICT (tenant_id, version_id) DO UPDATE SET status = 'ready', tables = excluded.tables,
       engine_version = excluded.engine_version, built_at = now()`,
    [tenantId, siteId, number, ENGINE_VERSION, TABLES_SITE_C],
  );
}

/** The site-C node the routable seed puts its POI on (reachable from and back to node 0). */
export const ROUTABLE_POI_NODE = 2;

/**
 * F-17a: a site whose current version is a publish with one POI on node 2 and ready
 * travel tables; node 0 is the dock. Returns the site, the version number and the POI.
 */
export async function seedRoutableSite(
  superuser: pg.Client,
  db: Db,
  tenantId: string,
  personId: string,
): Promise<{ siteId: string; number: number; poiId: string }> {
  const { siteId } = await seedMapSite(superuser, db, tenantId, personId);
  const poiId = randomUUID();
  const number = await publishSeedVersion(superuser, db, tenantId, personId, siteId, (doc) => ({
    ...doc,
    pois: [
      ...doc.pois,
      {
        id: poiId,
        nodeId: ROUTABLE_POI_NODE,
        name: "Seed POI",
        sensorPlatformType: null,
        aim: [],
        tasks: {},
      },
    ],
  }));
  await seedRouteTables(superuser, tenantId, siteId, number);
  return { siteId, number, poiId };
}
