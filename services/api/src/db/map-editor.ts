/**
 * The map editor's data access (F-15a design §3, §8, §9; plan item 21), under
 * humanagi_tenant_rw inside a tenant transaction, as `db/maps.ts` is. The
 * draft is one jsonb document saved whole with revision and fencing checks
 * (F15a-D24); a publish parks the generated file for the worker's
 * `map.publish` job (F15a-D8); a handover regenerates the published file with
 * the robot's own id window (F15a-D6, D7).
 */
import { createHash, randomUUID } from "node:crypto";
import { enqueue } from "@humanagi/db";
import type { Grant } from "@humanagi/shared/access";
import { checkPoseGraph } from "@humanagi/shared/maps";
import { canonicalJson } from "@humanagi/shared/canonical-json";
import {
  canonicalHash,
  capturingSlots,
  compare,
  compileEdgeSettings,
  fromVersion,
  generateGraphFile,
  identityOf,
  poiRowTasks,
  ratchet,
  toRows,
  upgradeDocument,
  validate,
  validateDocument,
  type Change,
  type DocNote,
  type DocZone,
  type VersionPoi,
  type EdgeSettingsEntry,
  type Finding,
  type MapDocument,
  type SensorPlatformTypeView,
} from "@humanagi/shared/maps/editor";
import { ProblemError, type ProblemReason } from "../plugins/problem.js";
import type { Query } from "./audited-tx.js";
import * as lease from "./draft-lease.js";
import { versionGraph } from "./maps.js";
import { sensorPlatformTypes } from "./sensor-catalogue.js";

/** The lease (design §3): renewed every 30 s by the editor, lapsing after 2 minutes. */
export const LEASE_S = lease.LEASE_S;
/** A publish job never claimed within 10 minutes expires; the sweep fails it at 15 (design §8). */
export const PUBLISH_JOB_EXPIRE_S = 600;
/** The id window each publish reserves (F15a-D6). */
export const WINDOW = 1000;
/** Ids reserved per call: the editor asks in blocks of 50 (plan item 21). */
export const MAX_RESERVE = 500;

/** Why a transaction that writes only a working copy needs no audit row (NO_AUDIT_ROUTES). */
export const DRAFT_EXEMPT = { auditExempt: "a map draft's working copy (F-15a §14)" } as const;

export interface DraftView {
  mapId: string;
  baseVersion: number;
  isRollback: boolean;
  revision: number;
  state: "editing" | "publishing" | "closed";
  holder: { personId: string; name: string | null } | null;
  leaseExpiresAt: string | null;
  fencing: number;
  document: MapDocument;
}

export interface DraftRow {
  map_id: string;
  site_id: string;
  base_version_id: string;
  base_number: number;
  is_rollback: boolean;
  document: MapDocument;
  revision: number;
  holder_id: string | null;
  holder_name: string | null;
  fencing: number;
  lease_expires_at: Date | null;
  lease_live: boolean;
  state: "editing" | "publishing" | "closed";
}

const DRAFT_SELECT = `
  SELECT d.map_id, d.site_id, d.base_version_id, v.number AS base_number, d.is_rollback, d.document,
         d.revision, d.holder_id, p.out_name AS holder_name, d.fencing, d.lease_expires_at,
         (d.lease_expires_at IS NOT NULL AND d.lease_expires_at > now()) AS lease_live, d.state
  FROM app.map_drafts d
  JOIN app.map_versions v ON v.id = d.base_version_id
  LEFT JOIN app.tenant_people() p ON p.out_person_id = d.holder_id`;

export function view(r: DraftRow): DraftView {
  return {
    mapId: r.map_id,
    baseVersion: r.base_number,
    isRollback: r.is_rollback,
    revision: r.revision,
    state: r.state,
    holder:
      r.holder_id === null || !r.lease_live ? null : { personId: r.holder_id, name: r.holder_name },
    leaseExpiresAt: r.lease_live && r.lease_expires_at ? r.lease_expires_at.toISOString() : null,
    fencing: r.fencing,
    document: r.document,
  };
}

export async function draftRow(q: Query, mapId: string, lock = false): Promise<DraftRow | null> {
  // Lock the draft row alone: FOR UPDATE OF d (the person function can't be locked).
  const rows = await q.query<DraftRow>(
    `${DRAFT_SELECT} WHERE d.map_id = $1${lock ? " FOR UPDATE OF d" : ""}`,
    [mapId],
  );
  const row = rows[0];
  // F-15b (plan item 9): a draft stored before POIs reads with none.
  return row === undefined ? null : { ...row, document: upgradeDocument(row.document) };
}

