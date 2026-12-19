// The robot's run manifest (F-12, docs/designs/F-12-upload-integrity.md §2,
// §11): append-only, so every manifest a run sends holds every entry of the
// ones before it. Each manifest is a file on Ingest.Upload named
// "manifest." + the first 16 hex characters of its own SHA-256, and the newest
// unsent one goes before any file it lists. Dev and CI only.
import { createHash } from "node:crypto";
import {
  MANIFEST_FILE_PREFIX,
  RUN_MANIFEST_SCHEMA,
  validateManifest,
  type Entry,
  type FileEntry,
  type FileId,
  type RunManifest,
  type SkippedEntry,
} from "@humanagi/shared/manifest";

/** One manifest as it goes on the wire. */
export interface ManifestFile {
  fileId: string;
  bytes: Uint8Array;
  /** The file IDs of the data files it lists. */
  lists: FileId[];
  final: boolean;
}

/** The file_id of a manifest: its prefix and the first 16 hex characters of its SHA-256. */
export function manifestFileId(bytes: Uint8Array): string {
  return MANIFEST_FILE_PREFIX + createHash("sha256").update(bytes).digest("hex").slice(0, 16);
}

/** One run's manifest, built up entry by entry. */
export class ManifestBuilder {
  private readonly entries: Entry[] = [];
  private readonly files = new Set<FileId>();
  private readonly lostFiles = new Set<FileId>();
  private readonly skips = new Set<string>();
  private final = false;
  /** The newest manifest the platform answered VERIFIED, by file_id. */
  private accepted: ManifestFile | undefined;
  private readonly acceptedFiles = new Set<FileId>();
  /** Set when the platform says it lacks something an accepted manifest named. */
  private resend = false;

  constructor(readonly runId: string) {}

  /** Checks one new entry on its own, so a bad entry is refused when it is added. */
  private check(entry: Entry): void {
    const checked = validateManifest({
      schema: RUN_MANIFEST_SCHEMA,
      run_id: this.runId,
      final: false,
      entries: [entry],
    });
    if (!checked.ok) {
      throw new Error(
        `invalid entry at ${checked.pointer.replace(/^\/entries\/0/, "")}: ${checked.message}`,
      );
    }
  }

  get isFinal(): boolean {
    return this.final;
  }

  /** Lists a data file. */
  addFile(entry: Omit<FileEntry, "kind">): void {
    this.open();
    if (this.files.has(entry.file_id)) throw new Error(`file ${entry.file_id} is already listed`);
    const full: Entry = { kind: "file", ...entry };
    this.check(full);
    this.files.add(entry.file_id);
    this.entries.push(full);
  }

  /**
   * Declares a listed file lost. Only a file listed in a manifest the platform
   * has accepted, and not verified, may be declared lost (§2, row 2).
   */
  addLost(fileId: FileId, reason: string): void {
    this.open();
    if (!this.acceptedFiles.has(fileId)) {
      throw new Error(`file ${fileId} is not listed in an accepted manifest`);
    }
    if (this.lostFiles.has(fileId)) return;
    const full: Entry = { kind: "lost", file_id: fileId, reason };
    this.check(full);
    this.lostFiles.add(fileId);
    this.entries.push(full);
  }

  /** Records a skipped capture. */
  addSkip(entry: Omit<SkippedEntry, "kind">): void {
    this.open();
    if (this.skips.has(entry.skip_id)) throw new Error(`skip ${entry.skip_id} is already listed`);
    const full: Entry = { kind: "skipped", ...entry };
    this.check(full);
    this.skips.add(entry.skip_id);
    this.entries.push(full);
  }

  /** Marks the run final: nothing may be added after it. */
  finish(): void {
    this.final = true;
  }

  /** Whether a data file may be uploaded: an accepted manifest lists it. */
  isAccepted(fileId: FileId): boolean {
    return this.acceptedFiles.has(fileId);
  }

  isLost(fileId: FileId): boolean {
    return this.lostFiles.has(fileId);
  }

  /**
   * The manifest to send next, or undefined when the newest one was accepted.
   * Its bytes are the whole manifest so far, validated before they leave.
   */
  pending(): ManifestFile | undefined {
    const manifest: RunManifest = {
      schema: RUN_MANIFEST_SCHEMA,
      run_id: this.runId,
      final: this.final,
      entries: [...this.entries],
    };
    if (manifest.entries.length === 0) return undefined;
    const bytes = new TextEncoder().encode(JSON.stringify(manifest));
    const fileId = manifestFileId(bytes);
    if (this.accepted?.fileId === fileId && !this.resend) return undefined;
    const checked = validateManifest(manifest);
    if (!checked.ok) {
      throw new Error(`the run's manifest is invalid at ${checked.pointer}: ${checked.message}`);
    }
    return {
      fileId,
      bytes,
      lists: manifest.entries.flatMap((e) => (e.kind === "file" ? [e.file_id] : [])),
      final: this.final,
    };
  }

  /** The platform answered VERIFIED for this manifest. */
  markAccepted(file: ManifestFile): void {
    this.accepted = file;
    this.resend = false;
    for (const id of file.lists) this.acceptedFiles.add(id);
  }

  /** Sends the newest manifest again (NOT_LISTED or UNKNOWN_RUN for a listed file). */
  resendNewest(): void {
    this.resend = true;
  }

  private open(): void {
    if (this.final) throw new Error(`run ${this.runId} is final`);
  }
}
