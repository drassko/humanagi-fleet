/**
 * The robot page's capture reads (F-12 §10), under humanagi_tenant_rw: the
 * verified captures of a robot's runs recorded at a site, newest first, and
 * what is still on the robot (files listed, not yet verified), with its
 * refusals. A robot moved to another site shows, on each site's page, only
 * the runs recorded there.
 */
import { ProblemError } from "../plugins/problem.js";
import type { Query } from "./audited-tx.js";

export interface CaptureRow {
  id: string;
  run_id: string;
  file_id: string;
  poi_ref: string | null;
  task_ref: string | null;
  slot: string;
  output: string;
  data_kind: string;
  content_type: string;
  size: string;
  verified_at: Date;
  /** verified_at as PostgreSQL prints it, to the microsecond, for the cursor. */
  verified_key: string;
  object_key: string;
  /** F-15b: the capture's POI link, null while the sweep hasn't reached it. */
  link_poi_id: string | null;
  link_poi_name: string | null;
  link_method: string | null;
  link_reason: string | null;
  link_reason_detail: Record<string, unknown> | null;
}

export interface UploadStatusRow {
  listed_files: string;
  listed_bytes: string;
  runs_awaiting: string;
  kit_changed: boolean;
}

export interface RefusalRow {
  run_id: string | null;
  file_id: string;
  reason: string;
  count: number;
  last_at: Date;
}

/**
 * The robot, if the site may show it: it is there now, or it has runs
 * recorded there. Returns whether it is at the site now; not-found otherwise.
 */
export async function robotForCaptures(
  q: Query,
  siteId: string,
  robotId: string,
): Promise<{ here: boolean }> {
  const rows = await q.query<{ here: boolean; ran_here: boolean }>(
    `SELECT r.site_id IS NOT DISTINCT FROM $2::uuid AS here,
       EXISTS (SELECT 1 FROM app.mission_runs m
               WHERE m.tenant_id = r.tenant_id AND m.robot_id = r.id AND m.site_id = $2) AS ran_here
     FROM app.robots r WHERE r.id = $1`,
    [robotId, siteId],
  );
  const row = rows[0];
  if (row === undefined || (!row.here && !row.ran_here)) throw new ProblemError("not-found");
  return { here: row.here };
}

/** Verified captures of the robot's runs at the site, newest first; `limit + 1` rows. */
export function capturesPage(
  q: Query,
  siteId: string,
  robotId: string,
  limit: number,
  after: [string, string] | undefined,
): Promise<CaptureRow[]> {
  return q.query<CaptureRow>(
    `SELECT c.id, c.run_id, c.file_id, c.poi_ref, c.task_ref, c.slot, c.output, c.data_kind,
       c.content_type, c.size, c.verified_at, c.verified_at::text AS verified_key, c.object_key,
       l.poi_id AS link_poi_id, p.name AS link_poi_name, l.method AS link_method,
       l.reason AS link_reason, l.reason_detail AS link_reason_detail
     FROM app.captures c
     JOIN app.mission_runs m ON m.tenant_id = c.tenant_id AND m.id = c.run_id
     LEFT JOIN app.poi_links l ON l.tenant_id = c.tenant_id AND l.capture_id = c.id
     LEFT JOIN app.map_pois p
       ON p.tenant_id = l.tenant_id AND p.version_id = l.version_id AND p.poi_id = l.poi_id
     WHERE c.robot_id = $1 AND m.site_id = $2 AND c.state = 'verified'
       AND ($4::timestamptz IS NULL OR (c.verified_at, c.id) < ($4::timestamptz, $5::uuid))
     ORDER BY c.verified_at DESC, c.id DESC
     LIMIT $3`,
    [robotId, siteId, limit + 1, after?.[0] ?? null, after?.[1] ?? null],
  );
}

/**
 * What the robot still owes for its runs at the site: listed files not yet
 * verified in runs still awaiting files, those runs, and whether a kit changed
 * during one of them.
 */
export async function uploadStatus(
  q: Query,
  siteId: string,
  robotId: string,
): Promise<UploadStatusRow> {
  const rows = await q.query<UploadStatusRow>(
    `SELECT
       (SELECT count(*) FROM app.captures c
          JOIN app.mission_runs m ON m.tenant_id = c.tenant_id AND m.id = c.run_id
          WHERE c.robot_id = $1 AND m.site_id = $2 AND c.state = 'listed'
            AND m.data_status = 'awaiting_files') AS listed_files,
       (SELECT coalesce(sum(c.size), 0) FROM app.captures c
          JOIN app.mission_runs m ON m.tenant_id = c.tenant_id AND m.id = c.run_id
          WHERE c.robot_id = $1 AND m.site_id = $2 AND c.state = 'listed'
            AND m.data_status = 'awaiting_files') AS listed_bytes,
       (SELECT count(*) FROM app.mission_runs m
          WHERE m.robot_id = $1 AND m.site_id = $2 AND m.data_status = 'awaiting_files') AS runs_awaiting,
       (SELECT coalesce(bool_or(m.kit_changed), false) FROM app.mission_runs m
          WHERE m.robot_id = $1 AND m.site_id = $2 AND m.data_status = 'awaiting_files') AS kit_changed`,
    [robotId, siteId],
  );
  const row = rows[0];
  if (row === undefined) throw new Error("upload status returned no row");
  return row;
}

/**
 * The robot's refusals for its runs at the site (matched by the robot's own
 * run ID, as ingest records them), and, on its current site's page only,
 * those of no run (UNKNOWN_RUN, a first manifest refused).
 */
export function refusals(
  q: Query,
  siteId: string,
  robotId: string,
  here: boolean,
): Promise<RefusalRow[]> {
  return q.query<RefusalRow>(
    `SELECT m.id AS run_id, f.file_id, f.reason, f.count, f.last_at
     FROM app.upload_refusals f
     LEFT JOIN app.mission_runs m ON m.tenant_id = f.tenant_id AND m.robot_id = f.robot_id
       AND m.robot_run_id::text = f.robot_run_id
     WHERE f.robot_id = $1
       AND ((m.id IS NOT NULL AND m.site_id = $2) OR (m.id IS NULL AND $3::boolean))
     ORDER BY f.last_at DESC
     LIMIT 50`,
    [robotId, siteId, here],
  );
}
