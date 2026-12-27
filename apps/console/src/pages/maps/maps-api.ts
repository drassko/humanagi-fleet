/**
 * The F-13 map routes as the console calls them (design §2, §9, §10), and the
 * browser's part of an import: the point cloud's header check and its SHA-256,
 * computed incrementally in 8 MiB slices with @noble/hashes (WebCrypto has no
 * incremental digest, and the content security policy forbids WebAssembly),
 * the graph file in base64, and the signed upload with its progress.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  expectedPcdSize,
  PCD_HEADER_MAX_BYTES,
  readPcdHeader,
} from "@humanagi/shared/maps/pcd-header";
import { apiFetch } from "../../shell/api";
import { ApiError, call, refusalText as baseRefusal } from "../people-api";

export interface Finding {
  code: string;
  detail: string;
  nodes?: number[];
}

export interface UploadLink {
  url: string;
  method: "PUT";
  headers: Record<string, string>;
}

export type ImportStateName =
  "awaiting_upload" | "verifying" | "committed" | "failed" | "cancelled" | "expired";

export interface CreatedImport {
  importId: string;
  state: ImportStateName;
  upload: UploadLink | null;
  warnings: Finding[];
}

export interface ImportState {
  importId: string;
  state: ImportStateName;
  failureReason: string | null;
  failureDetail: unknown;
  versionNumber: number | null;
}

export interface MapVersionSummary {
  number: number;
  /** F-15a adds `published`. */
  origin: "import" | "made_current" | "published";
  /** "Made current again from version N" on a version made current again. */
  note: string | null;
  createdAt: string;
  createdBy: string;
}

export interface SiteMap {
  id: string;
  robotMapId: string | null;
  robotGraphId: string | null;
  replacedBy: string | null;
  currentVersion: number | null;
  versions: MapVersionSummary[];
}

/** F-14a: from `currentFrom` on, version `number` of Map `mapId` was the site's current version. */
export interface MapPeriodRow {
  number: number;
  mapId: string;
  currentFrom: string;
}

export interface MapList {
  currentMapId: string | null;
  /** F-14a: the site's current periods, oldest first; absent from an api before F-14a. */
  periods?: MapPeriodRow[];
  maps: SiteMap[];
}

/** F-14a: why a robot is not drawn on the Map (Technical Plan §8). */
export type NotOnMapReason =
  | "no_position_at_site"
  | "before_first_map"
  | "not_localized"
  | "gps"
  | "replaced_map"
  | "unknown_version";

/** F-14a: a robot's newest position at the site, placed on the Map asked for. */
export interface LatestPosition {
  at: string;
  frame: "map" | "geo" | "unknown";
  x: number | null;
  y: number | null;
  heading: number | null;
  confidence: number | null;
  mapVersion: number;
  basis: "reported" | "assumed" | null;
  onMap: boolean;
  reason?: Exclude<NotOnMapReason, "no_position_at_site">;
  reasonMapId?: string;
}

export interface RobotPositions {
  robotId: string;
  topSpeedMps: number | null;
  latest: LatestPosition | null;
  /** The last hour on the Map: t in seconds after `from`, x and y in m, h in rad. */
  points: { t: number[]; x: number[]; y: number[]; h: (number | null)[] };
}

/** F-14a: the positions read, merged across its requests of at most 50 robots. */
export interface Positions {
  serverTime: string;
  from: string;
  robots: RobotPositions[];
}

/** F-14a: F-13's route graph of a version, as the live map draws it. */
export interface RouteGraph {
  /** `name`: the robot's node name, null when the graph gives none (F-14b labels them). */
  nodes: { id: number; x: number; y: number; name?: string | null; dock?: boolean }[];
  edges: { a: number; b: number; blind: boolean }[];
}

export interface MapGrid {
  state: "pending" | "ready" | "failed";
  warnings: Finding[];
  url: string | null;
  /** F-15a: the ground index's signed link, or null while the grid has none (absent before F-15a). */
  groundUrl?: string | null;
  width: number | null;
  height: number | null;
  resolutionM: number | null;
  originX: number | null;
  originY: number | null;
}

