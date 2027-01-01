/**
 * One Ingest.Upload stream (F-12 §4): the first chunk's checks (§4.1), each
 * chunk (§4.2), the last chunk of a data file (§4.3), a file already verified
 * (§4.4); manifests finish in manifest.ts (§4.5). The database and object
 * storage are injected.
 *
 * RECEIVED is sent only after the staging object is written and its row
 * committed. Every write that belongs to the stream is guarded by its stream
 * token: a guarded write that touches no row means a newer stream took the
 * file, and this one is closed with ABORTED without deleting anything.
 */
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { status } from "@grpc/grpc-js";
import { ChunkRejectReason, ChunkState, type Chunk, type ChunkAck } from "@humanagi/proto";
import {
  acceptManifest,
  commitCaptureFile,
  deliveryFileOpen,
  openUpload,
  type DeliveryFileLookup,
  recordChunk,
  recordRefusal,
  resetUpload,
  stagingPrefix,
  storedChunks,
  type CoreDb,
  type ManifestResult,
  type OpenedUpload,
  type RecordedReason,
  type Scope,
  type UploadCapture,
} from "@humanagi/db";
import type { LiveBus } from "@humanagi/shared/live";
import type { Logger } from "@humanagi/shared";
import { MANIFEST_FILE_PREFIX, MAX_MANIFEST_BYTES } from "@humanagi/shared/manifest";
import type { FaultPoint } from "./fault.js";
import { finishManifest } from "./manifest.js";
import type { Stats } from "./stats.js";
import type { Storage } from "./storage.js";

/** The largest chunk (§4.2). */
export const MAX_CHUNK_BYTES = 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const R = ChunkRejectReason;

/** The database entry points a stream uses (packages/db/src/ingest.ts), bound to one database. */
export interface IngestDb {
  /** F-18a: an offered file's bytes, for Ingest.Fetch. */
  deliveryFileOpen(
    s: Scope,
    a: { deliveryId: string; sha256: Buffer },
  ): Promise<DeliveryFileLookup>;
  openUpload(
    s: Scope,
    a: { robotRunId: string; fileId: string; kind: "manifest" | "capture"; streamId: string },
  ): Promise<OpenedUpload>;
  recordChunk(
    s: Scope,
    a: { uploadId: string; streamId: string; index: number; sha256: Buffer; size: number },
  ): Promise<"recorded" | "superseded">;
  storedChunks(
    s: Scope,
    uploadId: string,
  ): Promise<{ index: number; sha256: Buffer; size: number }[]>;
  resetUpload(s: Scope, a: { uploadId: string; streamId: string }): Promise<"reset" | "superseded">;
  commitCaptureFile(
    s: Scope,
    a: { uploadId: string; streamId: string; captureId: string },
  ): Promise<"verified" | "superseded" | "lost">;
  recordRefusal(
    s: Scope,
    a: { robotRunId: string; fileId: string; reason: RecordedReason; runId: string | null },
  ): Promise<void>;
  acceptManifest(s: Scope, a: Parameters<typeof acceptManifest>[3]): Promise<ManifestResult>;
}

export function bindIngestDb(core: CoreDb, live: LiveBus): IngestDb {
  return {
    deliveryFileOpen: (s, a) => deliveryFileOpen(core, s, a),
    openUpload: (s, a) => openUpload(core, s, a),
    recordChunk: (s, a) => recordChunk(core, s, a),
    storedChunks: (s, id) => storedChunks(core, s, id),
    resetUpload: (s, a) => resetUpload(core, s, a),
    commitCaptureFile: (s, a) => commitCaptureFile(core, live, s, a),
    recordRefusal: (s, a) => recordRefusal(core, live, s, a),
    acceptManifest: (s, a) => acceptManifest(core, live, s, a),
  };
}

export interface StreamDeps {
  db: IngestDb;
  storage: Storage;
  stats: Stats;
  log: Logger;
  maxFileBytes: number;
  /** A test hook (fault.ts); a no-op in installs. */
  fault: (point: FaultPoint) => void;
}

