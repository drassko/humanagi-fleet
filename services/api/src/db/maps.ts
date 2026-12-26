/**
 * `api`'s map methods (F-13 design §2–§5, §10; plan P2), under
 * humanagi_tenant_rw inside a tenant transaction. The writes (recording and
 * cancelling an import) queue their audit rows in the same transaction; the
 * commit of an import is the worker's (`app.map_import_commit`, from P4), and
 * make-current is P5's.
 */
import { randomUUID } from "node:crypto";
import { enqueue } from "@humanagi/db";
import type { ExtraKeys, GraphHeader, MapWarning, RouteRows } from "@humanagi/shared/maps";
import { ProblemError } from "../plugins/problem.js";
import type { Query } from "./audited-tx.js";

/** The site-check reasons (§3), as `app.map_site_checks` returns them. */
export type SiteCheckReason =
  | "import_in_progress"
  | "map_on_other_site"
  | "replaced_map"
  | "map_id_conflict"
  | "second_graph"
  | "already_current";

/**
 * F-15a: the editor's import checks (`app.map_editor_checks`, plan item 1) and
 * the commit's compare-and-swap (`map_changed`).
 */
export type EditorCheckReason =
  "map_changed" | "edits_present" | "remap_unconfirmed" | "remap_counts_changed";

/** The re-map confirmation the import dialog sends (F-15a Technical Plan §12). */
export interface RemapConfirmed {
  mapId: string;
  zones: number;
  docks: number;
  notes: number;
}

/** F-15a: the editor's checks on an import request (Technical Plan §12). */
export async function editorChecks(
  q: Query,
  siteId: string,
  pcdSha256: Buffer,
  remap: RemapConfirmed | null,
): Promise<EditorCheckReason[]> {
  const rows = await q.query<{ reasons: EditorCheckReason[] }>(
    "SELECT app.map_editor_checks($1, $2, $3) AS reasons",
    [siteId, pcdSha256, remap === null ? null : JSON.stringify(remap)],
  );
  return rows[0]?.reasons ?? [];
}

/** F-15a: the site's current version id, the base an import or publish compares against (null when none). */
export async function currentVersionId(q: Query, siteId: string): Promise<string | null> {
  const rows = await q.query<{ id: string }>(
    `SELECT m.current_version_id AS id
     FROM app.site_maps s JOIN app.maps m ON m.id = s.current_map_id
     WHERE s.site_id = $1`,
    [siteId],
  );
  return rows[0]?.id ?? null;
}

export interface SiteCheckInput {
  siteId: string;
  pcdSha256: Buffer | null;
  graphSha256: Buffer | null;
  robotMapId: string | null;
  robotGraphId: string | null;
  excludeImport: string | null;
}

/** §3's site checks; make-current passes null hashes and ids (only import_in_progress applies). */
export async function siteChecks(q: Query, c: SiteCheckInput): Promise<SiteCheckReason[]> {
  const rows = await q.query<{ reasons: SiteCheckReason[] }>(
    "SELECT app.map_site_checks($1, $2, $3, $4, $5, $6) AS reasons",
    [c.siteId, c.pcdSha256, c.graphSha256, c.robotMapId, c.robotGraphId, c.excludeImport],
  );
  return rows[0]?.reasons ?? [];
}

/** Who started the site's import in flight, and when, for the import-in-progress refusal (§2). */
export async function importInFlight(
  q: Query,
  siteId: string,
): Promise<{ startedBy: string | null; startedAt: Date } | null> {
  const rows = await q.query<{ started_by: string | null; created_at: Date }>(
    `SELECT p.out_name AS started_by, i.created_at
     FROM app.map_imports i LEFT JOIN app.tenant_people() p ON p.out_person_id = i.created_by
     WHERE i.site_id = $1 AND i.state IN ('awaiting_upload', 'verifying')
     ORDER BY i.created_at LIMIT 1`,
    [siteId],
  );
  const row = rows[0];
  return row ? { startedBy: row.started_by, startedAt: row.created_at } : null;
}

