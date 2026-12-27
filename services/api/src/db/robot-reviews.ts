/**
 * Robot reviews (F-15a design Technical Plan §10; F15a-D7, D11; plan item 38):
 * a robot's changed graph file, compared three ways (its base, the live draft,
 * the robot's file) and accepted onto the draft change by change. Accepting
 * records a `review_accepted` handover: the robot holds its base plus the
 * changes now in the draft, in its own id window. A file with no change in
 * meaning is dismissed in one click, which records the same handover on the
 * base. Under humanagi_tenant_rw inside a tenant transaction.
 */
import { createHash, randomUUID } from "node:crypto";
import { checkPoseGraph } from "@humanagi/shared/maps";
import {
  compare,
  connect,
  deleteNode,
  disconnect,
  fromRouteRows,
  setEdge,
  threeWay,
  type Change,
  type DocNode,
  type MapDocument,
  type ThreeWay,
} from "@humanagi/shared/maps/editor";
import { ProblemError, type ProblemReason } from "../plugins/problem.js";
import type { Query } from "./audited-tx.js";
import { currentMap, draftRow, openDraft, versionDocument } from "./map-editor.js";

const AUDIT_KEY = /^[a-z]+:[A-Za-z0-9:_-]{1,80}$/;

export interface ReviewView {
  id: string;
  robotId: string;
  baseVersion: number;
  baseSource: "stamp" | "handover" | "chosen";
  /** A stamp that disagrees with the robot's latest handover, in words. */
  baseNote: string | null;
  /** The draft revision compared against, or null when the Map has no draft. */
  draftRevision: number | null;
  changes: Change[];
  conflicts: ThreeWay["conflicts"];
  collisions: ThreeWay["collisions"];
  outsideWindow: number[];
  /** No change in meaning against the base: the one-click dismiss confirms the base. */
  noChange: boolean;
  state: "proposed" | "accepted" | "dismissed" | "superseded" | "expired";
}

function refused(code: string, detail: string): ProblemError {
  return new ProblemError("review-refused", detail, [{ code, detail }]);
}

function parse(bytes: Buffer): ReturnType<typeof checkPoseGraph> {
  return checkPoseGraph(bytes);
}

function robotDocument(bytes: Buffer): MapDocument {
  const check = parse(bytes);
  if (!check.ok)
    throw refused("graph_invalid", "The robot's file is not a pose graph the platform can read.");
  return fromRouteRows(
    check.rows,
    {
      mapId: check.header.map_id,
      mapName: check.header.map_name,
      graphId: check.header.graph_id,
      graphName: check.header.graph_name,
    },
    check.extraKeys,
  );
}

async function versionNumberOf(
  q: Query,
  versionId: string,
): Promise<{ number: number; mapId: string } | null> {
  const rows = await q.query<{ number: number; map_id: string }>(
    "SELECT number, map_id FROM app.map_versions WHERE id = $1",
    [versionId],
  );
  const r = rows[0];
  return r === undefined ? null : { number: r.number, mapId: r.map_id };
}

async function latestHandover(
  q: Query,
  mapId: string,
  robotId: string,
): Promise<{ versionId: string; number: number; start: number; end: number; at: Date } | null> {
  const rows = await q.query<{
    version_id: string;
    number: number;
    window_start: number;
    window_end: number;
    created_at: Date;
  }>(
    `SELECT h.version_id, v.number, h.window_start, h.window_end, h.created_at
     FROM app.map_handovers h JOIN app.map_versions v ON v.id = h.version_id
     WHERE h.map_id = $1 AND h.robot_id = $2 ORDER BY h.created_at DESC, h.id LIMIT 1`,
    [mapId, robotId],
  );
  const r = rows[0];
  return r === undefined
    ? null
    : {
        versionId: r.version_id,
        number: r.number,
        start: r.window_start,
        end: r.window_end,
        at: r.created_at,
      };
}

export interface NewReview {
  robotId: string;
  fileName: string;
  bytes: Buffer;
  baseVersion?: number | undefined;
}

/**
 * Records a review (design §10): checks the file, refuses a stamp of another
 * Map, resolves the base (the stamp's version, else the robot's latest
 * handover, else the version the person chose, else `base_required`), and
 * supersedes the robot's open review. Audited.
 */