/** How a stream ends, for the server and the logs. */
export type StreamEnd =
  { kind: "done" } | { kind: "superseded" } | { kind: "error"; code: status; details: string };

export interface StreamIo {
  send(ack: ChunkAck): void;
  /** Ends the stream: OK for "done", the code otherwise. */
  end(how: StreamEnd): void;
  /** False once the robot cancelled or the server closed the stream. */
  isOpen(): boolean;
}

/** The file a stream carries, once its first chunk was accepted. */
interface FileState {
  robotRunId: string;
  fileId: string;
  kind: "manifest" | "capture";
  uploadId: string;
  nextIndex: number;
  bytesReceived: number;
  state: "receiving" | "verified";
  capture: UploadCapture | undefined;
}

/** The stream ended (superseded or closed); stop all work. */
class Stop extends Error {}
/** A staging object didn't match its row (§4.3: reset). */
class CorruptStaging extends Error {}

const sha = (data: Uint8Array): Buffer => createHash("sha256").update(data).digest();
const bytes = (s: string): number => Buffer.byteLength(s, "utf8");

/** Reasons recorded for the robot page (§4.6: all but 1, 4 and 7). */
function recorded(reason: ChunkRejectReason): RecordedReason | undefined {
  switch (reason) {
    case R.CHUNK_REJECT_REASON_FILE_SHA256_MISMATCH:
      return "FILE_SHA256_MISMATCH";
    case R.CHUNK_REJECT_REASON_FILE_SHA256_CONFLICT:
      return "FILE_SHA256_CONFLICT";
    case R.CHUNK_REJECT_REASON_TOO_LARGE:
      return "TOO_LARGE";
    case R.CHUNK_REJECT_REASON_UNKNOWN_RUN:
      return "UNKNOWN_RUN";
    case R.CHUNK_REJECT_REASON_MANIFEST_INVALID:
      return "MANIFEST_INVALID";
    case R.CHUNK_REJECT_REASON_MANIFEST_CONFLICT:
      return "MANIFEST_CONFLICT";
    case R.CHUNK_REJECT_REASON_NOT_LISTED:
      return "NOT_LISTED";
    case R.CHUNK_REJECT_REASON_SENSOR_NOT_ATTACHED:
      return "SENSOR_NOT_ATTACHED";
    default:
      return undefined;
  }
}

/** Reasons after which the robot opens a new stream (all but 1 and 4). */
const continues = new Set([
  R.CHUNK_REJECT_REASON_CHUNK_SHA256_MISMATCH,
  R.CHUNK_REJECT_REASON_OUT_OF_ORDER,
]);

/** The handler of one stream: chunks are handled one at a time, in order. */
export class UploadStream {
  private queue: Promise<void> = Promise.resolve();
  private file: FileState | undefined;
  private log: Logger;
  private lastChunkAt = 0;

  constructor(
    readonly streamId: string,
    readonly scope: Scope,
    private readonly deps: StreamDeps,
    private readonly io: StreamIo,
  ) {
    this.log = deps.log;
  }

  /** The file's key, once known: the server keeps one stream per file in its logs. */
  get fileKey(): string | undefined {
    return this.file ? `${this.file.robotRunId}/${this.file.fileId}` : undefined;
  }

  onChunk(chunk: Chunk): void {
    this.queue = this.queue.then(() => this.handle(chunk)).catch((err: unknown) => this.fail(err));
  }

  /** Resolves once every chunk received so far is handled (tests). */
  drain(): Promise<void> {
    return this.queue;
  }

  // --- answers ------------------------------------------------------------------

  private check(): void {
    if (!this.io.isOpen()) throw new Stop();
  }

  private answer(
    fileId: string,
    index: number,
    state: ChunkState,
    reason = R.CHUNK_REJECT_REASON_UNSPECIFIED,
  ): void {
    if (!this.io.isOpen()) return;
    this.io.send({ fileId, index, state, rejectReason: reason });
  }

  private superseded(): never {
    this.deps.stats.inc("streams_superseded");
    this.log.info({ event: "ingest.stream.superseded" }, "a newer stream took the file");
    this.io.end({ kind: "superseded" });
    throw new Stop();
  }