export interface CurrentMap {
  mapId: string;
  versionId: string;
  number: number;
  replacesMapId: string | null;
  oldZonesAcknowledged: boolean;
}

/** The site's current Map and version; not-found when the site has none. */
export async function currentMap(q: Query, siteId: string): Promise<CurrentMap> {
  const rows = await q.query<{
    map_id: string;
    version_id: string;
    number: number;
    replaces_map_id: string | null;
    acknowledged: boolean;
  }>(
    `SELECT m.id AS map_id, v.id AS version_id, v.number, m.replaces_map_id,
       m.old_zones_acknowledged_at IS NOT NULL AS acknowledged
     FROM app.site_maps s JOIN app.maps m ON m.id = s.current_map_id
     JOIN app.map_versions v ON v.id = m.current_version_id
     WHERE s.site_id = $1`,
    [siteId],
  );
  const row = rows[0];
  if (row === undefined) throw new ProblemError("not-found", "The site has no map yet.");
  return {
    mapId: row.map_id,
    versionId: row.version_id,
    number: row.number,
    replacesMapId: row.replaces_map_id,
    oldZonesAcknowledged: row.acknowledged,
  };
}

/** The Map must belong to the site (not-found) and be its current Map (map-not-current, design §8 step 5). */
async function requireCurrent(q: Query, siteId: string, mapId: string): Promise<CurrentMap> {
  const known = await q.query("SELECT 1 FROM app.maps WHERE id = $1 AND site_id = $2", [
    mapId,
    siteId,
  ]);
  if (known.length === 0) throw new ProblemError("not-found");
  const current = await currentMap(q, siteId);
  if (current.mapId !== mapId) {
    throw new ProblemError(
      "map-not-current",
      "This map was replaced; it can't be edited or published.",
    );
  }
  return current;
}

/** The map draft's lease (design §3), shared with route drafts through `draft-lease.ts`. */
const MAP_LEASE: lease.LeaseSpec<DraftRow> = {
  table: "app.map_drafts",
  keyColumn: "map_id",
  takeFunction: "app.map_draft_take",
  takenOverAction: "maps.draft.taken_over",
  targetKind: "map",
  readRow: (q, mapId, lock) => draftRow(q, mapId, lock),
  closedProblem: { slug: "map-not-current", detail: "This map was replaced; its draft is closed." },
  blockedStates: ["publishing"],
  requireCurrent: async (q, siteId, mapId) => {
    await requireCurrent(q, siteId, mapId);
  },
  notFoundDetail: "The map has no draft.",
  auditDetails: (row, { siteId, fencing }) => ({
    site_id: siteId,
    previous_holder_id: row.holder_id,
    fencing,
  }),
};

/** A version's zones, in the document's shape (`GET …/zones`). */
export async function readZones(q: Query, versionId: string): Promise<DocZone[]> {
  return q.query<DocZone>(
    `SELECT zone_id AS id, kind, public.ST_AsGeoJSON(geometry)::jsonb AS geometry,
       speed_limit_mps AS "speedLimitMps", z_min AS "zMin", z_max AS "zMax", name
     FROM app.map_zones WHERE version_id = $1 ORDER BY zone_id`,
    [versionId],
  );
}

/** A version's notes, in the document's shape (`GET …/notes`). */
export async function readNotes(q: Query, versionId: string): Promise<DocNote[]> {
  return q.query<DocNote>(
    `SELECT note_id AS id, public.ST_X(position) AS x, public.ST_Y(position) AS y, text
     FROM app.map_notes WHERE version_id = $1 ORDER BY note_id`,
    [versionId],
  );
}

/** A version's POI placements (F-15b TP §8, `GET …/map-versions/{n}/pois`). */
export async function readPois(q: Query, versionId: string): Promise<VersionPoi[]> {
  const rows = await q.query<{
    poi_id: string;
    node_id: number;
    name: string;
    type_id: string | null;
    type_major: number | null;
    aim: VersionPoi["aim"];
    tasks: VersionPoi["tasks"];
  }>(
    `SELECT poi_id, node_id, name, sensor_platform_type_id AS type_id,
       sensor_platform_type_major AS type_major, aim, tasks
     FROM app.map_pois WHERE version_id = $1 ORDER BY node_id`,
    [versionId],
  );
  return rows.map((r) => ({
    poiId: r.poi_id,
    nodeId: r.node_id,
    name: r.name,
    sensorPlatformType:
      r.type_id === null || r.type_major === null ? null : { id: r.type_id, major: r.type_major },
    aim: r.aim,
    tasks: r.tasks,
  }));
}