export interface MapVersion {
  number: number;
  mapId: string;
  origin: "import" | "made_current" | "published";
  madeCurrentFrom: number | null;
  graphHeader: {
    graphId: string | null;
    graphName: string | null;
    mapId: string | null;
    mapName: string | null;
    nextNodeId: number | null;
  };
  warnings: Finding[];
  /** F-15a: the findings recorded at publish (grid warnings, acknowledged inherited findings); null for imports. */
  findings?: { rule: string; id: string; severity: string; detail: string }[] | null;
  base: { fileName: string; size: number; sha256: string; points: number };
  grid: MapGrid | null;
  nodeCount: number;
  edgeCount: number;
  /** F-15b: the version's POIs (absent from servers before F-15b). */
  poiCount?: number;
  blindEdges: { a: number; b: number }[];
  speedEdges: { a: number; b: number; speed: number }[];
}

export interface ImportBody {
  pcd: { fileName: string; size: number; sha256: string; points: number };
  graph: { fileName: string; fileBase64: string };
}

/** A refused import (`map-import-refused`): every reason found, with its sentence. */
export class ImportRefused extends ApiError {
  constructor(
    requestId: string | undefined,
    readonly reasons: Finding[],
  ) {
    super(422, "map-import-refused", requestId, undefined);
  }
}

/** A file the browser refuses before anything is sent (the header check, §2 step 1). */
export class FileRefused extends Error {
  override name = "FileRefused";
  constructor(
    readonly file: "pcd" | "graph",
    message: string,
  ) {
    super(message);
  }
}

/** How much of a file the browser reads at a time while hashing it. */
export const HASH_SLICE_BYTES = 8 * 1024 * 1024;
/** The largest graph file api accepts (decoded), as MAX_GRAPH_FILE_BYTES. */
export const MAX_GRAPH_BYTES = 4 * 1024 * 1024;
const PCD_NAME = /^[A-Za-z0-9._-]{1,128}\.pcd$/;
const GRAPH_NAME = /^[A-Za-z0-9._-]{1,128}\.json$/;

const base = (siteId: string) => `/v1/sites/${siteId}`;
const POLL_MS = 2000;
export { POLL_MS as IMPORT_POLL_MS };

async function startImport(
  siteId: string,
  body: ImportBody,
  remapConfirmed: {
    mapId: string;
    zones: number;
    docks: number;
    notes: number;
    pois?: number;
  } | null = null,
): Promise<CreatedImport> {
  const response = await apiFetch(`${base(siteId)}/map-imports`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(remapConfirmed === null ? body : { ...body, remapConfirmed }),
  });
  if (response.ok) return (await response.json()) as CreatedImport;
  let problem: { type?: string; request_id?: string; detail?: string; reasons?: Finding[] } = {};
  try {
    problem = (await response.json()) as typeof problem;
  } catch {
    // Not a problem body: keep the defaults.
  }
  const type = problem.type?.split(":").pop() ?? "internal";
  if (type === "map-import-refused")
    throw new ImportRefused(problem.request_id, problem.reasons ?? []);
  throw new ApiError(response.status, type, problem.request_id, problem.detail);
}

/** PUTs the point cloud with its signed link; `onProgress` gets the share sent (0–1). */
export function uploadCloud(
  link: UploadLink,
  file: Blob,
  onProgress: (share: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(link.method, link.url);
    for (const [name, value] of Object.entries(link.headers)) {
      if (name.toLowerCase() !== "content-length") xhr.setRequestHeader(name, value);
    }
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress(event.loaded / event.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(1);
        resolve();
      } else {
        reject(new ApiError(xhr.status, "upload-failed", undefined, undefined));
      }
    };
    xhr.onerror = () => reject(new ApiError(0, "upload-failed", undefined, undefined));
    xhr.send(file);
  });
}

