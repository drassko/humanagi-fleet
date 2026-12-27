/**
 * The map editor's routes as the console calls them (F-15a design Technical
 * Plan §14; plan item 33). Refusals arrive as ApiError with the problem type
 * (`draft-taken-over`, `findings-block`, …) and, for `findings-block`,
 * `handover-refused` and `map-import-refused`, their reasons.
 */
import type {
  DocNote,
  DocZone,
  Finding,
  MapDocument,
  SensorPlatformTypeView,
  VersionPoi,
} from "@humanagi/shared/maps/editor";
import { apiFetch } from "../../../shell/api";
import { ApiError, call } from "../../people-api";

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

export interface FindingsView {
  blocking: Finding[];
  inheritable: Finding[];
  warnings: Finding[];
}

export interface PublishView {
  id: string;
  state: "queued" | "committed" | "failed";
  versionNumber: number | null;
  failureReason: string | null;
  failureDetail: unknown;
  findings: Finding[];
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

export interface Change {
  key: string;
  kind: "added" | "removed" | "moved" | "changed";
  before: unknown;
  after: unknown;
}

/** A refusal with reasons (findings-block, handover-refused). */
export class Refused extends ApiError {
  constructor(
    status: number,
    type: string,
    requestId: string | undefined,
    detail: string | undefined,
    readonly reasons: { code: string; detail: string }[],
  ) {
    super(status, type, requestId, detail);
  }
}

const base = (siteId: string) => `/v1/sites/${siteId}`;
const draftPath = (siteId: string, mapId: string) => `${base(siteId)}/maps/${mapId}/draft`;

/** A call whose refusal keeps its reasons. */
async function callWithReasons<T>(path: string, init: RequestInit): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined) headers.set("content-type", "application/json");
  const response = await apiFetch(path, { ...init, headers });
  if (response.ok) return (await response.json()) as T;
  let problem: {
    type?: string;
    request_id?: string;
    detail?: string;
    reasons?: { code: string; detail: string }[];
  } = {};
  try {
    problem = (await response.json()) as typeof problem;
  } catch {
    // Not a problem body: keep the defaults.
  }
  const type = problem.type?.split(":").pop() ?? "internal";
  throw new Refused(
    response.status,
    type,
    problem.request_id,
    problem.detail,
    problem.reasons ?? [],
  );
}