async function versionId(q: Query, siteId: string, number: number): Promise<string> {
  const rows = await q.query<{ id: string }>(
    "SELECT id FROM app.map_versions WHERE site_id = $1 AND number = $2",
    [siteId, number],
  );
  const row = rows[0];
  if (row === undefined) throw new ProblemError("not-found");
  return row.id;
}

/** A version as a document (plan item 11); draft-not-ready until its unknown keys are stored. */
export async function versionDocument(
  q: Query,
  siteId: string,
  number: number,
): Promise<MapDocument> {
  const graph = await versionGraph(q, siteId, number);
  if (graph.extraKeys === null) {
    throw new ProblemError(
      "draft-not-ready",
      "This version's file is still being read in. Try again in a minute.",
    );
  }
  const [zones, notes, pois] = [
    await readZones(q, graph.versionId),
    await readNotes(q, graph.versionId),
    await readPois(q, graph.versionId),
  ];
  return fromVersion(graph, { zones, notes, pois });
}

/** Returns the draft for reading, `null` when the Map has none. */
export async function getDraft(q: Query, siteId: string, mapId: string): Promise<DraftView | null> {
  const known = await q.query("SELECT 1 FROM app.maps WHERE id = $1 AND site_id = $2", [
    mapId,
    siteId,
  ]);
  if (known.length === 0) throw new ProblemError("not-found");
  const row = await draftRow(q, mapId);
  return row === null ? null : view(row);
}

async function take(q: Query, mapId: string, personId: string): Promise<number> {
  return lease.take(MAP_LEASE, q, mapId, personId);
}

/**
 * Opens the draft (design §3): creates it from the current version when the
 * Map has none (audited), and takes the lease when nobody holds a live one.
 */
export async function openDraft(
  q: Query,
  siteId: string,
  mapId: string,
  personId: string,
): Promise<{ draft: DraftView; created: boolean }> {
  const current = await requireCurrent(q, siteId, mapId);
  let row = await draftRow(q, mapId, true);
  let created = false;
  if (row === null || row.state === "closed") {
    const document = await versionDocument(q, siteId, current.number);
    let wrote: boolean;
    if (row === null) {
      // Two opens can race (a page opened twice at once): the first insert wins,
      // the other finds the row and only takes a free lease.
      const inserted = await q.query(
        `INSERT INTO app.map_drafts (tenant_id, map_id, site_id, base_version_id, document, created_by)
         VALUES (app.current_tenant(), $1, $2, $3, $4, $5)
         ON CONFLICT (map_id) DO NOTHING RETURNING map_id`,
        [mapId, siteId, current.versionId, JSON.stringify(document), personId],
      );
      wrote = inserted.length > 0;
    } else {
      await q.query(
        `UPDATE app.map_drafts SET state = 'editing', base_version_id = $2, document = $3,
           is_rollback = false, revision = revision + 1, updated_at = now()
         WHERE map_id = $1`,
        [mapId, current.versionId, JSON.stringify(document)],
      );
      wrote = true;
    }
    if (wrote) {
      q.audit({
        action: "maps.draft.opened",
        target: { kind: "map", id: mapId },
        details: { site_id: siteId, base_version_id: current.versionId },
      });
      created = true;
    }
    row = await draftRow(q, mapId, true);
  }
  if (row === null) throw new Error("the draft vanished");
  if (!row.lease_live && row.state === "editing") {
    await take(q, mapId, personId);
    row = await draftRow(q, mapId);
  }
  return { draft: view(row as DraftRow), created };
}

/** The holder's own checks on a locked draft row (design §3), in the order a client can act on. */
function requireHolder(row: DraftRow | null, personId: string, fencing: number): DraftRow {
  return lease.requireHolder(MAP_LEASE, row, personId, fencing);
}

/** Renews the holder's lease; lease-required otherwise. */
export async function renewLease(
  q: Query,
  mapId: string,
  personId: string,
  fencing: number,
): Promise<{ leaseExpiresAt: string }> {
  return lease.renewLease(MAP_LEASE, q, mapId, personId, fencing);
}

/**
 * Takes the draft (design §3): a live lease held by someone else only for a
 * tenant admin; never while publishing. The fencing number goes up, so the
 * previous holder's saves are refused. Audited.
 */
export async function takeOver(
  q: Query,
  siteId: string,
  mapId: string,
  personId: string,
  grants: readonly Grant[],
): Promise<{ fencing: number; leaseExpiresAt: string }> {
  return lease.takeOver(MAP_LEASE, q, siteId, mapId, personId, grants);
}

