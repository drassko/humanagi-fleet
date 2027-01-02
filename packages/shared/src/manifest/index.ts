/**
 * The run manifest (F-12, docs/designs/F-12-upload-integrity.md §2): its
 * schema, the checks a schema cannot express, and the append-only comparison
 * that `ingest` and the simulator share. Pure: no I/O.
 */
import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";
import { canonicalJson } from "../canonical-json.js";
import manifestSchema from "./run-manifest.schema.json" with { type: "json" };

export const RUN_MANIFEST_SCHEMA = "humanagi.run-manifest.v1";
/** The reserved file_id prefix of a manifest on Ingest.Upload. */
export const MANIFEST_FILE_PREFIX = "manifest.";
/** RD10: the one primary limit, checked by `compareManifest` (row 3). */
export const MAX_FILE_ENTRIES_PER_RUN = 1000;
/** RD8: serialized `metadata` per file entry, in bytes. */
export const MAX_METADATA_BYTES = 2048;
/** A manifest file's size limit, in bytes; it follows from the two limits above. */
export const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

export type FileId = string;
export type SkipId = string;

export type MapPose = {
  frame: "map";
  x: number;
  y: number;
  heading: number;
  map_version: number;
  confidence: number;
};
export type GeoPose = { frame: "geo"; lat: number; lon: number; heading: number; accuracy: number };

export interface FileEntry {
  kind: "file";
  file_id: FileId;
  slot: string;
  output: string;
  /**
   * Where the capture was taken (F-15b TP §7): `poi:<uuid>` (a platform POI, what F-18's
   * missions write), `node:<n>` or `node:<graph_id>:<n>` (a route node; the graph id is
   * everything before the last colon), or any other text as a label (today's node names).
   */
  poi: string | null;
  task: string | null;
  captured_at: string;
  pose: MapPose | GeoPose | null;
  size: number;
  sha256: string;
  metadata: Record<string, unknown>;
}

export interface LostEntry {
  kind: "lost";
  file_id: FileId;
  reason: string;
}

export interface SkippedEntry {
  kind: "skipped";
  skip_id: SkipId;
  poi: string | null;
  task: string | null;
  slot: string | null;
  reason: string;
}

export type Entry = FileEntry | LostEntry | SkippedEntry;

export interface RunManifest {
  schema: typeof RUN_MANIFEST_SCHEMA;
  run_id: string;
  final: boolean;
  entries: Entry[];
}

export type ManifestValidation =
  { ok: true; manifest: RunManifest } | { ok: false; pointer: string; message: string };

const ajv = new Ajv2020({ allErrors: false, strict: true, allowUnionTypes: true });
const validateSchema = ajv.compile<RunManifest>(manifestSchema);

