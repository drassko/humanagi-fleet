/**
 * Routes, their drafts and versions, and validity (F-17a TP §2–§6; plan item 8),
 * under humanagi_tenant_rw inside a tenant transaction. Validity is computed the
 * first time it is asked for and stored once per (route version, map version,
 * engine version) through `app.route_validity_put`; new answers are inserted at
 * the end of a request, in a fixed order, so concurrent reads cannot deadlock on
 * the tenant's audit head (TP §3). Publish recomputes every leg on the site's
 * current version and stores the server's legs (F17-D10).
 */
import { randomUUID } from "node:crypto";
import type { Grant } from "@humanagi/shared/access";
import {
  draftFields,
  emptyRouteDraft,
  ENGINE_VERSION,
  hasIntentLocks,
  intentFromVersion,
  intentOf,
  validateRouteDraft,
  viaProblemMessage,
  viaProblems,
  type RouteDraftDocument,
  type RouteFinding,
  type RouteValidity,
  type SpeedChangedNote,
  type StoredLeg,
  type ValidityReason,
} from "@humanagi/shared/routes";
import { ProblemError, type ProblemReason } from "../plugins/problem.js";
import { pgCode } from "../robots/store.js";
import type { Query } from "./audited-tx.js";
import * as lease from "./draft-lease.js";
import { legVia, robotModelExists, versionTables, type TablesCache } from "./route-tables.js";
import { checkDrivability, isDock, type VersionFacts } from "./route-validity.js";

/** A GET that may store a derived validity answer (TP §3), as F-16's table enqueue. */
export const VALIDITY_EXEMPT = {
  auditExempt: "a derived route validity answer (F-17a TP §3)",
} as const;
/** A transaction that writes only a route draft's working copy or lease (TP §4). */
export const DRAFT_EXEMPT = { auditExempt: "a route draft's working copy (F-17a TP §4)" } as const;
/** A publish that answers pending writes only the tables enqueue; a published one is audited. */
export const PUBLISH_EXEMPT = {
  auditExempt: "a tables enqueue while a route publish waits (F-17a TP §5)",
} as const;

// ─── Reads ──────────────────────────────────────────────────────────────────

interface RouteRow {
  id: string;
  site_id: string;
  name: string;
  latest_version: number | null;
  created_at: Date;
}

/** A version's stop, with its lock and via-points (F-17b TP §2). */
type VersionStop = { poiId: string; nodeId: number; locked?: boolean; via?: number[] };

interface VersionRow {
  id: string;
  route_id: string;
  number: number;
  map_version_id: string;
  map_id: string;
  map_number: number;
  engine_version: number;
  robot_model: string;
  start_node: number;
  end_node: number;
  stops: VersionStop[];
  end_locked: boolean;
  end_via: number[];
  legs: StoredLeg[];
  length_m: number;
  time_s: number;
  plan_id: string | null;
  note: string | null;
  published_by: string;
  published_by_name: string | null;
  published_at: Date;
}

const VERSION_SELECT = `
  SELECT rv.id, rv.route_id, rv.number, rv.map_version_id, mv.map_id, mv.number AS map_number,
         rv.engine_version, rv.robot_model, rv.start_node, rv.end_node, rv.stops, rv.end_locked,
         rv.end_via, rv.legs,
         rv.length_m, rv.time_s, rv.plan_id, rv.note, rv.published_by,
         p.out_name AS published_by_name, rv.published_at
  FROM app.route_versions rv
  JOIN app.map_versions mv ON mv.id = rv.map_version_id
  LEFT JOIN app.tenant_people() p ON p.out_person_id = rv.published_by`;

export interface VersionView {
  id: string;
  routeId: string;
  number: number;
  mapVersion: number;
  engineVersion: number;
  robotModel: string;
  startNode: number;
  endNode: number;
  stops: VersionStop[];
  endLocked: boolean;
  endVia: number[];
  /** The Map of the version's map version (F-17b TP §2). */
  mapId: string;
  legs: StoredLeg[];
  lengthM: number;
  timeS: number;
  planId: string | null;
  note: string | null;
  publishedBy: { personId: string; name: string | null };
  publishedAt: string;
  validity?: RouteValidity;
}

function versionView(r: VersionRow): VersionView {
  return {
    id: r.id,
    routeId: r.route_id,
    number: r.number,
    mapVersion: r.map_number,
    engineVersion: r.engine_version,
    robotModel: r.robot_model,
    startNode: r.start_node,
    endNode: r.end_node,
    stops: r.stops,
    endLocked: r.end_locked,
    endVia: r.end_via,
    mapId: r.map_id,
    legs: r.legs,
    lengthM: r.length_m,
    timeS: r.time_s,
    planId: r.plan_id,
    note: r.note,
    publishedBy: { personId: r.published_by, name: r.published_by_name },
    publishedAt: r.published_at.toISOString(),
  };
}

async function routeRow(
  q: Query,
  siteId: string,
  routeId: string,
  lock = false,
): Promise<RouteRow> {
  const rows = await q.query<RouteRow>(
    `SELECT id, site_id, name, latest_version, created_at FROM app.routes
     WHERE id = $1 AND site_id = $2${lock ? " FOR UPDATE" : ""}`,
    [routeId, siteId],
  );
  const row = rows[0];
  if (row === undefined) throw new ProblemError("not-found", "No such route.");
  return row;
}