/** Resets the draft to the current version (audited); the ids it was given are never reused. */
export async function discardDraft(
  q: Query,
  siteId: string,
  mapId: string,
  personId: string,
  fencing: number,
): Promise<DraftView> {
  const current = await requireCurrent(q, siteId, mapId);
  const row = requireHolder(await draftRow(q, mapId, true), personId, fencing);
  if (row.state === "publishing") {
    throw new ProblemError("draft-publishing", "The draft is being published.");
  }
  const document = await versionDocument(q, siteId, current.number);
  await q.query(
    `UPDATE app.map_drafts SET document = $2, base_version_id = $3, is_rollback = false,
       revision = revision + 1, updated_at = now()
     WHERE map_id = $1`,
    [mapId, JSON.stringify(document), current.versionId],
  );
  q.audit({
    action: "maps.draft.discarded",
    target: { kind: "map", id: mapId },
    details: { site_id: siteId, reason: "person" },
  });
  return view((await draftRow(q, mapId)) as DraftRow);
}

/**
 * Loads version `number` of the draft's Map into the draft, with it as the
 * ratchet's base (design §11; F15a-D9). Needs the lease. Audited.
 */
export async function rollback(
  q: Query,
  siteId: string,
  mapId: string,
  personId: string,
  fencing: number,
  number: number,
): Promise<DraftView> {
  await requireCurrent(q, siteId, mapId);
  const row = requireHolder(await draftRow(q, mapId, true), personId, fencing);
  if (row.state === "publishing") {
    throw new ProblemError("draft-publishing", "The draft is being published.");
  }
  const target = await q.query<{ id: string; map_id: string }>(
    "SELECT id, map_id FROM app.map_versions WHERE site_id = $1 AND number = $2",
    [siteId, number],
  );
  const version = target[0];
  if (version === undefined) throw new ProblemError("not-found");
  if (version.map_id !== mapId) {
    throw new ProblemError(
      "map-not-current",
      "That version belongs to a map that was replaced; it can't be rolled back to.",
    );
  }
  const document = await versionDocument(q, siteId, number);
  await q.query(
    `UPDATE app.map_drafts SET document = $2, base_version_id = $3, is_rollback = true,
       revision = revision + 1, updated_at = now()
     WHERE map_id = $1`,
    [mapId, JSON.stringify(document), version.id],
  );
  q.audit({
    action: "maps.version.rolled_back",
    target: { kind: "map", id: mapId },
    details: { site_id: siteId, version_number: number },
  });
  return view((await draftRow(q, mapId)) as DraftRow);
}

/** A document an editor older than POIs (F-15b) or capture settings (F-15d) would send. */
function outdated(document: object): boolean {
  if (!("pois" in document)) return true;
  const pois = document.pois;
  return (
    Array.isArray(pois) &&
    pois.some(
      (p) =>
        typeof p === "object" &&
        p !== null &&
        (!("tasks" in p) ||
          typeof (p as { tasks: unknown }).tasks !== "object" ||
          (p as { tasks: unknown }).tasks === null),
    )
  );
}

/**
 * Saves the whole document (design §3): one UPDATE guarded by revision and
 * fencing. The checks: the schema; node 0 kept; and every node id new in this
 * revision is below the Map's counter and outside every robot's id window.
 */