/** The import-in-progress refusal, naming who started the import in flight and when (§2). */
export async function importInProgress(q: Query, siteId: string): Promise<ProblemError> {
  const inFlight = await importInFlight(q, siteId);
  return new ProblemError(
    "import-in-progress",
    inFlight === null
      ? undefined
      : `Started by ${inFlight.startedBy ?? "a former member"} at ${inFlight.startedAt.toISOString()}.`,
  );
}

/** The site, or not-found (row-level security hides other tenants' sites). */
export async function assertSite(q: Query, siteId: string): Promise<void> {
  const rows = await q.query("SELECT 1 FROM app.sites WHERE id = $1", [siteId]);
  if (rows.length === 0) throw new ProblemError("not-found");
}

/** The site's current Map and the SHA-256 of its base, if it has one. */
export async function currentBase(
  q: Query,
  siteId: string,
): Promise<{ mapId: string; sha256: Buffer } | null> {
  const rows = await q.query<{ map_id: string; sha256: Buffer }>(
    `SELECT m.id AS map_id, b.sha256
     FROM app.site_maps s JOIN app.maps m ON m.id = s.current_map_id
     JOIN app.map_versions v ON v.id = m.current_version_id
     JOIN app.map_bases b ON b.id = v.base_id
     WHERE s.site_id = $1`,
    [siteId],
  );
  const row = rows[0];
  return row ? { mapId: row.map_id, sha256: row.sha256 } : null;
}

export interface NewImport {
  importId: string;
  siteId: string;
  /** The current Map's id when the cloud is its base; otherwise the new Map's id, allocated now. */
  mapId: string;
  pcd: { fileName: string; size: number; sha256: Buffer; points: number };
  graph: {
    fileName: string;
    bytes: Buffer;
    sha256: Buffer;
    header: GraphHeader;
    edgeSettings: unknown;
    rows: RouteRows;
    warnings: MapWarning[];
  };
  /** F-15a: the site's current version when requested (null when it has none). */
  baseVersionId: string | null;
  /** F-15a: the re-map confirmation, when the import replaces a Map. */
  remapConfirmed: RemapConfirmed | null;
  /** F-15a: the file's unknown top-level keys, in order. */
  extraKeys: ExtraKeys;
  /** Null when no upload is needed (the cloud is the current Map's base). */
  incomingKey: string | null;
  linkSignedAt: Date | null;
  createdBy: string;
  correlationId: string;
}

const hex = (b: Buffer): string => b.toString("hex");

/**
 * Records an import in `awaiting_upload`, with its `maps.import.requested`
 * audit row; the import row is written after the audit row, so it keeps the
 * row's sequence number (`requested_seq`) for the outcome the worker writes.
 */
export function recordImport(q: Query, i: NewImport): void {
  const ref = q.audit({
    action: "maps.import.requested",
    stage: "requested",
    target: { kind: "map_import", id: i.importId },
    details: {
      site_id: i.siteId,
      pcd_sha256: hex(i.pcd.sha256),
      graph_sha256: hex(i.graph.sha256),
    },
  });
  if (i.remapConfirmed !== null) {
    q.audit({
      action: "maps.remap.confirmed",
      target: { kind: "map_import", id: i.importId },
      details: {
        site_id: i.siteId,
        old_map_id: i.remapConfirmed.mapId,
        zones: i.remapConfirmed.zones,
        docks: i.remapConfirmed.docks,
        notes: i.remapConfirmed.notes,
      },
    });
  }
  q.afterAudit(async (tail) => {
    await tail.query(
      `INSERT INTO app.map_imports (id, tenant_id, site_id, map_id, pcd_file_name, pcd_size, pcd_sha256,
         pcd_points, incoming_key, graph_file_name, graph_bytes, graph_sha256, graph_header, edge_settings,
         route_rows, warnings, requested_seq, created_by, correlation_id, link_signed_at,
         base_version_id, remap_confirmed, extra_keys)
       VALUES ($1, app.current_tenant(), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
         $17, $18, $19, $20, $21, $22)`,
      [
        i.importId,
        i.siteId,
        i.mapId,
        i.pcd.fileName,
        i.pcd.size,
        i.pcd.sha256,
        i.pcd.points,
        i.incomingKey,
        i.graph.fileName,
        i.graph.bytes,
        i.graph.sha256,
        JSON.stringify(i.graph.header),
        i.graph.edgeSettings === undefined ? null : JSON.stringify(i.graph.edgeSettings),
        JSON.stringify(i.graph.rows),
        JSON.stringify(i.graph.warnings),
        tail.seqOf(ref).toString(),
        i.createdBy,
        i.correlationId,
        i.linkSignedAt,
        i.baseVersionId,
        i.remapConfirmed === null ? null : JSON.stringify(i.remapConfirmed),
        JSON.stringify(i.extraKeys),
      ],
    );
  });
}

