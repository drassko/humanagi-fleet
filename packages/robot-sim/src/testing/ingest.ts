// TestIngestServer: a fake Ingest.Upload server for robot-sim's unit tests
// (F-12, docs/designs/F-12-upload-integrity.md §4). It is a test double, not
// `ingest`: it keeps everything in memory and gives §4's answers — the first
// chunk's checks (§4.1), the chunk rules (§4.2), the last chunk (§4.3), early
// VERIFIED (§4.4), manifest acceptance (§2, §4.5) and the newest stream
// winning (§4.1). The real service's stack tests are P4's.
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import { Server, status, type ServerDuplexStream, type ServerWritableStream } from "@grpc/grpc-js";
import {
  ChunkRejectReason,
  ChunkState,
  IngestService,
  type Chunk,
  type ChunkAck,
  type FetchChunk,
  type FetchRequest,
} from "@humanagi/proto";
import { LINK_KEEPALIVE } from "@humanagi/robot-identity/tls";
import {
  compareManifest,
  MANIFEST_FILE_PREFIX,
  MAX_MANIFEST_BYTES,
  validateManifest,
  type FileEntry,
  type FileId,
  type LostEntry,
  type SkippedEntry,
  type StoredEntries,
} from "@humanagi/shared/manifest";
import { robotIdentity } from "../identity.js";
import { linkServerCredentials, type TlsFiles } from "../tls.js";

const MAX_CHUNK = 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const R = ChunkRejectReason;

const sha = (data: Uint8Array): Buffer => createHash("sha256").update(data).digest();

interface StoredRun {
  final: boolean;
  files: Map<FileId, { entry: FileEntry; state: "listed" | "verified" | "lost" }>;
  lost: Map<FileId, LostEntry>;
  skips: Map<string, SkippedEntry>;
  /** Accepted manifests, in order. */
  manifests: string[];
}

interface Upload {
  kind: "manifest" | "capture";
  token: string;
  chunks: Buffer[];
  state: "receiving" | "verified";
}

export interface TestIngestServerOptions extends TlsFiles {
  /** The kit's slots and their outputs; default { visual: ["image"] }. */
  slots?: Record<string, string[]>;
}

/** One refusal the server answered, for assertions. */
export interface Refusal {
  robotId: string;
  fileId: string;
  reason: string;
}

export class TestIngestServer {
  readonly refusals: Refusal[] = [];
  /** Streams opened, by file key "robot/run/file". */
  readonly streams = new Map<string, number>();
  /** Streams the server closed as superseded. */
  superseded = 0;
  /** false: no kit is attached, so a new run's manifest is refused. */
  attached = true;
  private slots: Record<string, string[]>;
  private server: Server | undefined;
  private readonly runs = new Map<string, StoredRun>();
  private readonly uploads = new Map<string, Upload>();
  private readonly failNext: { reason: ChunkRejectReason; fileId: string | undefined }[] = [];

  constructor(private readonly opts: TestIngestServerOptions) {
    this.slots = opts.slots ?? { visual: ["image"] };
  }

  async listen(port = 0): Promise<number> {
    const server = new Server({ ...LINK_KEEPALIVE.server });
    server.addService(IngestService, {
      upload: (call: ServerDuplexStream<Chunk, ChunkAck>) => this.onStream(call),
      fetch: (call: ServerWritableStream<FetchRequest, FetchChunk>) => this.onFetch(call),
    });
    this.server = server;
    return new Promise((resolve, reject) => {
      server.bindAsync(`127.0.0.1:${port}`, linkServerCredentials(this.opts), (err, bound) =>
        err ? reject(err) : resolve(bound),
      );
    });
  }

  async close(): Promise<void> {
    this.server?.forceShutdown();
    this.server = undefined;
    await Promise.resolve();
  }

  /**
   * Answers the next chunk that would be stored (of `fileId`, if given) with
   * this refusal; STORAGE_ERROR resets the file, as §4.3 does.
   */
  failNextChunk(reason: ChunkRejectReason, fileId?: string): void {
    this.failNext.push({ reason, fileId });
  }