function firstError(errors: ErrorObject[] | null | undefined): {
  pointer: string;
  message: string;
} {
  const error = errors?.[0];
  return { pointer: error?.instancePath ?? "", message: error?.message ?? "invalid" };
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** The schema, then the checks it cannot express: metadata size and unique identities. */
export function validateManifest(json: unknown): ManifestValidation {
  if (!validateSchema(json)) return { ok: false, ...firstError(validateSchema.errors) };
  const manifest = json;
  const files = new Set<string>();
  const lost = new Set<string>();
  const skips = new Set<string>();
  for (const [i, entry] of manifest.entries.entries()) {
    const pointer = `/entries/${i}`;
    if (entry.kind === "file") {
      if (utf8Bytes(JSON.stringify(entry.metadata)) > MAX_METADATA_BYTES) {
        return { ok: false, pointer: `${pointer}/metadata`, message: "metadata over 2 KiB" };
      }
      if (files.has(entry.file_id)) {
        return { ok: false, pointer: `${pointer}/file_id`, message: "file_id listed twice" };
      }
      files.add(entry.file_id);
    } else if (entry.kind === "lost") {
      if (lost.has(entry.file_id)) {
        return { ok: false, pointer: `${pointer}/file_id`, message: "file_id declared lost twice" };
      }
      lost.add(entry.file_id);
    } else {
      if (skips.has(entry.skip_id)) {
        return { ok: false, pointer: `${pointer}/skip_id`, message: "skip_id listed twice" };
      }
      skips.add(entry.skip_id);
    }
  }
  return { ok: true, manifest };
}

/** What the platform holds for a run, as `compareManifest` needs it. */
export interface StoredEntries {
  final: boolean;
  files: ReadonlyMap<FileId, { entry: FileEntry; state: "listed" | "verified" | "lost" }>;
  lost: ReadonlyMap<FileId, LostEntry>;
  skips: ReadonlyMap<SkipId, SkippedEntry>;
}

export const NO_ENTRIES: StoredEntries = {
  final: false,
  files: new Map(),
  lost: new Map(),
  skips: new Map(),
};

/** The result of comparing a manifest with what is stored, in §2's row order. */
export type ManifestOutcome =
  | { kind: "duplicate" }
  | { kind: "conflict"; identity: string; why: string }
  | { kind: "too_large" }
  | {
      kind: "append";
      files: FileEntry[];
      lost: LostEntry[];
      skips: SkippedEntry[];
      final: boolean;
    };

function same(a: Entry, b: Entry): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

function identity(entry: Entry): string {
  if (entry.kind === "skipped") return `skipped:${entry.skip_id}`;
  return `${entry.kind}:${entry.file_id}`;
}

function storedOf(stored: StoredEntries, entry: Entry): Entry | undefined {
  if (entry.kind === "file") return stored.files.get(entry.file_id)?.entry;
  if (entry.kind === "lost") return stored.lost.get(entry.file_id);
  return stored.skips.get(entry.skip_id);
}

function storedCount(stored: StoredEntries): number {
  return stored.files.size + stored.lost.size + stored.skips.size;
}

/**
 * Compares a validated manifest with the run's stored entries (§2):
 * 1 duplicate (every entry already stored, `final` no newer) → VERIFIED, nothing stored;
 * 2 conflict → MANIFEST_CONFLICT; 3 over the run limit → TOO_LARGE;
 * 5 append (every stored entry, plus new entries or `final`).
 * Row 4 (SENSOR_NOT_ATTACHED) needs the database and is decided by the caller.
 */
export function compareManifest(stored: StoredEntries, incoming: RunManifest): ManifestOutcome {
  const fresh: Entry[] = [];
  let carried = 0;
  for (const entry of incoming.entries) {
    const known = storedOf(stored, entry);
    if (known === undefined) {
      fresh.push(entry);
    } else if (same(known, entry)) {
      carried += 1;
    } else {
      return { kind: "conflict", identity: identity(entry), why: "changes a stored entry" };
    }
  }

  const finalIsNew = incoming.final && !stored.final;
  if (fresh.length === 0 && !finalIsNew) return { kind: "duplicate" };

  if (stored.final) {
    return { kind: "conflict", identity: identity(fresh[0] as Entry), why: "adds after final" };
  }
  if (carried < storedCount(stored)) {
    const present = new Set(incoming.entries.map(identity));
    const omitted = [...stored.files.values()]
      .map((f) => f.entry as Entry)
      .concat([...stored.lost.values()], [...stored.skips.values()])
      .find((e) => !present.has(identity(e)));
    return {
      kind: "conflict",
      identity: omitted ? identity(omitted) : "",
      why: "omits a stored entry",
    };
  }
  for (const entry of fresh) {
    if (entry.kind !== "lost") continue;
    // A lost entry may only name a file listed in an earlier accepted manifest.
    const file = stored.files.get(entry.file_id);
    if (file === undefined) {
      return {
        kind: "conflict",
        identity: identity(entry),
        why: "names a file not listed earlier",
      };
    }
    if (file.state === "verified") {
      return { kind: "conflict", identity: identity(entry), why: "names a verified file" };
    }
  }

  const newFiles = fresh.filter((e): e is FileEntry => e.kind === "file");
  if (stored.files.size + newFiles.length > MAX_FILE_ENTRIES_PER_RUN) return { kind: "too_large" };

  return {
    kind: "append",
    files: newFiles,
    lost: fresh.filter((e): e is LostEntry => e.kind === "lost"),
    skips: fresh.filter((e): e is SkippedEntry => e.kind === "skipped"),
    final: incoming.final,
  };
}
export { parsePoiRef, resolvePoiRef, type PoiRef, type RefStop } from "./poi-ref.js";