/** Cancels an import still awaiting its upload; not-found otherwise. Returns its incoming key. */
export async function cancelImport(
  q: Query,
  siteId: string,
  importId: string,
): Promise<{ incomingKey: string | null }> {
  const rows = await q.query<{ incoming_key: string | null }>(
    `UPDATE app.map_imports SET state = 'cancelled', ended_at = now(), graph_bytes = NULL, route_rows = NULL
     WHERE id = $1 AND site_id = $2 AND state = 'awaiting_upload'
     RETURNING incoming_key`,
    [importId, siteId],
  );
  const row = rows[0];
  if (row === undefined) throw new ProblemError("not-found");
  q.audit({
    action: "maps.import.cancelled",
    target: { kind: "map_import", id: importId },
    details: { site_id: siteId },
  });
  return { incomingKey: row.incoming_key };
}

/** The job's deadline: an import job never claimed within 30 minutes expires (§2 step 4). */
export const IMPORT_JOB_EXPIRE_S = 1800;

/**
 * Starts verification (§2 step 4): moves an import from awaiting_upload to
 * verifying and queues its map.import job in the same transaction, with the
 * maps.import.uploaded audit row. A repeated call on an import already past
 * awaiting_upload answers its state and queues nothing; not-found otherwise.
 */
export async function markUploaded(
  q: Query,
  siteId: string,
  importId: string,
  personId: string,
): Promise<{ state: string; queued: boolean }> {
  const moved = await q.query<{ id: string }>(
    `UPDATE app.map_imports SET state = 'verifying', uploaded_at = now()
     WHERE id = $1 AND site_id = $2 AND state = 'awaiting_upload'
     RETURNING id`,
    [importId, siteId],
  );
  if (moved[0] === undefined) {
    const now = await q.query<{ state: string }>(
      "SELECT state FROM app.map_imports WHERE id = $1 AND site_id = $2",
      [importId, siteId],
    );
    const row = now[0];
    if (row === undefined) throw new ProblemError("not-found");
    return { state: row.state, queued: false };
  }
  const jobId = await enqueue(
    q,
    "map.import",
    { importId, requestedBy: personId },
    { uniqueKey: `map-import:${importId}`, expireInSeconds: IMPORT_JOB_EXPIRE_S },
  );
  await q.query("UPDATE app.map_imports SET job_id = $2 WHERE id = $1", [importId, jobId]);
  q.audit({
    action: "maps.import.uploaded",
    target: { kind: "map_import", id: importId },
    details: { site_id: siteId },
  });
  return { state: "verifying", queued: true };
}

export interface ImportStateRow {
  id: string;
  state: string;
  failure_reason: string | null;
  failure_detail: unknown;
  version_number: number | null;
}