async function versionRow(q: Query, routeId: string, number: number): Promise<VersionRow> {
  const rows = await q.query<VersionRow>(
    `${VERSION_SELECT} WHERE rv.route_id = $1 AND rv.number = $2`,
    [routeId, number],
  );
  const row = rows[0];
  if (row === undefined) throw new ProblemError("not-found", "No such route version.");
  return row;
}

/** The site's current Map and version, or null when it has none. */
async function currentVersion(
  q: Query,
  siteId: string,
): Promise<{ mapId: string; versionId: string; number: number } | null> {
  const rows = await q.query<{ map_id: string; version_id: string; number: number }>(
    `SELECT m.id AS map_id, v.id AS version_id, v.number
     FROM app.site_maps s JOIN app.maps m ON m.id = s.current_map_id
     JOIN app.map_versions v ON v.id = m.current_version_id
     WHERE s.site_id = $1`,
    [siteId],
  );
  const row = rows[0];
  return row === undefined
    ? null
    : { mapId: row.map_id, versionId: row.version_id, number: row.number };
}

async function versionFacts(q: Query, versionId: string): Promise<VersionFacts> {
  const nodes = await q.query<{ node_id: number; dock: boolean }>(
    "SELECT node_id, dock FROM app.route_nodes WHERE version_id = $1",
    [versionId],
  );
  const pois = await q.query<{ poi_id: string; node_id: number }>(
    "SELECT poi_id, node_id FROM app.map_pois WHERE version_id = $1",
    [versionId],
  );
  return {
    nodes: new Map(nodes.map((n) => [n.node_id, { dock: n.dock }])),
    pois: new Map(pois.map((p) => [p.poi_id, p.node_id])),
  };
}

// ─── Validity (TP §3) ───────────────────────────────────────────────────────

const derived = (
  state: RouteValidity["state"],
  mapVersion: number | null,
  detail?: string,
): RouteValidity => ({
  state,
  mapVersion,
  engineVersion: ENGINE_VERSION,
  reasons: [],
  notes: [],
  timeS: null,
  checkedAt: null,
  ...(detail === undefined ? {} : { detail }),
});

interface PendingInsert {
  routeVersionId: string;
  mapVersionId: string;
  state: "valid" | "needs_replan";
  reasons: ValidityReason[];
  notes: SpeedChangedNote[];
  timeS: number;
  durationMs: number;
}

/**
 * Answers for many (route version, map version) pairs; a map version of null
 * means the site has no map. New answers are inserted together at the end, in
 * the order (route version, map version).
 */