  /** Answers a refusal, records it where §4.6 says, and ends the stream unless the robot goes on. */
  private async refuse(
    chunk: Chunk,
    reason: ChunkRejectReason,
    index = 0,
    runId: string | null = null,
  ): Promise<void> {
    this.deps.stats.inc(`refusals.${R[reason]?.replace("CHUNK_REJECT_REASON_", "") ?? reason}`);
    const record = recorded(reason);
    this.log.info(
      { event: "ingest.refused", reason: R[reason], index: chunk.index },
      "chunk refused",
    );
    if (record && bytes(chunk.runId) <= 64 && bytes(chunk.fileId) <= 64 && chunk.fileId !== "") {
      try {
        await this.deps.db.recordRefusal(this.scope, {
          robotRunId: chunk.runId,
          fileId: chunk.fileId,
          reason: record,
          runId,
        });
      } catch (err) {
        this.log.warn({ event: "ingest.refusal_not_recorded", err }, "refusal not recorded");
      }
    }
    this.answer(chunk.fileId, index, ChunkState.CHUNK_STATE_REJECTED, reason);
    if (!continues.has(reason)) this.io.end({ kind: "done" });
  }

  private fail(err: unknown): void {
    if (err instanceof Stop) return;
    this.deps.stats.inc("storage_errors");
    this.log.error({ event: "ingest.stream.error", err }, "upload failed");
    this.answer(
      this.file?.fileId ?? "",
      this.file?.nextIndex ?? 0,
      ChunkState.CHUNK_STATE_REJECTED,
      R.CHUNK_REJECT_REASON_STORAGE_ERROR,
    );
    this.io.end({ kind: "done" });
  }

  // --- chunks ---------------------------------------------------------------------

  private async handle(chunk: Chunk): Promise<void> {
    if (!this.io.isOpen()) return;
    this.lastChunkAt = Date.now();
    if (!this.file) {
      const opened = await this.open(chunk);
      if (!opened) return;
    } else if (chunk.runId !== this.file.robotRunId || chunk.fileId !== this.file.fileId) {
      this.io.end({
        kind: "error",
        code: status.INVALID_ARGUMENT,
        details: "one file per stream",
      });
      return;
    }
    const file = this.file;
    if (!file) return;
    this.deps.stats.inc("chunks");

    // §4.4: any chunk of a verified file.
    if (file.state === "verified") {
      this.diverged(chunk, file);
      this.answer(file.fileId, chunk.index, ChunkState.CHUNK_STATE_VERIFIED);
      return;
    }
    if (chunk.data.length < 1 || chunk.data.length > MAX_CHUNK_BYTES) {
      return this.refuse(chunk, R.CHUNK_REJECT_REASON_TOO_LARGE);
    }
    const n = file.nextIndex;
    if (chunk.index < n) {
      // The robot missed an answer: the same chunk is answered again.
      const stored = (await this.deps.db.storedChunks(this.scope, file.uploadId)).find(
        (c) => c.index === chunk.index,
      );
      if (stored && stored.sha256.equals(Buffer.from(chunk.sha256))) {
        if (chunk.last) return this.last(chunk, file);
        this.answer(file.fileId, chunk.index, ChunkState.CHUNK_STATE_RECEIVED);
        return;
      }
      return this.refuse(chunk, R.CHUNK_REJECT_REASON_OUT_OF_ORDER, n);
    }
    if (chunk.index > n) return this.refuse(chunk, R.CHUNK_REJECT_REASON_OUT_OF_ORDER, n);
    if (!sha(chunk.data).equals(Buffer.from(chunk.sha256))) {
      return this.refuse(chunk, R.CHUNK_REJECT_REASON_CHUNK_SHA256_MISMATCH, chunk.index);
    }
    const total = file.bytesReceived + chunk.data.length;
    const limit =
      file.kind === "manifest"
        ? MAX_MANIFEST_BYTES
        : Math.min(file.capture?.size ?? 0, this.deps.maxFileBytes);
    if (total > limit) return this.refuse(chunk, R.CHUNK_REJECT_REASON_TOO_LARGE);

    // A data file of one chunk goes straight to its final key (§4.2).
    if (file.kind === "capture" && chunk.index === 0 && chunk.last) {
      return this.single(chunk, file);
    }
    this.check();
    await this.deps.storage.put(
      `${stagingPrefix(this.scope.tenantId, file.uploadId)}${chunk.index}`,
      Buffer.from(chunk.data),
    );
    this.check();
    const rec = await this.deps.db.recordChunk(this.scope, {
      uploadId: file.uploadId,
      streamId: this.streamId,
      index: chunk.index,
      sha256: Buffer.from(chunk.sha256),
      size: chunk.data.length,
    });
    if (rec === "superseded") this.superseded();
    file.nextIndex += 1;
    file.bytesReceived = total;
    this.deps.stats.inc("bytes", chunk.data.length);
    this.deps.fault("exit-after-staging");
    if (chunk.last) return this.last(chunk, file);
    this.answer(file.fileId, chunk.index, ChunkState.CHUNK_STATE_RECEIVED);
  }