export async function importState(
  q: Query,
  siteId: string,
  importId: string,
): Promise<ImportStateRow> {
  const rows = await q.query<ImportStateRow>(
    `SELECT i.id, i.state, i.failure_reason, i.failure_detail, v.number AS version_number
     FROM app.map_imports i LEFT JOIN app.map_versions v ON v.id = i.version_id
     WHERE i.id = $1 AND i.site_id = $2`,
    [importId, siteId],
  );
  const row = rows[0];
  if (row === undefined) throw new ProblemError("not-found");
  return row;
}

export interface MapListRow {
  id: string;
  robot_map_id: string | null;
  robot_graph_id: string | null;
  replaced_by_map_id: string | null;
  current_version: number | null;
  is_current: boolean;
  versions: {
    number: number;
    origin: string;
    note: string | null;
    createdAt: string;
    createdBy: string;
  }[];
}

/** The site's Maps, the current one first, then the newest; each with its versions, newest first. */
export async function listMaps(q: Query, siteId: string): Promise<MapListRow[]> {
  return q.query<MapListRow>(
    `SELECT m.id, m.robot_map_id, m.robot_graph_id, m.replaced_by_map_id,
       cv.number AS current_version,
       (s.current_map_id = m.id) IS TRUE AS is_current,
       coalesce((SELECT jsonb_agg(jsonb_build_object('number', v.number, 'origin', v.origin,
                   'note', v.note, 'createdAt', v.created_at, 'createdBy', v.created_by)
                   ORDER BY v.number DESC)
                 FROM app.map_versions v WHERE v.map_id = m.id), '[]'::jsonb) AS versions
     FROM app.maps m
     LEFT JOIN app.site_maps s ON s.site_id = m.site_id
     LEFT JOIN app.map_versions cv ON cv.id = m.current_version_id
     WHERE m.site_id = $1
     ORDER BY (s.current_map_id = m.id) IS TRUE DESC, m.created_at DESC`,
    [siteId],
  );
}

/** F-14a: a current period (Technical Plan §6): from `currentFrom` on, version `number` of Map `mapId` is current. */
export interface SitePeriod {
  number: number;
  mapId: string;
  currentFrom: string;
}

/** The site's current periods, oldest first (F-14a; reused by the positions read). */
export async function sitePeriods(q: Query, siteId: string): Promise<SitePeriod[]> {
  const rows = await q.query<{ number: number; map_id: string; current_from: Date }>(
    `SELECT number, map_id, current_from FROM app.site_map_periods
     WHERE site_id = $1 ORDER BY current_from, number`,
    [siteId],
  );
  return rows.map((r) => ({
    number: r.number,
    mapId: r.map_id,
    currentFrom: r.current_from.toISOString(),
  }));
}

export interface VersionDetailRow {
  id: string;
  number: number;
  map_id: string;
  origin: string;
  made_current_from: number | null;
  graph_header: GraphHeader;
  edge_settings: unknown;
  warnings: MapWarning[];
  settings: { assumed_robot_speed_mps: number };
  findings: unknown[] | null;
  graph_file_name: string;
  graph_file_key: string;
  base_file_name: string;
  base_size: string;
  base_sha256: Buffer;
  base_points: number;
  base_key: string;
  node_count: number;
  edge_count: number;
  blind_edges: [number, number][];
  speed_edges: { a: number; b: number; speed: number }[];
  grid: {
    state: string;
    warnings: MapWarning[];
    object_key: string | null;
    width: number | null;
    height: number | null;
    resolution_m: number | null;
    origin_x: number | null;
    origin_y: number | null;
    ground_key: string | null;
  } | null;
}