export async function routeValidities(
  q: Query,
  cache: TablesCache,
  tenantId: string,
  pairs: { routeVersionId: string; mapVersionId: string | null }[],
  log?: (fields: Record<string, unknown>) => void,
): Promise<Map<string, RouteValidity>> {
  const out = new Map<string, RouteValidity>();
  const inserts: PendingInsert[] = [];
  const key = (rv: string, mv: string | null) => `${rv}:${mv ?? ""}`;
  for (const { routeVersionId, mapVersionId } of pairs) {
    if (out.has(key(routeVersionId, mapVersionId))) continue;
    const started = Date.now();
    if (mapVersionId === null) {
      out.set(key(routeVersionId, mapVersionId), derived("no_map", null, "The site has no map."));
      continue;
    }
    const facts = await q.query<{
      rv_map_id: string;
      mv_map_id: string;
      mv_site_id: string;
      mv_number: number;
    }>(
      `SELECT rmv.map_id AS rv_map_id, mv.map_id AS mv_map_id, mv.site_id AS mv_site_id,
              mv.number AS mv_number
       FROM app.route_versions rv
       JOIN app.map_versions rmv ON rmv.id = rv.map_version_id
       JOIN app.map_versions mv ON mv.id = $2
       WHERE rv.id = $1`,
      [routeVersionId, mapVersionId],
    );
    const f = facts[0];
    if (f === undefined) throw new ProblemError("not-found");
    if (f.rv_map_id !== f.mv_map_id) {
      out.set(
        key(routeVersionId, mapVersionId),
        derived("map_replaced", f.mv_number, "The map was replaced. Re-plan this route."),
      );
      continue;
    }
    const stored = await q.query<{
      state: "valid" | "needs_replan";
      reasons: ValidityReason[];
      notes: SpeedChangedNote[];
      time_s: number;
      checked_at: Date;
    }>(
      `SELECT state, reasons, notes, time_s, checked_at FROM app.route_validity
       WHERE route_version_id = $1 AND map_version_id = $2 AND engine_version = $3`,
      [routeVersionId, mapVersionId, ENGINE_VERSION],
    );
    const s = stored[0];
    if (s !== undefined) {
      out.set(key(routeVersionId, mapVersionId), {
        state: s.state,
        mapVersion: f.mv_number,
        engineVersion: ENGINE_VERSION,
        reasons: s.reasons,
        notes: s.notes,
        timeS: s.time_s,
        checkedAt: s.checked_at.toISOString(),
      });
      continue;
    }
    const tables = await versionTables(q, cache, tenantId, f.mv_site_id, f.mv_number);
    if (tables.kind === "pending") {
      out.set(key(routeVersionId, mapVersionId), derived("evaluating", f.mv_number));
      continue;
    }
    if (tables.kind !== "ready") {
      out.set(
        key(routeVersionId, mapVersionId),
        derived(
          "tables_unavailable",
          f.mv_number,
          tables.kind === "too_large"
            ? "This map has more than 1,000 nodes; routes cannot be checked."
            : `Travel tables failed for version ${f.mv_number}.`,
        ),
      );
      continue;
    }
    const route = (
      await q.query<{
        start_node: number;
        end_node: number;
        stops: { poiId: string; nodeId: number }[];
        legs: StoredLeg[];
        time_s: number;
      }>("SELECT start_node, end_node, stops, legs, time_s FROM app.route_versions WHERE id = $1", [
        routeVersionId,
      ])
    )[0];
    if (route === undefined) throw new ProblemError("not-found");
    const answer = checkDrivability(
      {
        startNode: route.start_node,
        endNode: route.end_node,
        stops: route.stops,
        legs: route.legs,
        timeS: route.time_s,
      },
      await versionFacts(q, mapVersionId),
      tables.tables,
    );
    inserts.push({ routeVersionId, mapVersionId, ...answer, durationMs: Date.now() - started });
    out.set(key(routeVersionId, mapVersionId), {
      ...answer,
      mapVersion: f.mv_number,
      engineVersion: ENGINE_VERSION,
      checkedAt: new Date().toISOString(),
    });
  }
  inserts.sort((a, b) =>
    a.routeVersionId === b.routeVersionId
      ? a.mapVersionId.localeCompare(b.mapVersionId)
      : a.routeVersionId.localeCompare(b.routeVersionId),
  );
  for (const i of inserts) {
    const put = await q.query<{ inserted: boolean }>(
      "SELECT app.route_validity_put($1, $2, $3, $4, $5, $6, $7) AS inserted",
      [
        i.routeVersionId,
        i.mapVersionId,
        ENGINE_VERSION,
        i.state,
        JSON.stringify(i.reasons),
        JSON.stringify(i.notes),
        i.timeS,
      ],
    );
    // TP §9: `inserted` is false when a racing reader stored the same answer first.
    log?.({
      event: "route_validity_computed",
      route_version_id: i.routeVersionId,
      map_version_id: i.mapVersionId,
      engine_version: ENGINE_VERSION,
      state: i.state,
      reason_codes: [...new Set(i.reasons.map((r) => r.code))],
      inserted: put[0]?.inserted ?? false,
      duration_ms: i.durationMs,
    });
  }
  return out;
}

/** One answer (TP §3); F-18 will call this for the robot's handover version. */
export async function routeValidity(
  q: Query,
  cache: TablesCache,
  tenantId: string,
  routeVersionId: string,
  mapVersionId: string | null,
  log?: (fields: Record<string, unknown>) => void,
): Promise<RouteValidity> {
  const answers = await routeValidities(
    q,
    cache,
    tenantId,
    [{ routeVersionId, mapVersionId }],
    log,
  );
  return answers.values().next().value as RouteValidity;
}

export interface RouteListItem {
  id: string;
  name: string;
  latestVersion: VersionView | null;
  validity: RouteValidity | null;
  holder: { personId: string; name: string | null } | null;
  createdAt: string;
}

export async function listRoutes(
  q: Query,
  cache: TablesCache,
  tenantId: string,
  siteId: string,
  log?: (fields: Record<string, unknown>) => void,
): Promise<RouteListItem[]> {
  const routes = await q.query<
    RouteRow & { holder_id: string | null; holder_name: string | null; lease_live: boolean | null }
  >(
    `SELECT r.id, r.site_id, r.name, r.latest_version, r.created_at, d.holder_id,
            p.out_name AS holder_name,
            (d.lease_expires_at IS NOT NULL AND d.lease_expires_at > now()) AS lease_live
     FROM app.routes r
     LEFT JOIN app.route_drafts d ON d.route_id = r.id AND d.state = 'editing'
     LEFT JOIN app.tenant_people() p ON p.out_person_id = d.holder_id
     WHERE r.site_id = $1 ORDER BY lower(r.name)`,
    [siteId],
  );
  const versions = await q.query<VersionRow>(
    `${VERSION_SELECT} JOIN app.routes r ON r.id = rv.route_id AND r.latest_version = rv.number
     WHERE r.site_id = $1`,
    [siteId],
  );
  const byRoute = new Map(versions.map((v) => [v.route_id, v]));
  const current = await currentVersion(q, siteId);
  const answers = await routeValidities(
    q,
    cache,
    tenantId,
    versions.map((v) => ({ routeVersionId: v.id, mapVersionId: current?.versionId ?? null })),
    log,
  );
  return routes.map((r) => {
    const v = byRoute.get(r.id);
    return {
      id: r.id,
      name: r.name,
      latestVersion: v === undefined ? null : versionView(v),
      validity:
        v === undefined ? null : (answers.get(`${v.id}:${current?.versionId ?? ""}`) ?? null),
      holder:
        r.holder_id !== null && r.lease_live === true
          ? { personId: r.holder_id, name: r.holder_name }
          : null,
      createdAt: r.created_at.toISOString(),
    };
  });
}