/** The SHA-256 of a file (hex), read in 8 MiB slices; `onProgress` gets the share read. */
export async function hashFile(
  file: Blob,
  onProgress: (share: number) => void = () => undefined,
): Promise<string> {
  const hash = sha256.create();
  for (let offset = 0; offset < file.size; offset += HASH_SLICE_BYTES) {
    const slice = await file.slice(offset, offset + HASH_SLICE_BYTES).arrayBuffer();
    hash.update(new Uint8Array(slice));
    onProgress(Math.min(1, (offset + slice.byteLength) / file.size));
  }
  if (file.size === 0) onProgress(1);
  return bytesToHex(hash.digest());
}

/** F-15a P5: a robot's graph file for a review (design §10), with the import's name check. */
export async function prepareGraph(graph: File): Promise<{ fileName: string; fileBase64: string }> {
  if (!GRAPH_NAME.test(graph.name)) {
    throw new FileRefused(
      "graph",
      "The file name must end in .json and use letters, digits, dots, dashes or underscores.",
    );
  }
  return {
    fileName: graph.name,
    fileBase64: toBase64(new Uint8Array(await graph.arrayBuffer())),
  };
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

/**
 * The import request for two chosen files (§2 step 1): refuses anything but a
 * PCD v0.7 binary x y z float cloud of the size its header promises, and a
 * graph file over 4 MiB or with a name the platform doesn't accept.
 */
export async function prepareImport(
  pcd: File,
  graph: File,
  onHashProgress: (share: number) => void = () => undefined,
): Promise<ImportBody> {
  if (!PCD_NAME.test(pcd.name)) {
    throw new FileRefused(
      "pcd",
      "The file name must end in .pcd and use letters, digits, dots, dashes or underscores.",
    );
  }
  if (!GRAPH_NAME.test(graph.name)) {
    throw new FileRefused(
      "graph",
      "The file name must end in .json and use letters, digits, dots, dashes or underscores.",
    );
  }
  const head = new Uint8Array(await pcd.slice(0, PCD_HEADER_MAX_BYTES).arrayBuffer());
  const header = readPcdHeader(head);
  if (!header.ok)
    throw new FileRefused("pcd", `This is not a PCD v0.7 binary x y z file: ${header.reason}.`);
  if (expectedPcdSize(header.header) !== pcd.size) {
    throw new FileRefused(
      "pcd",
      "The file is not as long as its header says; it may be cut short.",
    );
  }
  if (graph.size > MAX_GRAPH_BYTES) {
    throw new FileRefused("graph", "The graph file is larger than 4 MiB.");
  }
  const graphBytes = new Uint8Array(await graph.arrayBuffer());
  const sha = await hashFile(pcd, onHashProgress);
  return {
    pcd: { fileName: pcd.name, size: pcd.size, sha256: sha, points: header.header.points },
    graph: { fileName: graph.name, fileBase64: toBase64(graphBytes) },
  };
}

/** The most robots one positions read names (the api's limit). */
export const POSITIONS_BATCH = 50;

/**
 * F-14a: the positions read for any number of robots, in requests of 50 in
 * parallel (no fixed robot limit per site, NFR-05). The times of the first
 * answer are kept; every answer's points count from its own `from`, so the
 * points are moved onto the first one's.
 */
async function positions(siteId: string, mapId: string, robots: string[]): Promise<Positions> {
  const batches: string[][] = [];
  for (let i = 0; i < robots.length; i += POSITIONS_BATCH) {
    batches.push(robots.slice(i, i + POSITIONS_BATCH));
  }
  const answers = await Promise.all(
    batches.map((b) =>
      call<Positions>(`${base(siteId)}/live-map/positions?mapId=${mapId}&robots=${b.join(",")}`),
    ),
  );
  const first = answers[0];
  if (first === undefined) {
    const now = new Date();
    return {
      serverTime: now.toISOString(),
      from: new Date(now.getTime() - 3_600_000).toISOString(),
      robots: [],
    };
  }
  const from = Date.parse(first.from);
  return {
    serverTime: first.serverTime,
    from: first.from,
    robots: answers.flatMap((a) => {
      const shift = Math.round((Date.parse(a.from) - from) / 1000);
      return shift === 0
        ? a.robots
        : a.robots.map((r) => ({
            ...r,
            points: { ...r.points, t: r.points.t.map((t) => t + shift) },
          }));
    }),
  };
}

/** F-14b: the history read (Technical Plan §2); times inside a robot are seconds after `from`. */
export interface History {
  from: string;
  to: string;
  bucketSeconds: number;
  maps: { mapId: string; name: string }[];
  periods: { mapId: string; versionNumber: number; currentFrom: string }[];
  eventTypes: string[];
  strings: string[];
  robots: HistoryRobot[];
}

export type HistoryFrame = "map" | "geo" | "unknown";

export interface HistoryRobot {
  robotId: string;
  topSpeedMps: number | null;
  points: { t: number[]; x: (number | null)[]; y: (number | null)[]; h: (number | null)[] };
  placement: {
    first: number;
    last: number;
    frame: HistoryFrame;
    map: number | null;
    basis: "reported" | "assumed" | null;
    reason: "unknown_version" | "before_first_map" | null;
  }[];
  stops: {
    from: number;
    to: number;
    x: number;
    y: number;
    map: number;
    openStart: boolean;
    openEnd: boolean;
  }[];
  gaps: { from: number; to: number; kind: "no_position" | "not_localized" | "off_frame" }[];
  states: {
    from: number;
    to: number;
    kind: "state" | "unknown" | "offline" | "other_site";
    activity?: string | null;
    paused?: boolean;
    error?: { reason: string | null; message: string | null };
    runId?: string | null;
    missionName?: string | null;
  }[];
  events: {
    t: number[];
    type: number[];
    node: (number | null)[];
    nodeName: (number | null)[];
    reason: (number | null)[];
    runId: (number | null)[];
    previousBoot: boolean[];
  };
  eventGaps: { from: number; to: number }[];
  commands: {
    at: number;
    verb: string;
    state: string;
    answeredAt: number | null;
    rejectReason: string | null;
  }[];
}

/** F-14b: the moment read (Technical Plan §3). */
export interface HistoryAt {
  t: string;
  robots: {
    robotId: string;
    at: string | null;
    ageSeconds: number | null;
    frame: HistoryFrame | null;
    x: number | null;
    y: number | null;
    h: number | null;
    mapId: string | null;
    basis: "reported" | "assumed" | null;
    reason: "unknown_version" | "before_first_map" | null;
  }[];
}

export const mapsApi = {
  /** `part` "events" is the second read (F14b-R4's fallback): events, event gaps and commands only. */
  history: (
    siteId: string,
    from: string,
    to: string,
    robots: readonly string[],
    signal?: AbortSignal,
    part: "main" | "events" = "main",
  ) =>
    call<History>(
      `${base(siteId)}/${part === "events" ? "history/events" : "history"}?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&robots=${robots.join(",")}`,
      signal === undefined ? {} : { signal },
    ),
  historyAt: (siteId: string, t: string, robots: readonly string[]) =>
    call<HistoryAt>(
      `${base(siteId)}/history/at?t=${encodeURIComponent(t)}&robots=${robots.join(",")}`,
    ),
  positions,
  graph: (siteId: string, number: number) =>
    call<RouteGraph>(`${base(siteId)}/map-versions/${number}/graph`),
  startImport,
  markUploaded: (siteId: string, importId: string) =>
    call<{ importId: string; state: ImportStateName }>(
      `${base(siteId)}/map-imports/${importId}/uploaded`,
      { method: "POST" },
    ),
  cancelImport: (siteId: string, importId: string) =>
    call<undefined>(`${base(siteId)}/map-imports/${importId}`, { method: "DELETE" }),
  importState: (siteId: string, importId: string) =>
    call<ImportState>(`${base(siteId)}/map-imports/${importId}`),
  listMaps: (siteId: string) => call<MapList>(`${base(siteId)}/maps`),
  versionDetail: (siteId: string, number: number) =>
    call<MapVersion>(`${base(siteId)}/map-versions/${number}`),
  exportGraph: (siteId: string, number: number) =>
    call<{ url: string }>(`${base(siteId)}/map-versions/${number}/export/graph`),
  exportCloud: (siteId: string, number: number) =>
    call<{ url: string }>(`${base(siteId)}/map-versions/${number}/export/cloud`, {
      method: "POST",
    }),
};

/** One sentence per refusal or failure reason (§3), in plain words. */
const REASON_TEXT: Record<string, string> = {
  graph_invalid: "The graph file is not a pose graph the robot can read.",
  duplicate_node_id: "Two nodes in the graph have the same id.",
  bad_neighbour: "A node lists a neighbour that doesn't exist, or that doesn't list it back.",
  graph_too_large: "The graph has more than 10,000 nodes, 50,000 edges or 4 MiB.",
  pcd_too_large: "The point cloud is larger than this installation accepts.",
  map_on_other_site: "The graph's map belongs to another site.",
  replaced_map:
    "This point cloud belongs to a map that was replaced. Making an older map current again isn't supported yet.",
  // F-15a: the editor's import checks (design §12) and the publish's reasons (§8).
  map_changed: "The site's map changed while this was running. Start again.",
  edits_present:
    "This point cloud is the current map's, and the map has published edits. A robot's changed graph is reviewed, not imported.",
  use_robot_review:
    "This point cloud is the current map's. A robot's changed graph is reviewed onto the draft: use Robot graph only.",
  foreign_stamp:
    "The robot's file was made from another map, or one that was replaced. Give the robot the current map first.",
  base_required: "Choose the version the robot's file was copied from.",
  robot_not_at_site: "The robot isn't at this site.",
  remap_unconfirmed:
    "This point cloud replaces the current map, whose zones, notes, docks or POIs stay behind. Confirm what stays behind.",
  remap_counts_changed:
    "The current map's zones, notes, docks or POIs changed since you confirmed them. Check again.",
  poi_other_site: "A POI in this draft belongs to another site's map. Make it a new POI here.",
  map_not_current: "The map was replaced while this was running.",
  no_ground:
    "A node placed on the platform has no ground in the scan. Move it onto scanned ground.",
  ground_index_missing: "The map's ground index isn't ready yet. Try again in a few minutes.",
  read_back_mismatch: "The stored graph file didn't read back as written. Try again.",
  map_id_conflict: "The point cloud is the current map's, but the graph names a different map.",
  second_graph: "The current map already has a different graph. A map has one graph.",
  upload_mismatch: "The stored point cloud doesn't match the file you chose. Upload it again.",
  pcd_invalid: "The point cloud is not a PCD v0.7 binary x y z file, or it is damaged.",
  frame_mismatch: "The graph's nodes don't lie on the point cloud: they are in another map frame.",
  processing_error:
    "The import could not be processed. Try again; if it fails again, contact support.",
  expired: "The upload was not finished in time. Start the import again.",
};

export function reasonText(code: string, detail?: string): string {
  return REASON_TEXT[code] ?? detail ?? code;
}

/** One sentence for a refused map action. */
export function mapsRefusalText(err: unknown): string {
  const type = (err as { type?: string } | null)?.type;
  const detail = (err as { detail?: string } | null)?.detail;
  switch (type) {
    case "import-in-progress":
      return `Another import of this site is in progress. ${detail ?? ""}`.trim();
    case "already-current":
      return "This version is already the site's current version.";
    case "service-unavailable":
      return "Object storage is not set up on this installation. Ask the platform operator.";
    case "upload-failed":
      return "The point cloud could not be uploaded. Check the connection and try again.";
    default:
      return baseRefusal(err);
  }
}

/**
 * "Map 1", "Map 2", … in the order the site's Maps were created, which is the
 * order of their first version numbers (numbers count per site and only grow).
 * F-14a: moved here from MapsPage, for the live map's labels.
 */
export function mapLabels(maps: SiteMap[]): Map<string, string> {
  const first = (m: SiteMap) => Math.min(...m.versions.map((v) => v.number));
  return new Map(
    [...maps].sort((a, b) => first(a) - first(b)).map((m, i) => [m.id, `Map ${i + 1}`]),
  );
}