/** A version of the site, by its per-site number; not-found otherwise. */
export async function versionDetail(
  q: Query,
  siteId: string,
  number: number,
): Promise<VersionDetailRow> {
  const rows = await q.query<VersionDetailRow>(
    `SELECT v.id, v.number, v.map_id, v.origin, v.made_current_from, v.graph_header, v.edge_settings,
       v.warnings, v.settings, v.findings, v.graph_file_name, v.graph_file_key,
       b.file_name AS base_file_name, b.size AS base_size, b.sha256 AS base_sha256,
       b.point_count AS base_points, b.object_key AS base_key,
       (SELECT count(*)::int FROM app.route_nodes n WHERE n.version_id = v.id) AS node_count,
       (SELECT count(*)::int FROM app.route_edges e WHERE e.version_id = v.id) AS edge_count,
       coalesce((SELECT jsonb_agg(jsonb_build_array(e.node_a, e.node_b) ORDER BY e.node_a, e.node_b)
                 FROM app.route_edges e WHERE e.version_id = v.id AND e.blind), '[]'::jsonb) AS blind_edges,
       coalesce((SELECT jsonb_agg(jsonb_build_object('a', e.node_a, 'b', e.node_b, 'speed', e.speed)
                   ORDER BY e.node_a, e.node_b)
                 FROM app.route_edges e WHERE e.version_id = v.id AND e.speed IS NOT NULL), '[]'::jsonb)
         AS speed_edges,
       (SELECT jsonb_build_object('state', g.state, 'warnings', g.warnings, 'object_key', g.object_key,
                 'width', g.width, 'height', g.height, 'resolution_m', g.resolution_m,
                 'origin_x', g.origin_x, 'origin_y', g.origin_y, 'ground_key', g.ground_key)
        FROM app.map_grids g WHERE g.base_id = b.id
        -- F-15a: the newest ready grid; while a rebuild is pending, the one before it.
        ORDER BY (g.state = 'ready') DESC, g.algo_version DESC LIMIT 1) AS grid
     FROM app.map_versions v JOIN app.map_bases b ON b.id = v.base_id
     WHERE v.site_id = $1 AND v.number = $2`,
    [siteId, number],
  );
  const row = rows[0];
  if (row === undefined) throw new ProblemError("not-found");
  return row;
}

export interface GraphNodeRow {
  id: number;
  name: string | null;
  x: number;
  y: number;
  z: number;
  heading: number;
  qw: number;
  qx: number;
  qy: number;
  qz: number;
  neighbors: number[];
  /** F-15a: an extra dock (node 0's home role is derived, not stored). */
  dock: boolean;
  /** F-15a: `robot` (recorded by the robot) or `ground_index` (placed on the platform). */
  zSource: "robot" | "ground_index";
}
export interface GraphEdgeRow {
  a: number;
  b: number;
  lengthM: number;
  blind: boolean;
  speed: number | null;
  /** F-15a: planning-only (F15a-D4). */
  direction: "both" | "a_to_b" | "b_to_a";
  costFactor: number | null;
}

/** F-15a: everything a draft opens from (plan items 6 and 11), besides zones and notes. */
export interface VersionGraph {
  versionId: string;
  nodes: GraphNodeRow[];
  edges: GraphEdgeRow[];
  settings: { assumedRobotSpeedMps: number };
  header: {
    mapId: string | null;
    mapName: string | null;
    graphId: string | null;
    graphName: string | null;
  };
  /** The file's unknown top-level keys in order; null until the backfill job has stored them. */
  extraKeys: ExtraKeys | null;
}