export async function saveDraft(
  q: Query,
  siteId: string,
  mapId: string,
  personId: string,
  input: { revision: number; fencing: number; document: unknown },
): Promise<{ revision: number }> {
  // F-15b (plan item 9): an editor older than POIs would erase them on save. F-15d (TP §2):
  // likewise an editor older than capture settings, whose POIs carry no `tasks`. Both are
  // checked on the raw input, before the schema (which requires both) would answer `validation`.
  if (typeof input.document === "object" && input.document !== null && outdated(input.document)) {
    throw new ProblemError(
      "draft-outdated-editor",
      "This editor is older than the draft. Reload the page.",
    );
  }
  if (validateDocument(input.document) !== true) {
    const e = (validateDocument as { errors?: { instancePath: string; message?: string }[] })
      .errors?.[0];
    throw new ProblemError(
      "validation",
      `The document is invalid: ${e?.instancePath || "/"} ${e?.message ?? ""}`.trim(),
    );
  }
  const document = input.document as MapDocument;
  // F-15d (TP §2): settings for a slot no aim step captures come only from an outdated editor.
  for (const p of document.pois) {
    const capturing = capturingSlots(p);
    if (Object.keys(p.tasks).some((slot) => !capturing.includes(slot))) {
      throw new ProblemError(
        "draft-outdated-editor",
        "This editor is older than the draft. Reload the page.",
      );
    }
  }
  await requireCurrent(q, siteId, mapId);
  const row = requireHolder(await draftRow(q, mapId, true), personId, input.fencing);
  if (row.state === "publishing") {
    throw new ProblemError("draft-publishing", "The draft is being published; edits wait.");
  }
  if (row.revision !== input.revision) {
    throw new ProblemError("draft-revision-stale", "The draft changed since you loaded it.");
  }
  const before = new Set(row.document.nodes.map((n) => n.id));
  const ids = new Set(document.nodes.map((n) => n.id));
  if (ids.size !== document.nodes.length) {
    throw new ProblemError("validation", "Two nodes share an id.");
  }
  if (before.has(0) && !ids.has(0)) {
    throw new ProblemError("validation", "Node 0, the robot's recovery home, can't be deleted.");
  }
  for (const e of document.edges) {
    if (!ids.has(e.a) || !ids.has(e.b) || e.a === e.b) {
      throw new ProblemError("validation", `Edge ${e.a}–${e.b} doesn't join two of the nodes.`);
    }
  }
  const poiIds = new Set<string>();
  const poiNodes = new Set<number>();
  for (const p of document.pois) {
    if (!ids.has(p.nodeId)) {
      throw new ProblemError(
        "validation",
        `POI ${p.name} is on node ${p.nodeId}, which isn't in the map.`,
      );
    }
    if (poiNodes.has(p.nodeId)) {
      throw new ProblemError("validation", `Node ${p.nodeId} carries two POIs.`);
    }
    if (poiIds.has(p.id)) throw new ProblemError("validation", "Two POIs share an id.");
    poiNodes.add(p.nodeId);
    poiIds.add(p.id);
  }
  const added = [...ids].filter((id) => !before.has(id));
  if (added.length > 0) {
    const refused = await q.query<{ id: number }>(
      `SELECT x.id FROM unnest($2::integer[]) AS x(id)
       WHERE x.id >= (SELECT next_node_id FROM app.maps WHERE id = $1)
          OR EXISTS (SELECT 1 FROM app.map_handovers h
                     WHERE h.map_id = $1 AND x.id >= h.window_start AND x.id < h.window_end)`,
      [mapId, added],
    );
    if (refused.length > 0) {
      throw new ProblemError(
        "validation",
        `Node ids ${refused.map((r) => r.id).join(", ")} weren't reserved for this draft.`,
      );
    }
  }
  const rows = await q.query<{ revision: number }>(
    `UPDATE app.map_drafts SET document = $2, revision = revision + 1, updated_at = now()
     WHERE map_id = $1 AND revision = $3 AND fencing = $4 RETURNING revision`,
    [mapId, JSON.stringify(document), input.revision, input.fencing],
  );
  const saved = rows[0];
  if (saved === undefined) throw new ProblemError("draft-revision-stale");
  return { revision: saved.revision };
}

/** Reserves new node ids from the Map's counter for the holder (1 to 500). */
export async function reserveIds(
  q: Query,
  mapId: string,
  personId: string,
  fencing: number,
  count: number,
): Promise<{ first: number; count: number }> {
  requireHolder(await draftRow(q, mapId, true), personId, fencing);
  const rows = await q.query<{ first: number }>("SELECT app.map_ids_reserve($1, $2) AS first", [
    mapId,
    count,
  ]);
  return { first: rows[0]?.first ?? 0, count };
}

export interface FindingsView {
  blocking: Finding[];
  inheritable: Finding[];
  warnings: Finding[];
}

async function findingsOf(
  q: Query,
  siteId: string,
  row: DraftRow,
): Promise<{ findings: FindingsView; base: MapDocument; types: SensorPlatformTypeView[] }> {
  const base = await versionDocument(q, siteId, row.base_number);
  // F-15b (TP §4): the kits the tenant holds plus every kit the draft's or the base's POIs name.
  const refs = [...row.document.pois, ...base.pois].flatMap((p) =>
    p.sensorPlatformType === null ? [] : [p.sensorPlatformType],
  );
  const types = await sensorPlatformTypes(q, refs);
  return {
    findings: ratchet(validate(row.document, { base, types }), validate(base)),
    base,
    types,
  };
}

/** The draft's validation report against its base (design §5). */
export async function draftFindings(
  q: Query,
  siteId: string,
  mapId: string,
): Promise<FindingsView> {
  await requireCurrent(q, siteId, mapId);
  const row = await draftRow(q, mapId);
  if (row === null) throw new ProblemError("not-found", "The map has no draft.");
  return (await findingsOf(q, siteId, row)).findings;
}

export interface PublishRequest {
  fencing: number;
  revision: number;
  note?: string | undefined;
  acknowledged: string[];
  oldZoneIds?: string[] | undefined;
}

const sha256 = (b: Uint8Array): Buffer => createHash("sha256").update(b).digest();

/**
 * POIs added, changed and removed against the draft's base (F-15b plan item 9,
 * the audit details), and the POIs in both whose capture settings differ
 * (F-15d TP §8).
 */