  /** §4.1: the first chunk of a stream. Returns false when the stream was refused. */
  private async open(chunk: Chunk): Promise<boolean> {
    if (!UUID.test(chunk.runId)) {
      await this.refuse(chunk, R.CHUNK_REJECT_REASON_UNKNOWN_RUN);
      return false;
    }
    if (chunk.fileId === "" || bytes(chunk.fileId) > 64) {
      await this.refuse(chunk, R.CHUNK_REJECT_REASON_NOT_LISTED);
      return false;
    }
    const kind = chunk.fileId.startsWith(MANIFEST_FILE_PREFIX) ? "manifest" : "capture";
    this.log = this.deps.log.child({ run_id: chunk.runId, file_id: chunk.fileId });
    this.check();
    const opened = await this.deps.db.openUpload(this.scope, {
      robotRunId: chunk.runId,
      fileId: chunk.fileId,
      kind,
      streamId: this.streamId,
    });
    if ("refused" in opened) {
      await this.refuse(
        chunk,
        opened.refused === "UNKNOWN_RUN"
          ? R.CHUNK_REJECT_REASON_UNKNOWN_RUN
          : R.CHUNK_REJECT_REASON_NOT_LISTED,
      );
      return false;
    }
    this.file = {
      robotRunId: chunk.runId,
      fileId: chunk.fileId,
      kind,
      uploadId: opened.uploadId,
      nextIndex: opened.nextIndex,
      bytesReceived: opened.bytesReceived,
      state: opened.state,
      capture: opened.capture,
    };
    this.log = this.log.child({ upload_id: opened.uploadId });
    this.log.info(
      { event: "ingest.stream.opened", index: chunk.index, next_index: opened.nextIndex },
      "upload stream opened",
    );
    return true;
  }

  /** RD7: a verified file's chunk that claims other bytes is logged, and still VERIFIED. */
  private diverged(chunk: Chunk, file: FileState): void {
    const c = file.capture;
    if (!c) return;
    const claimed = Buffer.from(chunk.fileSha256);
    const differs =
      (claimed.length > 0 && !claimed.equals(c.sha256)) ||
      (chunk.fileSize > 0n && Number(chunk.fileSize) !== c.size);
    if (differs) {
      this.log.warn(
        { event: "ingest.file.diverged", capture_id: c.id },
        "the robot's copy differs from the verified file",
      );
    }
  }

  // --- the last chunk (§4.3) ---------------------------------------------------------