  /**
   * F-18a: offers files of a delivery to a robot for Ingest.Fetch. `serve`
   * replaces what is sent for a hash (tests of a hash mismatch).
   */
  offer(
    deliveryId: string,
    robotId: string,
    files: Uint8Array[],
    serve?: Map<string, Uint8Array>,
  ): void {
    for (const f of files) {
      const hex = sha(f).toString("hex");
      this.offered.set(`${deliveryId}/${hex}`, {
        robotId,
        bytes: Buffer.from(serve?.get(hex) ?? f),
      });
    }
  }

  /** Fetch streams answered, in order: delivery ID and file hash (hex). */
  readonly fetches: { deliveryId: string; sha256: string }[] = [];

  private readonly offered = new Map<string, { robotId: string; bytes: Buffer }>();

  /** The bytes of a verified data file. */
  verified(robotId: string, runId: string, fileId: string): Buffer | undefined {
    const u = this.uploads.get(`${robotId}/${runId}/${fileId}`);
    return u?.state === "verified" ? Buffer.concat(u.chunks) : undefined;
  }

  /** What the server holds for a run. */
  run(robotId: string, runId: string): StoredRun | undefined {
    return this.runs.get(`${robotId}/${runId}`);
  }

  /** F-18a: Ingest.Fetch as the design's §4 gives it, in chunks of up to 1 MiB. */
  private onFetch(call: ServerWritableStream<FetchRequest, FetchChunk>): void {
    let robotId: string;
    try {
      const raw = call.getAuthContext?.()?.sslPeerCertificate?.raw;
      if (!raw) throw new Error("no peer certificate");
      robotId = robotIdentity(new X509Certificate(raw)).robotId;
    } catch (error) {
      call.emit("error", { code: status.UNAUTHENTICATED, details: (error as Error).message });
      return;
    }
    const hex = Buffer.from(call.request.sha256).toString("hex");
    this.fetches.push({ deliveryId: call.request.deliveryId, sha256: hex });
    const file = this.offered.get(`${call.request.deliveryId}/${hex}`);
    if (!file || file.robotId !== robotId) {
      call.emit("error", { code: status.NOT_FOUND, details: "not_offered" });
      return;
    }
    const count = Math.max(1, Math.ceil(file.bytes.length / MAX_CHUNK));
    for (let index = call.request.fromIndex; index < count; index++) {
      const data = file.bytes.subarray(index * MAX_CHUNK, (index + 1) * MAX_CHUNK);
      call.write({ index, data, sha256: sha(data), last: index === count - 1 });
    }
    call.end();
  }