function poiCounts(base: MapDocument, doc: MapDocument) {
  const changes = compare(base, doc).filter((c) => c.key.startsWith("poi:"));
  const before = new Map(base.pois.map((p) => [p.id, p]));
  const settingsChanged = doc.pois.filter((p) => {
    const was = before.get(p.id);
    return was !== undefined && canonicalJson(was.tasks) !== canonicalJson(p.tasks);
  }).length;
  return {
    pois_added: changes.filter((c) => c.kind === "added").length,
    pois_changed: changes.filter((c) => c.kind === "changed" || c.kind === "moved").length,
    pois_removed: changes.filter((c) => c.kind === "removed").length,
    poi_settings_changed: settingsChanged,
  };
}

/**
 * Requests a publish (design §8 step 1): validates and ratchets against the
 * base, compiles, generates the file, reserves the window, parks the bytes,
 * rows, document, findings and acknowledgements, marks the draft publishing
 * and queues `map.publish`, in one transaction.
 */
export async function requestPublish(
  q: Query,
  siteId: string,
  mapId: string,
  personId: string,
  input: PublishRequest,
  correlationId: string,
): Promise<{ publishId: string; versionId: string }> {
  const current = await requireCurrent(q, siteId, mapId);
  const row = requireHolder(await draftRow(q, mapId, true), personId, input.fencing);
  if (row.state === "publishing") {
    throw new ProblemError("draft-publishing", "The draft is already being published.");
  }
  if (row.revision !== input.revision) {
    throw new ProblemError("draft-revision-stale", "The draft changed since you loaded it.");
  }
  if (!row.is_rollback && row.base_version_id !== current.versionId) {
    throw new ProblemError(
      "map-changed",
      "The map changed since this draft was opened. Discard the draft and edit the new version.",
    );
  }
  const doc = row.document;
  const { findings, base, types } = await findingsOf(q, siteId, row);
  const acknowledged = new Set(input.acknowledged);
  const unacknowledged = findings.inheritable.filter((f) => !acknowledged.has(identityOf(f)));
  if (findings.blocking.length > 0 || unacknowledged.length > 0) {
    const reasons: ProblemReason[] = [...findings.blocking, ...unacknowledged].map((f) => ({
      code: f.rule,
      detail: f.detail,
    }));
    throw new ProblemError(
      "findings-block",
      `${findings.blocking.length} finding(s) block publishing; ${unacknowledged.length} inherited finding(s) need acknowledging.`,
      reasons,
    );
  }
  let oldZoneIds: string[] | undefined;
  if (current.replacesMapId !== null && !current.oldZonesAcknowledged) {
    const old = await q.query<{ zone_id: string }>(
      `SELECT z.zone_id FROM app.maps m JOIN app.map_zones z ON z.version_id = m.current_version_id
       WHERE m.id = $1 ORDER BY z.zone_id`,
      [current.replacesMapId],
    );
    const given = new Set(input.oldZoneIds ?? []);
    if (input.oldZoneIds === undefined || old.some((z) => !given.has(z.zone_id))) {
      throw new ProblemError(
        "old-zones-unacknowledged",
        `This map replaced one with ${old.length} zone(s). Acknowledge them, and redraw what still applies.`,
      );
    }
    oldZoneIds = old.map((z) => z.zone_id);
  }
  if (doc.nodes.some((n) => n.zSource === "ground_index")) {
    const ground = await q.query<{ ground_key: string | null }>(
      `SELECT g.ground_key FROM app.map_versions v JOIN app.map_grids g ON g.base_id = v.base_id
       WHERE v.id = $1 AND g.state = 'ready' ORDER BY g.algo_version DESC LIMIT 1`,
      [current.versionId],
    );
    if ((ground[0]?.ground_key ?? null) === null) {
      throw new ProblemError(
        "ground-index-missing",
        "The ground index for this map isn't ready, so nodes placed here can't be checked yet.",
      );
    }
  }

  const { edgeSettings } = compileEdgeSettings(doc, base);
  const publishId = randomUUID();
  const versionIdNew = randomUUID();
  const windowRows = await q.query<{ first: number }>(
    "SELECT app.map_ids_reserve($1, $2) AS first",
    [mapId, WINDOW],
  );
  const windowStart = windowRows[0]?.first ?? 0;
  const bytes = generateGraphFile(doc, {
    versionId: versionIdNew,
    mapId,
    nextNodeId: windowStart,
    edgeSettings,
  });
  const check = checkPoseGraph(bytes);
  if (!check.ok || check.warnings.some((w) => w.code === "edge_settings_ignored")) {
    // The generator's output must pass the import checks (design §7); a failure is a bug.
    throw new Error(`the generated graph file fails its own checks: ${JSON.stringify(check)}`);
  }
  const canonical = Buffer.from(await canonicalHash(bytes), "hex");
  const stored = [...findings.inheritable, ...findings.warnings];
  const acknowledgedIds = findings.inheritable.map(identityOf);
  const ref = q.audit({
    action: "maps.publish.requested",
    stage: "requested",
    target: { kind: "map_publish", id: publishId },
    details: {
      site_id: siteId,
      map_id: mapId,
      base_version_id: row.base_version_id,
      acknowledged: acknowledgedIds,
      ...(oldZoneIds !== undefined ? { old_zone_ids: oldZoneIds } : {}),
      ...poiCounts(base, doc),
    },
  });
  const jobId = await enqueue(
    q,
    "map.publish",
    { publishId },
    { uniqueKey: `map-publish:${publishId}`, expireInSeconds: PUBLISH_JOB_EXPIRE_S },
  );
  await q.query(
    "UPDATE app.map_drafts SET state = 'publishing', updated_at = now() WHERE map_id = $1",
    [mapId],
  );
  q.afterAudit(async (tail) => {
    await tail.query(
      `INSERT INTO app.map_publishes (id, tenant_id, site_id, map_id, draft_fencing, base_version_id,
         site_version_id, version_id, window_start, graph_bytes, rows, document, graph_sha256,
         graph_canonical_sha256, acknowledged, findings, note, requested_seq, job_id, created_by,
         correlation_id)
       VALUES ($1, app.current_tenant(), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
         $17, $18, $19, $20)`,
      [
        publishId,
        siteId,
        mapId,
        input.fencing,
        row.base_version_id,
        current.versionId,
        versionIdNew,
        windowStart,
        Buffer.from(bytes),
        JSON.stringify(toRows(doc, edgeSettings, poiRowTasks(doc, types))),
        JSON.stringify(doc),
        sha256(bytes),
        canonical,
        JSON.stringify({
          findings: acknowledgedIds,
          ...(oldZoneIds !== undefined ? { oldZoneIds } : {}),
        }),
        JSON.stringify(stored),
        input.note ?? null,
        tail.seqOf(ref).toString(),
        jobId,
        personId,
        correlationId,
      ],
    );
  });
  return { publishId, versionId: versionIdNew };
}