export interface RouteView {
  id: string;
  siteId: string;
  name: string;
  latestVersion: number | null;
  versions: Omit<VersionView, "legs" | "stops">[];
}

export async function getRoute(q: Query, siteId: string, routeId: string): Promise<RouteView> {
  const r = await routeRow(q, siteId, routeId);
  const versions = await q.query<VersionRow>(
    `${VERSION_SELECT} WHERE rv.route_id = $1 ORDER BY rv.number DESC`,
    [routeId],
  );
  return {
    id: r.id,
    siteId: r.site_id,
    name: r.name,
    latestVersion: r.latest_version,
    versions: versions.map((v) => {
      const summary: Partial<VersionView> = versionView(v);
      delete summary.legs;
      delete summary.stops;
      return summary as Omit<VersionView, "legs" | "stops">;
    }),
  };
}

/** A version and its validity on a map version (the current one when not given). */
export async function getVersion(
  q: Query,
  cache: TablesCache,
  tenantId: string,
  siteId: string,
  routeId: string,
  number: number,
  mapVersion: number | null,
  log?: (fields: Record<string, unknown>) => void,
): Promise<VersionView> {
  await routeRow(q, siteId, routeId);
  const v = await versionRow(q, routeId, number);
  let mapVersionId: string | null;
  if (mapVersion === null) {
    mapVersionId = (await currentVersion(q, siteId))?.versionId ?? null;
  } else {
    const rows = await q.query<{ id: string }>(
      "SELECT id FROM app.map_versions WHERE site_id = $1 AND number = $2",
      [siteId, mapVersion],
    );
    const row = rows[0];
    if (row === undefined) throw new ProblemError("not-found", "No such map version.");
    mapVersionId = row.id;
  }
  const validity = await routeValidity(q, cache, tenantId, v.id, mapVersionId, log);
  return { ...versionView(v), validity };
}

// ─── Routes (TP §6) ─────────────────────────────────────────────────────────

const takenName = (): ProblemError =>
  new ProblemError("route-name-taken", "Another route at this site has that name.");

export async function createRoute(
  q: Query,
  siteId: string,
  personId: string,
  name: string,
): Promise<{ id: string; name: string }> {
  const clean = name.trim();
  const id = randomUUID();
  const clash = await q.query(
    "SELECT 1 FROM app.routes WHERE site_id = $1 AND lower(name) = lower($2)",
    [siteId, clean],
  );
  if (clash.length > 0) throw takenName();
  try {
    await q.query(
      `INSERT INTO app.routes (id, tenant_id, site_id, name, created_by)
       VALUES ($1, app.current_tenant(), $2, $3, $4)`,
      [id, siteId, clean, personId],
    );
  } catch (err) {
    if (pgCode(err) === "23505") throw takenName();
    throw err;
  }
  q.audit({
    action: "routes.route.created",
    target: { kind: "route", id },
    details: { site_id: siteId, name: clean },
  });
  return { id, name: clean };
}

export async function renameRoute(
  q: Query,
  siteId: string,
  routeId: string,
  name: string,
): Promise<{ id: string; name: string }> {
  await routeRow(q, siteId, routeId, true);
  const clean = name.trim();
  const clash = await q.query(
    "SELECT 1 FROM app.routes WHERE site_id = $1 AND lower(name) = lower($2) AND id <> $3",
    [siteId, clean, routeId],
  );
  if (clash.length > 0) throw takenName();
  await q.query("UPDATE app.routes SET name = $2 WHERE id = $1", [routeId, clean]);
  q.audit({
    action: "routes.route.renamed",
    target: { kind: "route", id: routeId },
    details: { site_id: siteId, name: clean },
  });
  return { id: routeId, name: clean };
}

async function removeRoute(q: Query, siteId: string, route: RouteRow): Promise<void> {
  if (route.latest_version !== null) {
    throw new ProblemError(
      "route-has-versions",
      "This route has published versions and can't be deleted.",
    );
  }
  await q.query("DELETE FROM app.route_drafts WHERE route_id = $1", [route.id]);
  await q.query("DELETE FROM app.routes WHERE id = $1", [route.id]);
  q.audit({
    action: "routes.route.deleted",
    target: { kind: "route", id: route.id },
    details: { site_id: siteId, name: route.name },
  });
}

export async function deleteRoute(q: Query, siteId: string, routeId: string): Promise<void> {
  await removeRoute(q, siteId, await routeRow(q, siteId, routeId, true));
}

// ─── Drafts (TP §4) ─────────────────────────────────────────────────────────

export interface RouteDraftRow extends lease.LeaseRow {
  route_id: string;
  site_id: string;
  document: RouteDraftDocument;
  revision: number;
  state: "editing" | "closed";
}

export interface RouteDraftView {
  routeId: string;
  revision: number;
  state: "editing" | "closed";
  holder: { personId: string; name: string | null } | null;
  leaseExpiresAt: string | null;
  fencing: number;
  document: RouteDraftDocument;
}