/** A version's route graph (for F-14 and F-15); not-found for an unknown version. */
export async function versionGraph(
  q: Query,
  siteId: string,
  number: number,
): Promise<VersionGraph> {
  const versions = await q.query<{
    id: string;
    graph_header: GraphHeader;
    settings: { assumed_robot_speed_mps?: number };
    extra_keys: ExtraKeys | null;
  }>(
    `SELECT v.id, v.graph_header, v.settings, x.extra_keys
     FROM app.map_versions v LEFT JOIN app.map_version_extras x ON x.version_id = v.id
     WHERE v.site_id = $1 AND v.number = $2`,
    [siteId, number],
  );
  const version = versions[0];
  if (version === undefined) throw new ProblemError("not-found");
  const nodes = await q.query<GraphNodeRow>(
    `SELECT node_id AS id, name, public.ST_X(position) AS x, public.ST_Y(position) AS y,
       public.ST_Z(position) AS z, heading, q_w AS qw, q_x AS qx, q_y AS qy, q_z AS qz, neighbors,
       dock, z_source AS "zSource"
     FROM app.route_nodes WHERE version_id = $1 ORDER BY node_id`,
    [version.id],
  );
  const edges = await q.query<GraphEdgeRow>(
    `SELECT node_a AS a, node_b AS b, length_m AS "lengthM", blind, speed, direction,
       cost_factor AS "costFactor"
     FROM app.route_edges WHERE version_id = $1 ORDER BY node_a, node_b`,
    [version.id],
  );
  const h = version.graph_header;
  return {
    versionId: version.id,
    nodes,
    edges,
    settings: { assumedRobotSpeedMps: version.settings.assumed_robot_speed_mps ?? 0.5 },
    header: { mapId: h.map_id, mapName: h.map_name, graphId: h.graph_id, graphName: h.graph_name },
    extraKeys: version.extra_keys,
  };
}

/** A version's graph file as uploaded, for its export (§9); not-found for an unknown version. */
export async function versionGraphFile(
  q: Query,
  siteId: string,
  number: number,
): Promise<{ fileName: string; key: string }> {
  const rows = await q.query<{ graph_file_name: string; graph_file_key: string }>(
    "SELECT graph_file_name, graph_file_key FROM app.map_versions WHERE site_id = $1 AND number = $2",
    [siteId, number],
  );
  const row = rows[0];
  if (row === undefined) throw new ProblemError("not-found");
  return { fileName: row.graph_file_name, key: row.graph_file_key };
}

/**
 * Makes any version of any Map of the site current again (§5, plan P5): copies
 * its rows unchanged into a new version of the same Map with the site's next
 * number (`origin = made_current`), makes that the Map's current version and,
 * if the Map isn't the site's current Map, makes it current, clears its
 * `replaced_by` and marks the Map that was current as replaced by it. Under the
 * lock on the site's `site_maps` row; refused while an import is in flight
 * (`import-in-progress`) and for the site's current version (`already-current`).
 */