  private async last(chunk: Chunk, file: FileState): Promise<void> {
    if (file.kind === "manifest") {
      return finishManifest(
        {
          db: this.deps.db,
          storage: this.deps.storage,
          stats: this.deps.stats,
          log: this.log,
          scope: this.scope,
          streamId: this.streamId,
          check: () => this.check(),
          superseded: () => this.superseded(),
          refuse: (reason) => this.refuse(chunk, reason),
          verified: () => {
            file.state = "verified";
            this.answer(file.fileId, chunk.index, ChunkState.CHUNK_STATE_VERIFIED);
          },
          reset: () => this.reset(file, undefined),
        },
        chunk,
        file.uploadId,
      );
    }
    const capture = file.capture;
    if (!capture) throw new Error("a data file without its capture");
    const claimedSha = Buffer.from(chunk.fileSha256);
    const claimedSize = Number(chunk.fileSize);
    const rows = await this.deps.db.storedChunks(this.scope, file.uploadId);
    const total = rows.reduce((s, r) => s + r.size, 0);
    if (claimedSha.length !== 32 || claimedSize !== total || total !== capture.size) {
      await this.reset(file, capture);
      return this.refuse(chunk, R.CHUNK_REJECT_REASON_FILE_SHA256_MISMATCH, 0);
    }
    // Assemble: the staging objects in order into one PUT, each checked
    // against its row, hashed as a whole on the way. The parts generator never
    // throws into the S3 client (an error event on a body it holds would be
    // unhandled): a corrupt or unreadable part, or a closed stream, is
    // recorded, the PUT aborted, and the generator ends.
    const whole = createHash("sha256");
    const prefix = stagingPrefix(this.scope.tenantId, file.uploadId);
    const storage = this.deps.storage;
    const abort = new AbortController();
    let failure: unknown;
    const isOpen = (): boolean => this.io.isOpen();
    async function* parts(): AsyncGenerator<Buffer> {
      for (const r of rows) {
        if (!isOpen()) {
          failure = new Stop();
          break;
        }
        let part: Buffer;
        try {
          part = await storage.get(`${prefix}${r.index}`);
        } catch (err) {
          failure = err;
          break;
        }
        if (part.length !== r.size || !sha(part).equals(r.sha256)) {
          failure = new CorruptStaging(`staging object ${r.index} does not match its row`);
          break;
        }
        whole.update(part);
        yield part;
      }
      if (failure !== undefined) abort.abort();
    }
    const body = Readable.from(parts());
    body.on("error", (err: unknown) => {
      failure ??= err;
    });
    this.check();
    try {
      await storage.putStream(capture.objectKey, body, total, capture.contentType, abort.signal);
    } catch (err) {
      failure ??= err;
    }
    if (failure instanceof Stop) throw failure;
    if (failure !== undefined) {
      this.log.warn(
        { event: "ingest.assembly_failed", err: failure },
        "assembly failed; the file is reset",
      );
      // A PUT that completed despite the abort is deleted by the reset.
      await this.reset(file, capture);
      return this.refuse(chunk, R.CHUNK_REJECT_REASON_STORAGE_ERROR, 0);
    }
    return this.verify(chunk, file, capture, whole.digest(), claimedSha);
  }

  /** A data file of one chunk: no staging, straight to the final key. */
  private async single(chunk: Chunk, file: FileState): Promise<void> {
    const capture = file.capture;
    if (!capture) throw new Error("a data file without its capture");
    const data = Buffer.from(chunk.data);
    const claimedSha = Buffer.from(chunk.fileSha256);
    if (
      claimedSha.length !== 32 ||
      Number(chunk.fileSize) !== data.length ||
      data.length !== capture.size
    ) {
      return this.refuse(chunk, R.CHUNK_REJECT_REASON_FILE_SHA256_MISMATCH, 0);
    }
    const digest = sha(data);
    if (!digest.equals(claimedSha))
      return this.refuse(chunk, R.CHUNK_REJECT_REASON_FILE_SHA256_MISMATCH, 0);
    if (!digest.equals(capture.sha256)) {
      return this.refuse(chunk, R.CHUNK_REJECT_REASON_FILE_SHA256_CONFLICT, 0);
    }
    this.check();
    try {
      await this.deps.storage.put(capture.objectKey, data, capture.contentType);
    } catch (err) {
      return this.storageFailed(chunk, file, capture, err);
    }
    return this.verify(chunk, file, capture, digest, claimedSha);
  }