async function draftRow(q: Query, routeId: string, lock: boolean): Promise<RouteDraftRow | null> {
  const rows = await q.query<RouteDraftRow>(
    `SELECT d.route_id, d.site_id, d.document, d.revision, d.holder_id, p.out_name AS holder_name,
            d.fencing, d.lease_expires_at,
            (d.lease_expires_at IS NOT NULL AND d.lease_expires_at > now()) AS lease_live, d.state
     FROM app.route_drafts d
     LEFT JOIN app.tenant_people() p ON p.out_person_id = d.holder_id
     WHERE d.route_id = $1${lock ? " FOR UPDATE OF d" : ""}`,
    [routeId],
  );
  return rows[0] ?? null;
}

function draftView(r: RouteDraftRow): RouteDraftView {
  return {
    routeId: r.route_id,
    revision: r.revision,
    state: r.state,
    holder:
      r.holder_id === null || !r.lease_live ? null : { personId: r.holder_id, name: r.holder_name },
    leaseExpiresAt: r.lease_live && r.lease_expires_at ? r.lease_expires_at.toISOString() : null,
    fencing: r.fencing,
    document: r.document,
  };
}

/** The route draft's lease (TP §4), shared with map drafts through `draft-lease.ts`. */
const ROUTE_LEASE: lease.LeaseSpec<RouteDraftRow> = {
  table: "app.route_drafts",
  keyColumn: "route_id",
  takeFunction: "app.route_draft_take",
  takenOverAction: "routes.draft.taken_over",
  targetKind: "route",
  readRow: (q, routeId, lock) => draftRow(q, routeId, lock),
  closedProblem: {
    slug: "route-published",
    detail: "This draft was published. Open the route again to edit it.",
  },
  blockedStates: [],
  notFoundDetail: "The route has no draft.",
  auditDetails: (row, { siteId, fencing }) => ({
    site_id: siteId,
    previous_holder_id: row.holder_id,
    fencing,
  }),
};

/**
 * The latest version's stops, robot model and docks, with no plan and no legs
 * (F-17a TP §4). F-17b TP §2: with its locks and via-points only when the
 * version's Map is the site's current Map.
 */
async function documentFromLatest(q: Query, route: RouteRow): Promise<RouteDraftDocument> {
  if (route.latest_version === null) return emptyRouteDraft();
  const v = await versionRow(q, route.id, route.latest_version);
  const current = await currentVersion(q, route.site_id);
  const intent = intentFromVersion(
    {
      robotModel: v.robot_model,
      startNode: v.start_node,
      endNode: v.end_node,
      stops: v.stops,
      endLocked: v.end_locked,
      endVia: v.end_via,
      mapId: v.map_id,
    },
    current?.mapId ?? null,
  );
  return { ...draftFields(intent), plan: null, legs: { versionNumber: null, items: [] } };
}

export async function getDraft(q: Query, siteId: string, routeId: string): Promise<RouteDraftView> {
  await routeRow(q, siteId, routeId);
  const row = await draftRow(q, routeId, false);
  if (row === null) throw new ProblemError("not-found", "The route has no draft.");
  return draftView(row);
}

/**
 * Creates or reopens the draft and takes a free lease (TP §4). Audited only when
 * it created or reopened the draft; the caller runs it with DRAFT_EXEMPT.
 */
export async function openDraft(
  q: Query,
  siteId: string,
  routeId: string,
  personId: string,
): Promise<{ draft: RouteDraftView; created: boolean }> {
  const route = await routeRow(q, siteId, routeId, true);
  let row = await draftRow(q, routeId, true);
  let created = false;
  if (row === null) {
    await q.query(
      `INSERT INTO app.route_drafts (route_id, tenant_id, site_id, document, created_by)
       VALUES ($1, app.current_tenant(), $2, $3, $4)`,
      [routeId, siteId, JSON.stringify(await documentFromLatest(q, route)), personId],
    );
    created = true;
  } else if (row.state === "closed") {
    await q.query(
      `UPDATE app.route_drafts SET state = 'editing', document = $2, revision = revision + 1,
         updated_at = now() WHERE route_id = $1`,
      [routeId, JSON.stringify(await documentFromLatest(q, route))],
    );
    created = true;
  }
  if (created) {
    q.audit({
      action: "routes.draft.opened",
      target: { kind: "route", id: routeId },
      details: { site_id: siteId, reopened: row !== null },
    });
    row = await draftRow(q, routeId, true);
  }
  if (row === null) throw new Error("the route draft vanished");
  if (!row.lease_live) {
    await lease.take(ROUTE_LEASE, q, routeId, personId);
    row = await draftRow(q, routeId, false);
  }
  return { draft: draftView(row as RouteDraftRow), created };
}