  private onStream(call: ServerDuplexStream<Chunk, ChunkAck>): void {
    let robotId: string;
    try {
      const raw = call.getAuthContext?.()?.sslPeerCertificate?.raw;
      if (!raw) throw new Error("no peer certificate");
      robotId = robotIdentity(new X509Certificate(raw)).robotId;
    } catch (error) {
      call.emit("error", { code: status.UNAUTHENTICATED, details: (error as Error).message });
      return;
    }
    const token = randomUUID();
    let key: string | undefined;
    let open = true;
    const close = (code?: status, details = ""): void => {
      if (!open) return;
      open = false;
      if (code === undefined) call.end();
      else call.emit("error", { code, details });
    };
    const answer = (ack: Partial<ChunkAck>): void => {
      if (!open) return;
      call.write({ fileId: "", index: 0, state: 0, rejectReason: 0, ...ack });
    };
    const refuse = (chunk: Chunk, reason: ChunkRejectReason, index = 0): void => {
      if (
        reason !== R.CHUNK_REJECT_REASON_CHUNK_SHA256_MISMATCH &&
        reason !== R.CHUNK_REJECT_REASON_OUT_OF_ORDER &&
        reason !== R.CHUNK_REJECT_REASON_STORAGE_ERROR
      ) {
        this.refusals.push({ robotId, fileId: chunk.fileId, reason: R[reason] });
      }
      answer({
        fileId: chunk.fileId,
        index,
        state: ChunkState.CHUNK_STATE_REJECTED,
        rejectReason: reason,
      });
    };

    call.on("data", (chunk: Chunk) => {
      if (!open) return;
      const isManifest = chunk.fileId.startsWith(MANIFEST_FILE_PREFIX);
      const runKey = `${robotId}/${chunk.runId}`;
      if (key === undefined) {
        // §4.1: the first chunk of a stream.
        if (!UUID.test(chunk.runId)) return refuse(chunk, R.CHUNK_REJECT_REASON_UNKNOWN_RUN);
        if (!isManifest) {
          const run = this.runs.get(runKey);
          if (!run) return refuse(chunk, R.CHUNK_REJECT_REASON_UNKNOWN_RUN);
          const f = run.files.get(chunk.fileId);
          if (!f || f.state === "lost") return refuse(chunk, R.CHUNK_REJECT_REASON_NOT_LISTED);
        }
        key = `${runKey}/${chunk.fileId}`;
        this.streams.set(key, (this.streams.get(key) ?? 0) + 1);
        const upload = this.uploads.get(key) ?? {
          kind: isManifest ? "manifest" : "capture",
          token,
          chunks: [],
          state: "receiving",
        };
        upload.token = token;
        this.uploads.set(key, upload);
      }
      const upload = this.uploads.get(key);
      if (!upload || upload.token !== token) {
        this.superseded += 1;
        return close(status.ABORTED, "superseded");
      }
      // §4.4: any chunk of a verified file.
      if (upload.state === "verified") {
        return answer({
          fileId: chunk.fileId,
          index: chunk.index,
          state: ChunkState.CHUNK_STATE_VERIFIED,
        });
      }
      if (chunk.data.length < 1 || chunk.data.length > MAX_CHUNK) {
        return refuse(chunk, R.CHUNK_REJECT_REASON_TOO_LARGE);
      }
      const n = upload.chunks.length;
      const chunkSha = Buffer.from(chunk.sha256);
      if (chunk.index < n) {
        const stored = upload.chunks[chunk.index];
        if (stored && sha(stored).equals(chunkSha)) {
          if (chunk.last) return this.lastChunk(runKey, chunk, upload, answer, refuse);
          return answer({
            fileId: chunk.fileId,
            index: chunk.index,
            state: ChunkState.CHUNK_STATE_RECEIVED,
          });
        }
        return refuse(chunk, R.CHUNK_REJECT_REASON_OUT_OF_ORDER, n);
      }
      if (chunk.index > n) return refuse(chunk, R.CHUNK_REJECT_REASON_OUT_OF_ORDER, n);
      if (!sha(chunk.data).equals(chunkSha)) {
        return refuse(chunk, R.CHUNK_REJECT_REASON_CHUNK_SHA256_MISMATCH, chunk.index);
      }
      const at = this.failNext.findIndex(
        (f) => f.fileId === undefined || f.fileId === chunk.fileId,
      );
      const failure = at < 0 ? undefined : this.failNext.splice(at, 1)[0]?.reason;
      if (failure !== undefined) {
        if (failure === R.CHUNK_REJECT_REASON_STORAGE_ERROR) upload.chunks = [];
        return refuse(chunk, failure, upload.chunks.length);
      }
      if (!isManifest) {
        const entry = this.runs.get(runKey)?.files.get(chunk.fileId)?.entry;
        const total = upload.chunks.reduce((s, c) => s + c.length, 0) + chunk.data.length;
        if (entry && total > entry.size) return refuse(chunk, R.CHUNK_REJECT_REASON_TOO_LARGE);
      } else if (
        upload.chunks.reduce((s, c) => s + c.length, 0) + chunk.data.length >
        MAX_MANIFEST_BYTES
      ) {
        return refuse(chunk, R.CHUNK_REJECT_REASON_TOO_LARGE);
      }
      upload.chunks.push(Buffer.from(chunk.data));
      if (chunk.last) return this.lastChunk(runKey, chunk, upload, answer, refuse);
      answer({ fileId: chunk.fileId, index: chunk.index, state: ChunkState.CHUNK_STATE_RECEIVED });
    });
    call.on("end", () => close());
    call.on("error", () => (open = false));
    call.on("cancelled", () => (open = false));
  }