  /** Steps 1 (the hash checks), 2 (read-back), 3 (commit), 4 (VERIFIED) and 5. */
  private async verify(
    chunk: Chunk,
    file: FileState,
    capture: UploadCapture,
    digest: Buffer,
    claimedSha: Buffer,
  ): Promise<void> {
    if (!digest.equals(claimedSha)) {
      await this.reset(file, capture);
      return this.refuse(chunk, R.CHUNK_REJECT_REASON_FILE_SHA256_MISMATCH, 0);
    }
    if (!digest.equals(capture.sha256)) {
      await this.reset(file, capture);
      return this.refuse(chunk, R.CHUNK_REJECT_REASON_FILE_SHA256_CONFLICT, 0);
    }
    this.check();
    let back: { sha256: Buffer; size: number };
    try {
      back = await this.deps.storage.hash(capture.objectKey);
    } catch (err) {
      return this.storageFailed(chunk, file, capture, err);
    }
    if (!back.sha256.equals(digest) || back.size !== capture.size) {
      this.deps.stats.inc("readback_mismatches");
      this.log.error(
        { event: "ingest.readback.mismatch", capture_id: capture.id },
        "the stored object differs from what was written",
      );
      await this.reset(file, capture);
      return this.refuse(chunk, R.CHUNK_REJECT_REASON_STORAGE_ERROR, 0);
    }
    this.deps.fault("exit-after-readback");
    this.check();
    const committed = await this.deps.db.commitCaptureFile(this.scope, {
      uploadId: file.uploadId,
      streamId: this.streamId,
      captureId: capture.id,
    });
    if (committed === "superseded") this.superseded();
    if (committed === "lost") {
      // Declared lost while it uploaded: nothing will refer to these objects.
      await this.cleanup(file, capture.objectKey);
      return this.refuse(chunk, R.CHUNK_REJECT_REASON_NOT_LISTED, 0);
    }
    this.deps.fault("exit-after-commit");
    file.state = "verified";
    this.deps.stats.inc("files_verified");
    this.deps.stats.latency(Date.now() - this.lastChunkAt);
    this.log.info(
      { event: "ingest.file.verified", capture_id: capture.id, size: capture.size },
      "file verified",
    );
    this.answer(file.fileId, chunk.index, ChunkState.CHUNK_STATE_VERIFIED);
    await this.cleanup(file, undefined);
  }

  /**
   * A store error while writing or reading back the final object (§4.3): the
   * file is reset, so the robot resends it from chunk 0.
   */
  private async storageFailed(
    chunk: Chunk,
    file: FileState,
    capture: UploadCapture,
    err: unknown,
  ): Promise<void> {
    if (err instanceof Stop) throw err;
    this.deps.stats.inc("storage_errors");
    this.log.warn(
      { event: "ingest.storage_failed", err },
      "object storage failed; the file is reset",
    );
    await this.reset(file, capture);
    return this.refuse(chunk, R.CHUNK_REJECT_REASON_STORAGE_ERROR, 0);
  }

  /**
   * Resets the file (§4.3): its chunk rows go and `next_index` returns to 0,
   * guarded by the stream token; only then are its staging objects and any
   * object at the capture's final key deleted.
   */
  private async reset(file: FileState, capture: UploadCapture | undefined): Promise<void> {
    const reset = await this.deps.db.resetUpload(this.scope, {
      uploadId: file.uploadId,
      streamId: this.streamId,
    });
    if (reset === "superseded") this.superseded();
    file.nextIndex = 0;
    file.bytesReceived = 0;
    this.deps.stats.inc("files_reset");
    this.log.info({ event: "ingest.file.reset" }, "file reset");
    await this.cleanup(file, capture?.objectKey);
  }

  /** Best effort: the sweeper removes what is left. */
  private async cleanup(file: FileState, finalKey: string | undefined): Promise<void> {
    try {
      await this.deps.storage.deletePrefix(stagingPrefix(this.scope.tenantId, file.uploadId));
      if (finalKey) await this.deps.storage.deleteObject(finalKey);
    } catch (err) {
      this.log.warn({ event: "ingest.cleanup_failed", err }, "objects left for the sweeper");
    }
  }
}