export async function saveDraft(
  q: Query,
  siteId: string,
  routeId: string,
  personId: string,
  input: { revision: number; fencing: number; document: unknown },
): Promise<{ revision: number }> {
  await routeRow(q, siteId, routeId);
  if (!validateRouteDraft(input.document)) {
    throw new ProblemError("validation", "The route draft does not match its schema.");
  }
  const row = lease.requireHolder(
    ROUTE_LEASE,
    await draftRow(q, routeId, true),
    personId,
    input.fencing,
  );
  if (row.revision !== input.revision) {
    throw new ProblemError("draft-revision-stale", "The draft changed since you loaded it.");
  }
  const rows = await q.query<{ revision: number }>(
    `UPDATE app.route_drafts SET document = $2, revision = revision + 1, updated_at = now()
     WHERE route_id = $1 RETURNING revision`,
    [routeId, JSON.stringify(input.document)],
  );
  return { revision: rows[0]?.revision ?? row.revision + 1 };
}

export async function renewLease(
  q: Query,
  routeId: string,
  personId: string,
  fencing: number,
): Promise<{ leaseExpiresAt: string }> {
  return lease.renewLease(ROUTE_LEASE, q, routeId, personId, fencing);
}

export async function takeOver(
  q: Query,
  siteId: string,
  routeId: string,
  personId: string,
  grants: readonly Grant[],
): Promise<{ fencing: number; leaseExpiresAt: string }> {
  await routeRow(q, siteId, routeId);
  return lease.takeOver(ROUTE_LEASE, q, siteId, routeId, personId, grants);
}

/** Resets the draft to the latest version, or deletes a route that has none (TP §4). */
export async function discardDraft(
  q: Query,
  siteId: string,
  routeId: string,
  personId: string,
  fencing: number,
): Promise<{ deleted: true } | { deleted: false; draft: RouteDraftView }> {
  const route = await routeRow(q, siteId, routeId, true);
  lease.requireHolder(ROUTE_LEASE, await draftRow(q, routeId, true), personId, fencing);
  if (route.latest_version === null) {
    await removeRoute(q, siteId, route);
    return { deleted: true };
  }
  await q.query(
    `UPDATE app.route_drafts SET document = $2, revision = revision + 1, updated_at = now()
     WHERE route_id = $1`,
    [routeId, JSON.stringify(await documentFromLatest(q, route))],
  );
  q.audit({
    action: "routes.draft.discarded",
    target: { kind: "route", id: routeId },
    details: { site_id: siteId },
  });
  return { deleted: false, draft: draftView((await draftRow(q, routeId, false)) as RouteDraftRow) };
}

// ─── Findings and publish (TP §5) ───────────────────────────────────────────

const NOTES: RouteFinding[] = [
  {
    rule: "route_closures_not_checked",
    severity: "warning",
    message: "Closures are not checked (F-15c).",
  },
  {
    rule: "route_battery_not_checked",
    severity: "warning",
    message: "Battery reserve not checked.",
  },
  {
    rule: "route_capture_time_unknown",
    severity: "warning",
    message: "Capture time not estimated.",
  },
];

export type Evaluation =
  | { kind: "pending" }
  | {
      kind: "done";
      versionId: string;
      versionNumber: number;
      findings: RouteFinding[];
      legs: StoredLeg[] | null;
      stops: VersionStop[];
      mismatch: boolean;
    };

const blocks = (
  rule: RouteFinding["rule"],
  message: string,
  extra: Partial<RouteFinding> = {},
): RouteFinding => ({ rule, severity: "blocks", message, ...extra });

/**
 * F-17b TP §7: each leg's via-points (viaProblems), via-points only on locked
 * legs, and locks chosen on the site's current Map.
 */
function viaFindings(
  intent: ReturnType<typeof intentOf>,
  facts: VersionFacts,
  currentMapId: string,
  versionNumber: number,
): RouteFinding[] {
  const out: RouteFinding[] = [];
  // Locks and via-points chosen on another Map. A draft from before F-17b, or a lock-only draft
  // saved before its first via-point, has no via map: only its via-points need one.
  const hasVia = intent.endVia.length > 0 || intent.stops.some((st) => st.via.length > 0);
  const otherMap =
    intent.viaMapId === null ? hasVia : hasIntentLocks(intent) && intent.viaMapId !== currentMapId;
  if (otherMap) {
    out.push(
      blocks(
        "route_via_other_map",
        "The map was replaced: remove the locks and via-points chosen on the old map.",
      ),
    );
    return out;
  }
  const has = (id: number): boolean => facts.nodes.has(id);
  const legs = [
    ...intent.stops.map((s, i) => ({
      locked: s.locked,
      via: s.via,
      from: i === 0 ? intent.startNode : (facts.pois.get(intent.stops[i - 1]?.poiId ?? "") ?? null),
      to: facts.pois.get(s.poiId) ?? null,
      poiId: s.poiId,
    })),
    {
      locked: intent.endLocked,
      via: intent.endVia,
      from:
        intent.stops.length === 0
          ? intent.startNode
          : (facts.pois.get(intent.stops[intent.stops.length - 1]?.poiId ?? "") ?? null),
      to: intent.endNode,
      poiId: undefined,
    },
  ];
  for (const leg of legs) {
    if (leg.via.length === 0) continue;
    const where = leg.poiId === undefined ? {} : { poiId: leg.poiId };
    if (!leg.locked) {
      out.push(blocks("route_via_invalid", "Via-points need a locked leg.", where));
      continue;
    }
    const bad = viaProblems(has, leg.from, leg.via, leg.to);
    if (bad === null) continue;
    const node = leg.via[bad.index] as number;
    out.push(
      bad.rule === "not_in_version"
        ? blocks(
            "route_via_missing",
            `Via-point node ${node} is not in map version ${versionNumber}.`,
            { ...where, node },
          )
        : blocks("route_via_invalid", viaProblemMessage(bad, leg.via), { ...where, node }),
    );
  }
  return out;
}