export async function createReview(
  q: Query,
  siteId: string,
  personId: string,
  input: NewReview,
): Promise<{ id: string }> {
  const robots = await q.query<{ site_id: string | null }>(
    "SELECT site_id FROM app.robots WHERE id = $1 AND retired_at IS NULL",
    [input.robotId],
  );
  const robot = robots[0];
  if (robot === undefined) throw new ProblemError("not-found", "There is no such robot.");
  if (robot.site_id !== siteId) throw refused("robot_not_at_site", "The robot isn't at this site.");
  const check = parse(input.bytes);
  if (!check.ok) {
    throw new ProblemError(
      "review-refused",
      "The robot's file is not a pose graph the platform can read.",
      check.refusals.map((r): ProblemReason => ({ code: "graph_invalid", detail: r.detail })),
    );
  }
  const current = await currentMap(q, siteId);
  let baseVersionId: string;
  let baseSource: ReviewView["baseSource"];
  if (check.stamp !== null) {
    if (check.stamp.map_id !== current.mapId) {
      throw refused(
        "foreign_stamp",
        "The robot's file was generated from another map (or one that was replaced). Give the robot the current map first.",
      );
    }
    const v = await versionNumberOf(q, check.stamp.version_id);
    if (v === null || v.mapId !== current.mapId) {
      throw refused("foreign_stamp", "The robot's file names a version this map doesn't have.");
    }
    baseVersionId = check.stamp.version_id;
    baseSource = "stamp";
  } else {
    const h = await latestHandover(q, current.mapId, input.robotId);
    if (h !== null) {
      baseVersionId = h.versionId;
      baseSource = "handover";
    } else if (input.baseVersion !== undefined) {
      const chosen = await q.query<{ id: string; map_id: string }>(
        "SELECT id, map_id FROM app.map_versions WHERE site_id = $1 AND number = $2",
        [siteId, input.baseVersion],
      );
      const c = chosen[0];
      if (c === undefined || c.map_id !== current.mapId) {
        throw refused("base_required", "Choose a version of the current map as the robot's base.");
      }
      baseVersionId = c.id;
      baseSource = "chosen";
    } else {
      throw refused(
        "base_required",
        "The file has no platform stamp and the robot was never given a version. Choose the version it was copied from.",
      );
    }
  }
  await q.query(
    `UPDATE app.robot_reviews SET state = 'superseded', resolved_at = now(), resolved_by = $2, graph_bytes = NULL
     WHERE robot_id = $1 AND state = 'proposed'`,
    [input.robotId, personId],
  );
  const id = randomUUID();
  await q.query(
    `INSERT INTO app.robot_reviews (id, tenant_id, site_id, map_id, robot_id, base_version_id, base_source,
       graph_file_name, graph_bytes, graph_sha256, created_by)
     VALUES ($1, app.current_tenant(), $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      id,
      siteId,
      current.mapId,
      input.robotId,
      baseVersionId,
      baseSource,
      input.fileName,
      input.bytes,
      createHash("sha256").update(input.bytes).digest(),
      personId,
    ],
  );
  q.audit({
    action: "maps.review.created",
    target: { kind: "robot_review", id },
    details: {
      site_id: siteId,
      robot_id: input.robotId,
      base_version_id: baseVersionId,
      base_source: baseSource,
    },
  });
  return { id };
}

interface ReviewRow {
  id: string;
  site_id: string;
  map_id: string;
  robot_id: string;
  base_version_id: string;
  base_source: ReviewView["baseSource"];
  graph_bytes: Buffer | null;
  state: ReviewView["state"];
}

async function reviewRow(q: Query, siteId: string, id: string, lock = false): Promise<ReviewRow> {
  const rows = await q.query<ReviewRow>(
    `SELECT id, site_id, map_id, robot_id, base_version_id, base_source, graph_bytes, state
     FROM app.robot_reviews WHERE id = $1 AND site_id = $2${lock ? " FOR UPDATE" : ""}`,
    [id, siteId],
  );
  const r = rows[0];
  if (r === undefined) throw new ProblemError("not-found");
  return r;
}

interface Compared {
  row: ReviewRow;
  base: MapDocument;
  baseNumber: number;
  draft: MapDocument;
  draftRevision: number | null;
  robot: MapDocument;
  result: ThreeWay;
  window: { start: number; end: number } | null;
  baseNote: string | null;
}

async function compareReview(
  q: Query,
  siteId: string,
  id: string,
  lock = false,
): Promise<Compared> {
  const row = await reviewRow(q, siteId, id, lock);
  if (row.graph_bytes === null) {
    throw refused("resolved", "This review was resolved; its file is no longer kept.");
  }
  const current = await currentMap(q, siteId);
  if (current.mapId !== row.map_id) {
    throw new ProblemError("map-not-current", "The map this review was for was replaced.");
  }
  const base = await versionNumberOf(q, row.base_version_id);
  if (base === null) throw new ProblemError("not-found");
  const baseDoc = await versionDocument(q, siteId, base.number);
  const draftR = await draftRow(q, row.map_id, lock);
  const live = draftR !== null && draftR.state !== "closed";
  const draftDoc = live ? draftR.document : await versionDocument(q, siteId, current.number);
  const currentDoc =
    current.number === base.number ? baseDoc : await versionDocument(q, siteId, current.number);
  const robot = robotDocument(row.graph_bytes);
  const h = await latestHandover(q, row.map_id, row.robot_id);
  const window = h === null ? null : { start: h.start, end: h.end };
  const result = threeWay(baseDoc, draftDoc, robot, {
    window,
    publishedIds: new Set(currentDoc.nodes.map((n) => n.id)),
  });
  const baseNote =
    row.base_source === "stamp" && h !== null && h.number !== base.number
      ? `This robot's file is from version ${base.number}, but it was given version ${h.number} on ${h.at.toISOString().slice(0, 10)}.`
      : null;
  return {
    row,
    base: baseDoc,
    baseNumber: base.number,
    draft: draftDoc,
    draftRevision: live ? draftR.revision : null,
    robot,
    result,
    window,
    baseNote,
  };
}

/** The review compared against the live draft (design §10), with the draft revision it used. */
export async function readReview(q: Query, siteId: string, id: string): Promise<ReviewView> {
  const row = await reviewRow(q, siteId, id);
  const base = await versionNumberOf(q, row.base_version_id);
  if (row.graph_bytes === null || row.state !== "proposed") {
    return {
      id: row.id,
      robotId: row.robot_id,
      baseVersion: base?.number ?? 0,
      baseSource: row.base_source,
      baseNote: null,
      draftRevision: null,
      changes: [],
      conflicts: [],
      collisions: { draftOnly: [], published: [] },
      outsideWindow: [],
      noChange: false,
      state: row.state,
    };
  }
  const c = await compareReview(q, siteId, id);
  return {
    id: row.id,
    robotId: row.robot_id,
    baseVersion: c.baseNumber,
    baseSource: row.base_source,
    baseNote: c.baseNote,
    draftRevision: c.draftRevision,
    changes: c.result.changes,
    conflicts: c.result.conflicts,
    collisions: c.result.collisions,
    outsideWindow: c.result.outsideWindow,
    noChange: compare(c.base, c.robot, { robotFields: true }).length === 0,
    state: row.state,
  };
}

const edgeOf = (key: string): [number, number] => {
  const [a = 0, b = 0] = key.split(":")[1]?.split("-").map(Number) ?? [];
  return [a, b];
};

/** Gives draft node `from` the id `to`, with its edges. */
function renumber(doc: MapDocument, from: number, to: number): MapDocument {
  return {
    ...doc,
    nodes: doc.nodes.map((n) => (n.id === from ? { ...n, id: to } : n)).sort((x, y) => x.id - y.id),
    edges: doc.edges.map((e) => {
      const a = e.a === from ? to : e.a;
      const b = e.b === from ? to : e.b;
      return { ...e, a: Math.min(a, b), b: Math.max(a, b) };
    }),
    // F-15b (plan item 10): a renumbered draft node keeps its POI.
    pois: doc.pois.map((p) => (p.nodeId === from ? { ...p, nodeId: to } : p)),
  };
}

/** Applies one of the robot's changes to the draft (design §10's change kinds). */
function applyChange(doc: MapDocument, robot: MapDocument, change: Change): MapDocument {
  const [kind, rest = ""] = change.key.split(/:(.*)/s);
  const robotNode = (id: number) => robot.nodes.find((n) => n.id === id);
  switch (kind) {
    case "node": {
      const id = Number(rest);
      const r = robotNode(id);
      if (change.kind === "removed") {
        return doc.nodes.some((n) => n.id === id) && id !== 0 ? deleteNode(doc, id) : doc;
      }
      if (r === undefined) return doc;
      const existing = doc.nodes.find((n) => n.id === id);
      const next: DocNode =
        existing === undefined
          ? { ...r, zSource: "robot", dock: false }
          : {
              ...existing,
              x: r.x,
              y: r.y,
              z: r.z,
              name: r.name,
              qW: r.qW,
              qX: r.qX,
              qY: r.qY,
              qZ: r.qZ,
              zSource: "robot",
            };
      return {
        ...doc,
        nodes:
          existing === undefined
            ? [...doc.nodes, next].sort((x, y) => x.id - y.id)
            : doc.nodes.map((n) => (n.id === id ? next : n)),
      };
    }
    case "edge": {
      const [a, b] = edgeOf(change.key);
      const has = doc.edges.some((e) => (e.a === a && e.b === b) || (e.a === b && e.b === a));
      const both = doc.nodes.some((n) => n.id === a) && doc.nodes.some((n) => n.id === b);
      if (change.kind === "removed") return has ? disconnect(doc, a, b) : doc;
      if (has || !both) return doc;
      const re = robot.edges.find((e) => e.a === Math.min(a, b) && e.b === Math.max(a, b));
      return connect(doc, a, b, { speed: re?.speed ?? null, blind: re?.blind ?? false });
    }
    case "settings": {
      const [a, b] = edgeOf(change.key);
      const after = change.after as { speed: number | null; blind: boolean } | null;
      const has = doc.edges.some((e) => (e.a === a && e.b === b) || (e.a === b && e.b === a));
      return has && after !== null
        ? setEdge(doc, a, b, { speed: after.speed, blind: after.blind })
        : doc;
    }
    case "key": {
      const without = doc.extraKeys.filter(([k]) => k !== rest);
      if (change.kind === "removed") return { ...doc, extraKeys: without };
      const index = doc.extraKeys.findIndex(([k]) => k === rest);
      const pair: [string, unknown] = [rest, change.after];
      if (index < 0) return { ...doc, extraKeys: [...doc.extraKeys, pair] };
      return { ...doc, extraKeys: doc.extraKeys.map((p, i) => (i === index ? pair : p)) };
    }
    default:
      return doc;
  }
}

export interface AcceptInput {
  draftRevision: number | null;
  accept: string[];
  choices: Record<string, "robot" | "draft">;
}

/**
 * Accepts chosen changes onto the draft (design §10): the lease is needed (a
 * Map without a draft gets one); a draft changed since the review was read is
 * refused (`review-outdated`); a collision with a published node blocks; a
 * draft-only collision gives the draft node a new id from the counter. Records
 * a `review_accepted` handover on the base. Audited.
 */
export async function acceptReview(
  q: Query,
  siteId: string,
  id: string,
  personId: string,
  input: AcceptInput,
): Promise<{ draftRevision: number; renumbered: Record<string, number> }> {
  const row = await reviewRow(q, siteId, id, true);
  if (row.state !== "proposed") throw refused("resolved", "This review was already resolved.");
  let draft = await draftRow(q, row.map_id, true);
  const live = draft !== null && draft.state !== "closed";
  if (live && input.draftRevision !== draft?.revision) {
    throw new ProblemError(
      "review-outdated",
      "The draft changed since the review was read. The list is updated.",
    );
  }
  if (!live && input.draftRevision !== null) {
    throw new ProblemError("review-outdated", "The draft was closed since the review was read.");
  }
  if (!live || draft?.holder_id !== personId || !draft.lease_live) {
    // Creates the draft when the Map has none, and takes the lease only when it is free.
    await openDraft(q, siteId, row.map_id, personId);
    draft = await draftRow(q, row.map_id, true);
  }
  if (draft === null) throw new Error("the draft vanished");
  if (draft.state === "publishing") {
    throw new ProblemError("draft-publishing", "The draft is being published; edits wait.");
  }
  if (draft.holder_id !== personId || !draft.lease_live) {
    throw new ProblemError(
      "lease-required",
      `${draft.holder_name ?? "Someone"} is editing the map. Accept the robot's changes when they're done.`,
    );
  }
  const c = await compareReview(q, siteId, id, true);
  if (c.result.collisions.published.length > 0) {
    throw refused(
      "published_collision",
      `The robot created node ids the published map already uses (${c.result.collisions.published.join(", ")}). Give the robot the current map and capture again.`,
    );
  }
  let doc = draft.document;
  const renumbered: Record<string, number> = {};
  const draftOnly = c.result.collisions.draftOnly;
  if (draftOnly.length > 0) {
    const reserved = await q.query<{ first: number }>(
      "SELECT app.map_ids_reserve($1, $2) AS first",
      [row.map_id, draftOnly.length],
    );
    let next = reserved[0]?.first ?? 0;
    for (const old of draftOnly) {
      doc = renumber(doc, old, next);
      renumbered[String(old)] = next;
      next += 1;
    }
  }
  // F-15b (TP §6): the robot's deletion of a node that carries a POI can't be taken.
  for (const conflict of c.result.conflicts) {
    if (conflict.reason !== "poi_node_deleted" || input.choices[conflict.key] !== "robot") continue;
    const poi = conflict.draft as { name?: string } | null;
    throw refused("poi_on_node", `Move or delete POI ${poi?.name ?? "on this node"} first.`);
  }
  const accepted = new Set(input.accept);
  const applied: string[] = [];
  for (const change of c.result.changes) {
    if (!accepted.has(change.key)) continue;
    doc = applyChange(doc, c.robot, change);
    applied.push(change.key);
  }
  for (const conflict of c.result.conflicts) {
    if (input.choices[conflict.key] !== "robot") continue;
    const kind = conflict.robot === null ? "removed" : conflict.base === null ? "added" : "changed";
    doc = applyChange(doc, c.robot, {
      key: conflict.key,
      kind,
      before: conflict.base,
      after: conflict.robot,
    });
    applied.push(conflict.key);
  }
  // A robot id past the counter (outside its window) must never be handed out again.
  const highest = Math.max(0, ...doc.nodes.map((n) => n.id));
  await q.query("UPDATE app.maps SET next_node_id = $2 WHERE id = $1 AND next_node_id <= $2 - 1", [
    row.map_id,
    highest + 1,
  ]);
  const saved = await q.query<{ revision: number }>(
    `UPDATE app.map_drafts SET document = $2, revision = revision + 1, updated_at = now()
     WHERE map_id = $1 RETURNING revision`,
    [row.map_id, JSON.stringify(doc)],
  );
  await q.query("SELECT app.map_handover_create($1, $2, $3, 'review_accepted')", [
    row.map_id,
    row.base_version_id,
    row.robot_id,
  ]);
  await q.query(
    `UPDATE app.robot_reviews SET state = 'accepted', resolved_by = $2, resolved_at = now(), graph_bytes = NULL,
       summary = $3 WHERE id = $1`,
    [id, personId, JSON.stringify({ accepted: applied, renumbered })],
  );
  q.audit({
    action: "maps.review.accepted",
    target: { kind: "robot_review", id },
    // An unknown key's name may hold characters the audit's key pattern refuses.
    details: {
      site_id: siteId,
      accepted: applied.map((k) => (AUDIT_KEY.test(k) ? k : "key:other")),
      renumbered,
    },
  });
  return { draftRevision: saved[0]?.revision ?? draft.revision, renumbered };
}

/**
 * Dismisses a review (design §10). A file with no change in meaning against
 * its base records a `review_accepted` handover on the base: the robot holds
 * that version. Audited.
 */
export async function dismissReview(
  q: Query,
  siteId: string,
  id: string,
  personId: string,
): Promise<{ state: "dismissed"; noChange: boolean }> {
  const row = await reviewRow(q, siteId, id, true);
  if (row.state !== "proposed") throw refused("resolved", "This review was already resolved.");
  let noChange = false;
  if (row.graph_bytes !== null) {
    const base = await versionNumberOf(q, row.base_version_id);
    if (base !== null) {
      noChange =
        compare(await versionDocument(q, siteId, base.number), robotDocument(row.graph_bytes), {
          robotFields: true,
        }).length === 0;
    }
  }
  if (noChange) {
    await q.query("SELECT app.map_handover_create($1, $2, $3, 'review_accepted')", [
      row.map_id,
      row.base_version_id,
      row.robot_id,
    ]);
  }
  await q.query(
    `UPDATE app.robot_reviews SET state = 'dismissed', resolved_by = $2, resolved_at = now(), graph_bytes = NULL
     WHERE id = $1`,
    [id, personId],
  );
  q.audit({
    action: "maps.review.dismissed",
    target: { kind: "robot_review", id },
    details: { site_id: siteId, no_change: noChange },
  });
  return { state: "dismissed", noChange };
}