export const editorApi = {
  getDraft: (siteId: string, mapId: string) => call<DraftView>(draftPath(siteId, mapId)),
  openDraft: (siteId: string, mapId: string) =>
    call<DraftView>(draftPath(siteId, mapId), { method: "POST" }),
  saveDraft: (
    siteId: string,
    mapId: string,
    revision: number,
    fencing: number,
    document: MapDocument,
  ) =>
    call<{ revision: number }>(draftPath(siteId, mapId), {
      method: "PUT",
      body: JSON.stringify({ revision, fencing, document }),
    }),
  renewLease: (siteId: string, mapId: string, fencing: number) =>
    call<{ leaseExpiresAt: string }>(`${draftPath(siteId, mapId)}/lease`, {
      method: "POST",
      body: JSON.stringify({ fencing }),
    }),
  takeOver: (siteId: string, mapId: string) =>
    call<{ fencing: number; leaseExpiresAt: string }>(`${draftPath(siteId, mapId)}/takeover`, {
      method: "POST",
    }),
  discard: (siteId: string, mapId: string, fencing: number) =>
    call<DraftView>(draftPath(siteId, mapId), {
      method: "DELETE",
      body: JSON.stringify({ fencing }),
    }),
  reserveIds: (siteId: string, mapId: string, fencing: number, count: number) =>
    call<{ first: number; count: number }>(`${draftPath(siteId, mapId)}/ids`, {
      method: "POST",
      body: JSON.stringify({ fencing, count }),
    }),
  findings: (siteId: string, mapId: string) =>
    call<FindingsView>(`${draftPath(siteId, mapId)}/findings`),
  publish: (
    siteId: string,
    mapId: string,
    body: {
      fencing: number;
      revision: number;
      note?: string;
      acknowledged: string[];
      oldZoneIds?: string[];
    },
  ) =>
    callWithReasons<{ publishId: string; versionId: string }>(
      `${draftPath(siteId, mapId)}/publish`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  publishState: (siteId: string, publishId: string) =>
    call<PublishView>(`${base(siteId)}/map-publishes/${publishId}`),
  rollback: (siteId: string, number: number, fencing: number) =>
    call<DraftView>(`${base(siteId)}/map-versions/${number}/rollback`, {
      method: "POST",
      body: JSON.stringify({ fencing }),
    }),
  compare: (siteId: string, from: number, to: number) =>
    call<{ changes: Change[] }>(`${base(siteId)}/map-versions/${from}/compare/${to}`),
  /** F-15b: a version's POI placements. */
  pois: (siteId: string, number: number) =>
    call<{ items: VersionPoi[] }>(`${base(siteId)}/map-versions/${number}/pois`),
  /** F-15b: the sensor platform types aims can use (the tenant's kits, plus `ids`: `id@major`). */
  sensorPlatformTypes: (siteId: string, ids: string[] = []) =>
    call<{ items: SensorPlatformTypeView[] }>(
      `${base(siteId)}/sensor-platform-types${ids.length === 0 ? "" : `?ids=${encodeURIComponent(ids.join(","))}`}`,
    ),
  zones: (siteId: string, number: number) =>
    call<{ items: DocZone[] }>(`${base(siteId)}/map-versions/${number}/zones`),
  notes: (siteId: string, number: number) =>
    call<{ items: DocNote[] }>(`${base(siteId)}/map-versions/${number}/notes`),
  latestHandovers: (siteId: string) =>
    call<{ items: HandoverView[] }>(`${base(siteId)}/handovers/latest`),
  /** Gives a robot the version's file (design §9): the file's bytes and its download name. */
  async handover(
    siteId: string,
    number: number,
    robotId: string,
  ): Promise<{ blob: Blob; fileName: string }> {
    const response = await apiFetch(`${base(siteId)}/map-versions/${number}/handovers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ robotId }),
    });
    if (!response.ok) {
      let problem: {
        type?: string;
        request_id?: string;
        detail?: string;
        reasons?: { code: string; detail: string }[];
      } = {};
      try {
        problem = (await response.json()) as typeof problem;
      } catch {
        // keep the defaults
      }
      throw new Refused(
        response.status,
        problem.type?.split(":").pop() ?? "internal",
        problem.request_id,
        problem.detail,
        problem.reasons ?? [],
      );
    }
    const disposition = response.headers.get("content-disposition") ?? "";
    const fileName = /filename="([^"]+)"/.exec(disposition)?.[1] ?? `map-v${number}.json`;
    return { blob: await response.blob(), fileName };
  },
  /** The ground index's bytes, through its signed link (design §4). */
  async groundIndex(url: string): Promise<ArrayBuffer> {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`ground index: HTTP ${response.status}`);
    return response.arrayBuffer();
  },
};

/** One sentence per editor refusal (design §14), in plain words. */
export function editorRefusalText(err: unknown): string {
  const type = (err as { type?: string } | null)?.type;
  const detail = (err as { detail?: string } | null)?.detail;
  switch (type) {
    case "draft-taken-over":
      return "Someone took over this draft. Your last changes weren't saved; the draft opens read-only.";
    case "draft-revision-stale":
      return "The draft changed elsewhere. It was reloaded.";
    case "draft-publishing":
      return "The draft is being published. Edits wait until the publish ends.";
    case "draft-not-ready":
      return "This version's file is still being read in. Try again in a minute.";
    case "lease-required":
      return "Your hold on the draft lapsed. Take it again to keep editing.";
    case "map-changed":
      return "The map changed since this draft was opened. Discard the draft and edit the new version.";
    case "map-not-current":
      return "This map was replaced; it can't be edited or published.";
    case "findings-block":
      return detail ?? "Findings block publishing.";
    case "old-zones-unacknowledged":
      return detail ?? "Acknowledge the old map's zones before publishing.";
    case "ground-index-missing":
      return "The ground index isn't ready yet, so nodes placed here can't be checked. Try again in a few minutes.";
    case "handover-refused":
      return detail ?? "The map wasn't given to the robot.";
    case "draft-outdated-editor":
      return "This editor is older than the draft. Reload the page.";
    case "review-outdated":
      return "The draft changed since this review was read. The list is updated; check it again.";
    case "review-refused": {
      const reason = (err as { reasons?: { detail: string }[] } | null)?.reasons?.[0]?.detail;
      return reason ?? detail ?? "The robot's file can't be reviewed.";
    }
    case "forbidden":
      return detail ?? "You can't do that here.";
    default:
      return detail ?? "The map editor couldn't do that. Try again.";
  }
}

/** A robot review (design Technical Plan §10), compared with its base and the live draft. */
export interface ReviewView {
  id: string;
  robotId: string;
  baseVersion: number;
  baseSource: "stamp" | "handover" | "chosen";
  baseNote: string | null;
  draftRevision: number | null;
  changes: Change[];
  conflicts: {
    key: string;
    base: unknown;
    robot: unknown;
    draft: unknown;
    reason: "both_changed" | "deleted_but_connected" | "poi_node_deleted" | "poi_node_moved";
  }[];
  collisions: { draftOnly: number[]; published: number[] };
  outsideWindow: number[];
  noChange: boolean;
  state: "proposed" | "accepted" | "dismissed" | "superseded" | "expired";
}

/** The review routes (plan item 41); refusals keep their reasons (`review-refused`). */
export const reviewApi = {
  create: (
    siteId: string,
    robotId: string,
    graph: { fileName: string; fileBase64: string },
    baseVersion?: number,
  ) =>
    callWithReasons<{ id: string }>(`${base(siteId)}/robot-reviews`, {
      method: "POST",
      body: JSON.stringify({
        robotId,
        graph,
        ...(baseVersion === undefined ? {} : { baseVersion }),
      }),
    }),
  get: (siteId: string, reviewId: string) =>
    call<ReviewView>(`${base(siteId)}/robot-reviews/${reviewId}`),
  accept: (
    siteId: string,
    reviewId: string,
    body: {
      draftRevision: number | null;
      accept: string[];
      choices: Record<string, "robot" | "draft">;
    },
  ) =>
    callWithReasons<{ draftRevision: number; renumbered: Record<string, number> }>(
      `${base(siteId)}/robot-reviews/${reviewId}/accept`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  dismiss: (siteId: string, reviewId: string) =>
    call<{ state: "dismissed"; noChange: boolean }>(
      `${base(siteId)}/robot-reviews/${reviewId}/dismiss`,
      { method: "POST" },
    ),
};

/** The canvas outline key of a change key: an edge's settings outline the edge. */
export const outlineKey = (key: string): string =>
  key.startsWith("settings:") ? `edge:${key.slice("settings:".length)}` : key;