/** TP §5 steps 2–5 on the site's current version, for findings and for publish. */
export async function evaluateDraft(
  q: Query,
  cache: TablesCache,
  tenantId: string,
  siteId: string,
  doc: RouteDraftDocument,
): Promise<Evaluation> {
  const current = await currentVersion(q, siteId);
  if (current === null) throw new ProblemError("not-found", "The site has no map yet.");
  const tables = await versionTables(q, cache, tenantId, siteId, current.number);
  if (tables.kind === "pending") return { kind: "pending" };
  if (tables.kind === "too_large") throw new ProblemError("graph-too-large");
  if (tables.kind === "failed") throw new ProblemError("route-tables-failed");
  const facts = await versionFacts(q, current.versionId);
  const intent = intentOf(doc);

  const findings: RouteFinding[] = [];
  if (doc.stops.length === 0) findings.push(blocks("route_no_stops", "Add at least one POI."));
  const seen = new Set<string>();
  const stops: VersionStop[] = [];
  for (const s of intent.stops) {
    if (seen.has(s.poiId)) {
      findings.push(blocks("route_poi_repeated", "A POI is listed twice.", { poiId: s.poiId }));
      continue;
    }
    seen.add(s.poiId);
    const node = facts.pois.get(s.poiId);
    if (node === undefined) {
      findings.push(
        blocks("route_poi_missing", `A POI is not in map version ${current.number}.`, {
          poiId: s.poiId,
        }),
      );
    } else {
      stops.push({ poiId: s.poiId, nodeId: node, locked: s.locked, via: s.via });
    }
  }
  for (const [label, node] of [
    ["start", doc.startNode],
    ["end", doc.endNode],
  ] as const) {
    if (node === null || !facts.nodes.has(node)) {
      findings.push(
        blocks("route_dock_missing", `Choose a ${label} dock in map version ${current.number}.`, {
          ...(node === null ? {} : { node }),
        }),
      );
    } else if (!isDock(node, facts)) {
      findings.push(blocks("route_dock_not_dock", `Node ${node} is not a dock.`, { node }));
    }
  }
  if (doc.robotModel === null || !(await robotModelExists(q, doc.robotModel))) {
    findings.push(blocks("route_robot_model_unknown", "Choose a known robot model."));
  }
  findings.push(...viaFindings(intent, facts, current.mapId, current.number));
  if (findings.length > 0) {
    return {
      kind: "done",
      versionId: current.versionId,
      versionNumber: current.number,
      findings: [...findings, ...NOTES],
      legs: null,
      stops,
      mismatch: false,
    };
  }

  const ends = [doc.startNode as number, ...stops.map((s) => s.nodeId), doc.endNode as number];
  const legs: StoredLeg[] = [];
  let blind = false;
  let oneWay = false;
  for (let k = 0; k + 1 < ends.length; k += 1) {
    const from = ends[k] as number;
    const to = ends[k + 1] as number;
    const via = k < intent.stops.length ? (intent.stops[k]?.via ?? []) : intent.endVia;
    const leg = legVia(tables.tables, from, via, to);
    if (leg.nodes.length === 0) {
      const through =
        via.length > 0 ? ` through via-point${via.length > 1 ? "s" : ""} ${via.join(", ")}` : "";
      findings.push(
        blocks(
          "route_leg_unreachable",
          `There is no path from node ${from} to node ${to}${through}.`,
          { node: to },
        ),
      );
      continue;
    }
    blind ||= leg.hops.some((h) => h.blind);
    oneWay ||= leg.warnings.some((w) => w.code === "one_way_guidance");
    legs.push({
      from,
      to,
      nodes: leg.nodes,
      anchors: leg.anchors,
      hops: leg.hops,
      lengthM: leg.lengthM,
      timeS: leg.timeS,
    });
  }
  const mine = doc.legs.items;
  const mismatch =
    findings.length === 0 &&
    (mine.length !== legs.length ||
      legs.some(
        (l, k) =>
          l.nodes.join(",") !== mine[k]?.nodes.join(",") ||
          l.anchors.join(",") !== mine[k]?.anchors.join(","),
      ));
  if (mismatch) {
    findings.push(
      blocks(
        "route_legs_changed",
        `The legs changed on map version ${current.number}. Refresh and check them.`,
      ),
    );
  }
  if (blind) {
    findings.push({
      rule: "route_blind_hops",
      severity: "warning",
      message: "Some hops are blind: obstacle avoidance off.",
    });
  }
  if (oneWay) {
    findings.push({
      rule: "route_one_way",
      severity: "warning",
      message: "A one-way edge is kept on the planned path.",
    });
  }
  return {
    kind: "done",
    versionId: current.versionId,
    versionNumber: current.number,
    findings: [...findings, ...NOTES],
    legs: findings.some((f) => f.severity === "blocks" && f.rule !== "route_legs_changed")
      ? null
      : legs,
    stops,
    mismatch,
  };
}

