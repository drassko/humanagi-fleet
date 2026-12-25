// Synthetic (CLAUDE.md §5.2): Maps, samples, state rows, events and commands for the history read's tests.
/**
 * Seeding helpers for test/db/history.int.test.ts (F-14b plan item 5), as the
 * superuser. Times are JS Dates; the history read takes any period within 90
 * days, so tests place theirs a few hours back.
 */
import type pg from "pg";

const RANDOM_32 = "decode(md5(random()::text) || md5(random()::text), 'hex')";

/** A Map with one version current from `currentFrom` (version `number` of the site). */
export async function seedMap(
  s: pg.Client,
  tenantId: string,
  siteId: string,
  mapId: string,
  number: number,
  currentFrom: Date,
  personId: string,
  name = "Hall (synthetic)",
): Promise<void> {
  await s.query(
    `INSERT INTO app.maps (id, tenant_id, site_id, import_id, created_by, robot_map_name)
     VALUES ($1, $2, $3, gen_random_uuid(), $4, $5) ON CONFLICT (id) DO NOTHING`,
    [mapId, tenantId, siteId, personId, name],
  );
  await s.query(
    `INSERT INTO app.map_bases (tenant_id, map_id, object_key, file_name, size, sha256,
       point_count, bounds, pcd_header)
     SELECT $1, $2, 'k', 'seed.pcd', 1, ${RANDOM_32}, 1, '{}', '{}'
     WHERE NOT EXISTS (SELECT 1 FROM app.map_bases WHERE map_id = $2)`,
    [tenantId, mapId],
  );
  const v = await s.query<{ id: string }>(
    `INSERT INTO app.map_versions (tenant_id, site_id, map_id, base_id, number, origin,
       graph_file_name, graph_file_key, graph_file_sha256, graph_header, created_by, created_at)
     VALUES ($1, $2, $3, (SELECT id FROM app.map_bases WHERE map_id = $3 LIMIT 1), $4, 'import',
       'seed.json', 'k', ${RANDOM_32}, '{}', $5, $6)
     RETURNING id`,
    [tenantId, siteId, mapId, number, personId, currentFrom],
  );
  const versionId = v.rows[0]?.id ?? "";
  await s.query(
    `INSERT INTO app.site_map_periods (tenant_id, site_id, map_id, version_id, number, current_from)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [tenantId, siteId, mapId, versionId, number, currentFrom],
  );
  await s.query(`UPDATE app.maps SET current_version_id = $2 WHERE id = $1`, [mapId, versionId]);
}

/** A map-frame sample at (x, y), version 0 (placed by time). */
export async function seedSample(
  s: pg.Client,
  tenantId: string,
  robotId: string,
  siteId: string,
  time: Date,
  x: number,
  y: number,
  frame: "map" | "unknown" = "map",
): Promise<void> {
  await s.query(
    `INSERT INTO app.telemetry_samples (tenant_id, robot_id, site_id, time, frame, x_m, y_m,
       heading_rad, map_version, confidence)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 0, 0, 0.9)`,
    [
      tenantId,
      robotId,
      siteId,
      time,
      frame,
      frame === "map" ? x : null,
      frame === "map" ? y : null,
    ],
  );
}

/** A state-change row (F-45). */
export async function seedState(
  s: pg.Client,
  tenantId: string,
  robotId: string,
  time: Date,
  values: { siteId: string | null; connected?: boolean; activity?: string; gapBefore?: boolean },
): Promise<void> {
  await s.query(
    `INSERT INTO app.robot_state_changes (tenant_id, robot_id, time, connected, site_id, activity,
       paused, manual_run, changed, gap_before)
     VALUES ($1, $2, $3, $4, $5, $6, false, false, '{activity}', $7)`,
    [
      tenantId,
      robotId,
      time,
      values.connected ?? true,
      values.siteId,
      values.activity ?? "navigating",
      values.gapBefore ?? false,
    ],
  );
}

/** A robot event (F-46). */
export async function seedEvent(
  s: pg.Client,
  tenantId: string,
  robotId: string,
  siteId: string,
  time: Date,
  type: string,
  seq: number,
): Promise<void> {
  await s.query(
    `INSERT INTO app.robot_events (tenant_id, robot_id, site_id, time, received_at, received_seq,
       from_previous_boot, event_id, type, node_id, node_name, gap_before)
     VALUES ($1, $2, $3, $4, $4, $5, false, gen_random_uuid()::text, $6, 4, 'node 4', false)`,
    [tenantId, robotId, siteId, time, seq, type],
  );
}

/** An answered operator command queued at `createdAt`. */
export async function seedCommand(
  s: pg.Client,
  tenantId: string,
  robotId: string,
  personId: string,
  createdAt: Date,
  verb = "pause",
): Promise<void> {
  await s.query(
    `INSERT INTO app.commands (tenant_id, id, robot_id, verb, payload, issued_at, ttl_ms, expires_at,
       requested_seq, request_hash, issued_by, correlation_id, state, created_at, answered_at)
     VALUES ($1, gen_random_uuid(), $2, $3, '\\x0a00'::bytea, $5, 10000, $5::timestamptz + interval '10 seconds',
       1, ${RANDOM_32}, $4, 'synthetic', 'completed', $5, $5::timestamptz + interval '1 second')`,
    [tenantId, robotId, verb, personId, createdAt],
  );
}
