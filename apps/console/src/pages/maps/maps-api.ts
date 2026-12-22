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
  origin: "import" | "made_current";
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

export interface MapList {
  currentMapId: string | null;
  maps: SiteMap[];
}

export interface MapGrid {
  state: "pending" | "ready" | "failed";
  warnings: Finding[];
  url: string | null;
  width: number | null;
  height: number | null;
  resolutionM: number | null;
  originX: number | null;
  originY: number | null;
}

export interface MapVersion {
  number: number;
  mapId: string;
  origin: "import" | "made_current";
  madeCurrentFrom: number | null;
  graphHeader: {
    graphId: string | null;
    graphName: string | null;
    mapId: string | null;
    mapName: string | null;
    nextNodeId: number | null;
  };
  warnings: Finding[];
  base: { fileName: string; size: number; sha256: string; points: number };
  grid: MapGrid | null;
  nodeCount: number;
  edgeCount: number;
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

async function startImport(siteId: string, body: ImportBody): Promise<CreatedImport> {
  const response = await apiFetch(`${base(siteId)}/map-imports`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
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

export const mapsApi = {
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
  makeCurrent: (siteId: string, number: number) =>
    call<{ number: number }>(`${base(siteId)}/map-versions/${number}/make-current`, {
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
  replaced_map: "This map was replaced by a newer one. Make that map current first.",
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