export async function draftFindings(
  q: Query,
  cache: TablesCache,
  tenantId: string,
  siteId: string,
  routeId: string,
): Promise<{ kind: "pending" } | { kind: "done"; mapVersion: number; findings: RouteFinding[] }> {
  await routeRow(q, siteId, routeId);
  const row = await draftRow(q, routeId, false);
  if (row === null) throw new ProblemError("not-found", "The route has no draft.");
  const e = await evaluateDraft(q, cache, tenantId, siteId, row.document);
  return e.kind === "pending"
    ? e
    : { kind: "done", mapVersion: e.versionNumber, findings: e.findings };
}

export interface Published {
  routeId: string;
  number: number;
  versionId: string;
  mapVersion: number;
  stopCount: number;
  legCount: number;
}

/** Publishes the draft (TP §5 steps 1–6). A pending answer returns a marker. */
export async function publish(
  q: Query,
  cache: TablesCache,
  tenantId: string,
  siteId: string,
  routeId: string,
  personId: string,
  input: { fencing: number; note: string | null },
): Promise<{ kind: "pending" } | ({ kind: "published" } & Published)> {
  // Step 1: the site's map rows, in the order map publishes and imports update them, then the route.
  const site = await q.query<{ current_map_id: string }>(
    "SELECT current_map_id FROM app.site_maps WHERE site_id = $1 FOR SHARE",
    [siteId],
  );
  const mapId = site[0]?.current_map_id;
  if (mapId === undefined) throw new ProblemError("not-found", "The site has no map yet.");
  await q.query("SELECT 1 FROM app.maps WHERE id = $1 FOR SHARE", [mapId]);
  const route = await routeRow(q, siteId, routeId, true);
  const row = lease.requireHolder(
    ROUTE_LEASE,
    await draftRow(q, routeId, true),
    personId,
    input.fencing,
  );

  const e = await evaluateDraft(q, cache, tenantId, siteId, row.document);
  if (e.kind === "pending") return e;
  const blocking = e.findings.filter(
    (f) => f.severity === "blocks" && f.rule !== "route_legs_changed",
  );
  if (blocking.length > 0) {
    const reasons: ProblemReason[] = blocking.map((f) => ({
      code: f.rule,
      detail: f.message,
      ...(f.node === undefined ? {} : { nodes: [f.node] }),
    }));
    throw new ProblemError(
      "findings-block",
      "Fix the blocking findings before publishing.",
      reasons,
    );
  }
  if (e.mismatch || e.legs === null) {
    throw new ProblemError(
      "legs-mismatch",
      "The map changed since these legs were computed. Refresh and check them.",
    );
  }

  const doc = row.document;
  const number = (route.latest_version ?? 0) + 1;
  const versionId = randomUUID();
  const lengthM = Math.round(e.legs.reduce((s, l) => s + l.lengthM, 0) * 1000) / 1000;
  const timeS = Math.round(e.legs.reduce((s, l) => s + l.timeS, 0) * 1000) / 1000;
  await q.query(
    `INSERT INTO app.route_versions (id, tenant_id, route_id, number, map_version_id, engine_version,
       robot_model, start_node, end_node, stops, legs, length_m, time_s, plan_id, plan_result, note,
       published_by, end_locked, end_via)
     VALUES ($1, app.current_tenant(), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
       $16, $17, $18)`,
    [
      versionId,
      routeId,
      number,
      e.versionId,
      ENGINE_VERSION,
      doc.robotModel,
      doc.startNode,
      doc.endNode,
      JSON.stringify(e.stops),
      JSON.stringify(e.legs),
      lengthM,
      timeS,
      doc.plan?.planId ?? null,
      doc.plan === null ? null : JSON.stringify(doc.plan.result),
      input.note,
      personId,
      doc.endLocked === true,
      JSON.stringify(doc.endVia ?? []),
    ],
  );
  await q.query("UPDATE app.routes SET latest_version = $2 WHERE id = $1", [routeId, number]);
  await q.query("SELECT app.route_validity_put($1, $2, $3, 'valid', '[]', '[]', $4)", [
    versionId,
    e.versionId,
    ENGINE_VERSION,
    timeS,
  ]);
  await q.query(
    `UPDATE app.route_drafts SET state = 'closed', holder_id = NULL, lease_expires_at = NULL,
       revision = revision + 1, updated_at = now() WHERE route_id = $1`,
    [routeId],
  );
  q.audit({
    action: "routes.version.published",
    target: { kind: "route", id: routeId },
    details: {
      site_id: siteId,
      number,
      map_version_id: e.versionId,
      engine_version: ENGINE_VERSION,
      stop_count: e.stops.length,
      locked_legs: e.stops.filter((st) => st.locked === true).length + (doc.endLocked ? 1 : 0),
      via_points:
        e.stops.reduce((n, st) => n + (st.via?.length ?? 0), 0) + (doc.endVia?.length ?? 0),
    },
  });
  return {
    kind: "published",
    routeId,
    number,
    versionId,
    mapVersion: e.versionNumber,
    stopCount: e.stops.length,
    legCount: e.legs.length,
  };
}