export async function makeCurrent(
  q: Query,
  siteId: string,
  number: number,
  personId: string,
): Promise<{ number: number; mapId: string }> {
  const site = await q.query<{ current_map_id: string | null; next_version: number }>(
    "SELECT current_map_id, next_version FROM app.site_maps WHERE site_id = $1 FOR UPDATE",
    [siteId],
  );
  const lock = site[0];
  if (lock === undefined) throw new ProblemError("not-found");
  const source = (
    await q.query<{ id: string; map_id: string; current: boolean }>(
      `SELECT v.id, v.map_id,
         (m.current_version_id = v.id AND m.id = $3) AS current
       FROM app.map_versions v JOIN app.maps m ON m.id = v.map_id
       WHERE v.site_id = $1 AND v.number = $2`,
      [siteId, number, lock.current_map_id],
    )
  )[0];
  if (source === undefined) throw new ProblemError("not-found");
  if (
    (
      await siteChecks(q, {
        siteId,
        pcdSha256: null,
        graphSha256: null,
        robotMapId: null,
        robotGraphId: null,
        excludeImport: null,
      })
    ).includes("import_in_progress")
  ) {
    throw await importInProgress(q, siteId);
  }
  if (source.current) {
    throw new ProblemError(
      "already-current",
      "This version is already the site's current version.",
    );
  }

  const newNumber = lock.next_version;
  const versionId = randomUUID();
  await q.query("UPDATE app.site_maps SET next_version = next_version + 1 WHERE site_id = $1", [
    siteId,
  ]);
  await q.query(
    `INSERT INTO app.map_versions (id, tenant_id, site_id, map_id, base_id, number, origin, made_current_from,
       graph_file_name, graph_file_key, graph_file_sha256, graph_header, edge_settings, warnings, note, created_by,
       settings, graph_canonical_sha256)
     SELECT $2, v.tenant_id, v.site_id, v.map_id, v.base_id, $3, 'made_current', v.number,
       v.graph_file_name, v.graph_file_key, v.graph_file_sha256, v.graph_header, v.edge_settings, v.warnings,
       'Made current again from version ' || v.number, $4, v.settings, v.graph_canonical_sha256
     FROM app.map_versions v WHERE v.id = $1`,
    [source.id, versionId, newNumber, personId],
  );
  // F-15a (plan item 6): every platform column is copied until P4 replaces make-current.
  await q.query(
    `INSERT INTO app.route_nodes (tenant_id, version_id, node_id, name, position, q_w, q_x, q_y, q_z, neighbors,
       dock, z_source)
     SELECT n.tenant_id, $2, n.node_id, n.name, n.position, n.q_w, n.q_x, n.q_y, n.q_z, n.neighbors,
       n.dock, n.z_source
     FROM app.route_nodes n WHERE n.version_id = $1`,
    [source.id, versionId],
  );
  await q.query(
    `INSERT INTO app.route_edges (tenant_id, version_id, node_a, node_b, length_m, blind, speed, direction,
       cost_factor)
     SELECT e.tenant_id, $2, e.node_a, e.node_b, e.length_m, e.blind, e.speed, e.direction, e.cost_factor
     FROM app.route_edges e WHERE e.version_id = $1`,
    [source.id, versionId],
  );
  await q.query(
    `INSERT INTO app.map_version_extras (tenant_id, version_id, extra_keys)
     SELECT x.tenant_id, $2, x.extra_keys FROM app.map_version_extras x WHERE x.version_id = $1`,
    [source.id, versionId],
  );
  await q.query(
    "UPDATE app.maps SET current_version_id = $2, replaced_by_map_id = NULL, replaced_at = NULL WHERE id = $1",
    [source.map_id, versionId],
  );
  // F-14a: the new version is current from now (Technical Plan §6).
  await q.query(
    `INSERT INTO app.site_map_periods (tenant_id, site_id, map_id, version_id, number, current_from)
     SELECT tenant_id, site_id, map_id, id, number, now() FROM app.map_versions WHERE id = $1`,
    [versionId],
  );
  if (lock.current_map_id !== source.map_id) {
    if (lock.current_map_id !== null) {
      await q.query(
        "UPDATE app.maps SET replaced_by_map_id = $2, replaced_at = now() WHERE id = $1",
        [lock.current_map_id, source.map_id],
      );
    }
    await q.query("UPDATE app.site_maps SET current_map_id = $2 WHERE site_id = $1", [
      siteId,
      source.map_id,
    ]);
  }
  q.audit({
    action: "maps.version.made_current",
    target: { kind: "map_version", id: versionId },
    details: { site_id: siteId, map_id: source.map_id, from_number: number, new_number: newNumber },
  });
  return { number: newNumber, mapId: source.map_id };
}

/**
 * The point cloud of a version, for its export (§9): audited first
 * (`maps.cloud.exported`); the caller then signs the link. Not-found for an
 * unknown version.
 */
export async function exportCloud(
  q: Query,
  siteId: string,
  number: number,
): Promise<{ key: string; fileName: string }> {
  const rows = await q.query<{ id: string; object_key: string; file_name: string; sha256: Buffer }>(
    `SELECT v.id, b.object_key, b.file_name, b.sha256
     FROM app.map_versions v JOIN app.map_bases b ON b.id = v.base_id
     WHERE v.site_id = $1 AND v.number = $2`,
    [siteId, number],
  );
  const row = rows[0];
  if (row === undefined) throw new ProblemError("not-found");
  q.audit({
    action: "maps.cloud.exported",
    target: { kind: "map_version", id: row.id },
    details: { site_id: siteId, number, sha256: row.sha256.toString("hex") },
  });
  return { key: row.object_key, fileName: row.file_name };
}