export interface PublishView {
  id: string;
  state: "queued" | "committed" | "failed";
  versionNumber: number | null;
  failureReason: string | null;
  failureDetail: unknown;
  findings: Finding[];
}

export async function getPublish(
  q: Query,
  siteId: string,
  publishId: string,
): Promise<PublishView> {
  const rows = await q.query<{
    id: string;
    state: PublishView["state"];
    number: number | null;
    failure_reason: string | null;
    failure_detail: unknown;
    findings: Finding[];
  }>(
    `SELECT p.id, p.state, v.number, p.failure_reason, p.failure_detail, p.findings
     FROM app.map_publishes p LEFT JOIN app.map_versions v ON v.id = p.version_id
     WHERE p.id = $1 AND p.site_id = $2`,
    [publishId, siteId],
  );
  const r = rows[0];
  if (r === undefined) throw new ProblemError("not-found");
  return {
    id: r.id,
    state: r.state,
    versionNumber: r.number,
    failureReason: r.failure_reason,
    failureDetail: r.failure_detail ?? null,
    findings: r.findings,
  };
}

function handoverRefused(code: string, detail: string): ProblemError {
  return new ProblemError("handover-refused", detail, [{ code, detail }]);
}

/** A file name segment from a robot's display name (plan item 22). */
export function fileNameOf(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 40);
}

/**
 * A handover (design §9): the current Map's current, published version for a
 * robot at the site. Allocates the robot's id window, regenerates the file
 * from the stored rows with `next_node_id` at the window, checks it against
 * the version's canonical hash, and audits it.
 */