  /** §4.3 for a data file, §4.5 for a manifest. */
  private lastChunk(
    runKey: string,
    chunk: Chunk,
    upload: Upload,
    answer: (ack: Partial<ChunkAck>) => void,
    refuse: (chunk: Chunk, reason: ChunkRejectReason, index?: number) => void,
  ): void {
    const whole = Buffer.concat(upload.chunks);
    const reset = (): void => {
      upload.chunks = [];
    };
    if (
      whole.length !== Number(chunk.fileSize) ||
      !sha(whole).equals(Buffer.from(chunk.fileSha256))
    ) {
      reset();
      return refuse(chunk, R.CHUNK_REJECT_REASON_FILE_SHA256_MISMATCH);
    }
    const verified = (): void => {
      upload.state = "verified";
      answer({ fileId: chunk.fileId, index: chunk.index, state: ChunkState.CHUNK_STATE_VERIFIED });
    };
    if (upload.kind === "capture") {
      const f = this.runs.get(runKey)?.files.get(chunk.fileId);
      if (!f || sha(whole).toString("hex") !== f.entry.sha256) {
        reset();
        return refuse(chunk, R.CHUNK_REJECT_REASON_FILE_SHA256_CONFLICT);
      }
      f.state = "verified";
      return verified();
    }
    // A manifest: validation, then the comparison (§2).
    let json: unknown;
    try {
      json = JSON.parse(whole.toString("utf8"));
    } catch {
      reset();
      return refuse(chunk, R.CHUNK_REJECT_REASON_MANIFEST_INVALID);
    }
    const checked = validateManifest(json);
    if (!checked.ok || checked.manifest.run_id !== chunk.runId) {
      reset();
      return refuse(chunk, R.CHUNK_REJECT_REASON_MANIFEST_INVALID);
    }
    const existing = this.runs.get(runKey);
    if (!existing && !this.attached) {
      reset();
      return refuse(chunk, R.CHUNK_REJECT_REASON_SENSOR_NOT_ATTACHED);
    }
    const stored: StoredEntries = existing ?? {
      final: false,
      files: new Map(),
      lost: new Map(),
      skips: new Map(),
    };
    const outcome = compareManifest(stored, checked.manifest);
    if (outcome.kind === "conflict") {
      reset();
      return refuse(chunk, R.CHUNK_REJECT_REASON_MANIFEST_CONFLICT);
    }
    if (outcome.kind === "too_large") {
      reset();
      return refuse(chunk, R.CHUNK_REJECT_REASON_TOO_LARGE);
    }
    if (outcome.kind === "duplicate") return verified();
    for (const f of outcome.files) {
      if (!this.slots[f.slot]?.includes(f.output)) {
        reset();
        return refuse(chunk, R.CHUNK_REJECT_REASON_SENSOR_NOT_ATTACHED);
      }
    }
    const run: StoredRun = existing ?? {
      final: false,
      files: new Map(),
      lost: new Map(),
      skips: new Map(),
      manifests: [],
    };
    for (const f of outcome.files) run.files.set(f.file_id, { entry: f, state: "listed" });
    for (const l of outcome.lost) {
      run.lost.set(l.file_id, l);
      const f = run.files.get(l.file_id);
      if (f) f.state = "lost";
    }
    for (const s of outcome.skips) run.skips.set(s.skip_id, s);
    run.final = run.final || outcome.final;
    run.manifests.push(chunk.fileId);
    this.runs.set(runKey, run);
    verified();
  }
}