export async function createHandover(
  q: Query,
  siteId: string,
  number: number,
  robotId: string,
): Promise<{ bytes: Uint8Array; fileName: string; handoverId: string }> {
  const current = await currentMap(q, siteId);
  const rows = await q.query<{
    id: string;
    map_id: string;
    edge_settings: EdgeSettingsEntry[] | null;
    canonical: Buffer | null;
  }>(
    `SELECT id, map_id, edge_settings, graph_canonical_sha256 AS canonical
     FROM app.map_versions WHERE site_id = $1 AND number = $2`,
    [siteId, number],
  );
  const version = rows[0];
  if (version === undefined) throw new ProblemError("not-found");
  if (version.id !== current.versionId) {
    throw handoverRefused(
      "not_current",
      "Only the current map's current version can be given to a robot.",
    );
  }
  const robots = await q.query<{ site_id: string | null; name: string }>(
    "SELECT site_id, name FROM app.robots WHERE id = $1 AND retired_at IS NULL",
    [robotId],
  );
  const robot = robots[0];
  if (robot === undefined) throw new ProblemError("not-found", "There is no such robot.");
  if (robot.site_id !== siteId) {
    throw handoverRefused("robot_not_at_site", "The robot isn't at this site.");
  }
  if (current.replacesMapId !== null && !current.oldZonesAcknowledged) {
    throw new ProblemError(
      "old-zones-unacknowledged",
      "This map replaced another. Publish it once, acknowledging the old map's zones, before giving it to a robot.",
    );
  }
  if (version.canonical === null) {
    throw handoverRefused(
      "not_published",
      "An imported version has no stamp. Publish the map once before giving it to a robot.",
    );
  }
  const handover = await q.query<{ id: string; window_start: number }>(
    "SELECT id, window_start FROM app.map_handover_create($1, $2, $3, 'export')",
    [version.map_id, version.id, robotId],
  );
  const h = handover[0];
  if (h === undefined) throw new Error("no handover row");
  const doc = await versionDocument(q, siteId, number);
  const bytes = generateGraphFile(doc, {
    versionId: version.id,
    mapId: version.map_id,
    nextNodeId: h.window_start,
    edgeSettings: version.edge_settings ?? [],
  });
  if (!Buffer.from(await canonicalHash(bytes), "hex").equals(version.canonical)) {
    throw handoverRefused(
      "handover_mismatch",
      "The regenerated file doesn't match the published version. Nothing was given.",
    );
  }
  q.audit({
    action: "maps.handover.exported",
    target: { kind: "map_handover", id: h.id },
    details: {
      site_id: siteId,
      robot_id: robotId,
      version_number: number,
      window_start: h.window_start,
    },
  });
  return { bytes, fileName: `map-v${number}-${fileNameOf(robot.name)}.json`, handoverId: h.id };
}

export interface HandoverView {
  id: string;
  robotId: string;
  versionNumber: number;
  kind: "export" | "review_accepted";
  windowStart: number;
  createdAt: string;
  createdBy: string;
}

/** A robot's handovers at the site, newest first; `before` is the opaque cursor (created_at|id). */
export async function listHandovers(
  q: Query,
  siteId: string,
  robotId: string,
  limit: number,
  before: { at: string; id: string } | null,
): Promise<HandoverView[]> {
  return q.query<HandoverView>(
    `SELECT h.id, h.robot_id AS "robotId", v.number AS "versionNumber", h.kind,
       h.window_start AS "windowStart", to_char(h.created_at AT TIME ZONE 'UTC',
       'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt", h.created_by AS "createdBy"
     FROM app.map_handovers h JOIN app.map_versions v ON v.id = h.version_id
     WHERE h.site_id = $1 AND h.robot_id = $2
       AND ($3::timestamptz IS NULL OR (h.created_at, h.id) < ($3::timestamptz, $4::uuid))
     ORDER BY h.created_at DESC, h.id DESC LIMIT $5`,
    [siteId, robotId, before?.at ?? null, before?.id ?? null, limit],
  );
}

/** Each robot's latest handover at the site, for "Version given" (design §9). */
export async function latestHandovers(q: Query, siteId: string): Promise<HandoverView[]> {
  return q.query<HandoverView>(
    `SELECT DISTINCT ON (h.robot_id) h.id, h.robot_id AS "robotId", v.number AS "versionNumber",
       h.kind, h.window_start AS "windowStart",
       to_char(h.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
       h.created_by AS "createdBy"
     FROM app.map_handovers h JOIN app.map_versions v ON v.id = h.version_id
     WHERE h.site_id = $1
     ORDER BY h.robot_id, h.created_at DESC, h.id DESC`,
    [siteId],
  );
}

/** The changes from version `n` to version `m` (the compare panel). */
export async function compareVersions(
  q: Query,
  siteId: string,
  n: number,
  m: number,
): Promise<Change[]> {
  return compare(await versionDocument(q, siteId, n), await versionDocument(q, siteId, m));
}

/** A version's zones or notes by its number. */
export async function versionLayers(
  q: Query,
  siteId: string,
  number: number,
): Promise<{ zones: DocZone[]; notes: DocNote[]; pois: VersionPoi[] }> {
  const id = await versionId(q, siteId, number);
  return {
    zones: await readZones(q, id),
    notes: await readNotes(q, id),
    pois: await readPois(q, id),
  };
}
