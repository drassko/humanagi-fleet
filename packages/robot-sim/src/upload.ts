// The simulator's upload client (F-12, docs/designs/F-12-upload-integrity.md
// §4, §11): Ingest.Upload on the robot's own certificate (port 8444 of the
// robot hostname). One stream per file, one chunk in flight. It sends
// file_sha256 and file_size on a stream's first chunk (for an early VERIFIED,
// §4.4) and on the last (§4.3), resumes from OUT_OF_ORDER's index, deletes a
// file only after VERIFIED (CLAUDE.md §2 rule 9), and answers every refusal as
// §4.6 says, with no endless retries. Dev and CI only.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { status as grpcStatus, type ClientDuplexStream, type ServiceError } from "@grpc/grpc-js";
import {
  ChunkRejectReason,
  ChunkState,
  IngestClient,
  type Chunk,
  type ChunkAck,
} from "@humanagi/proto";
import { LINK_KEEPALIVE } from "@humanagi/robot-identity/tls";
import type { FileId } from "@humanagi/shared/manifest";
import { ManifestBuilder, type ManifestFile } from "./manifest.js";
import { robotCredentials, type TlsFiles } from "./tls.js";

/** The largest chunk Ingest.Upload takes (§4.2). */
export const MAX_CHUNK_BYTES = 1024 * 1024;

const sha256 = (data: Uint8Array): Buffer => createHash("sha256").update(data).digest();

// --- the robot's local files ------------------------------------------------

/** Where the robot keeps its captures until the platform verifies them. */
export interface FileStore {
  put(runId: string, fileId: string, data: Uint8Array): void;
  read(runId: string, fileId: string): Uint8Array | undefined;
  delete(runId: string, fileId: string): void;
}

/** A store in memory, for tests. */
export class MemoryFileStore implements FileStore {
  private readonly files = new Map<string, Uint8Array>();
  put(runId: string, fileId: string, data: Uint8Array): void {
    this.files.set(`${runId}/${fileId}`, data);
  }
  read(runId: string, fileId: string): Uint8Array | undefined {
    return this.files.get(`${runId}/${fileId}`);
  }
  delete(runId: string, fileId: string): void {
    this.files.delete(`${runId}/${fileId}`);
  }
  /** How many files it holds. */
  get size(): number {
    return this.files.size;
  }
}

/** A store in a folder, `<dir>/<run>/<file>`, for the CLI. */
export class FolderFileStore implements FileStore {
  constructor(private readonly dir: string) {}
  put(runId: string, fileId: string, data: Uint8Array): void {
    mkdirSync(join(this.dir, runId), { recursive: true });
    writeFileSync(join(this.dir, runId, fileId), data);
  }
  read(runId: string, fileId: string): Uint8Array | undefined {
    const path = join(this.dir, runId, fileId);
    return existsSync(path) ? new Uint8Array(readFileSync(path)) : undefined;
  }
  delete(runId: string, fileId: string): void {
    rmSync(join(this.dir, runId, fileId), { force: true });
  }
}

// --- one stream -------------------------------------------------------------

/** Faults injected into one file's upload (scene fault steps, §11). */
export interface UploadFault {
  /** Cancel the stream after this chunk's RECEIVED, then resume. */
  dropAfterChunk?: number;
  /** Send this chunk once with a SHA-256 that doesn't match its bytes. */
  corruptChunk?: number;
  /** Claim a wrong file_sha256, on every attempt until it is refused twice. */
  wrongFileHash?: boolean;
  /** Open a second stream for the same file while the first is running. */
  parallelStream?: boolean;
}

export type StreamOutcome =
  | { kind: "verified" }
  | { kind: "rejected"; reason: ChunkRejectReason; index: number }
  /** The stream ended without an answer: cancelled, superseded or broken. */
  | { kind: "interrupted"; code: number | undefined; message: string };

export interface SendOptions {
  runId: string;
  fileId: string;
  data: Uint8Array;
  /** The first index to send: the highest RECEIVED index plus one. */
  startIndex: number;
  chunkBytes: number;
  fault?: UploadFault;
  /** Called with each RECEIVED index. */
  onReceived?: (index: number) => void;
  /** Awaited after each RECEIVED, before the next chunk (the parallel-stream fault). */
  afterReceived?: (index: number) => Promise<void>;
}

/** Reads a stream's answers one at a time. */
class AckReader {
  private readonly queue: ChunkAck[] = [];
  private waiter: ((ack: ChunkAck | undefined) => void) | undefined;
  private ended: { code: number | undefined; message: string } | undefined;

  constructor(call: ClientDuplexStream<Chunk, ChunkAck>) {
    call.on("data", (ack: ChunkAck) => {
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = undefined;
        w(ack);
      } else this.queue.push(ack);
    });
    const end = (code: number | undefined, message: string): void => {
      this.ended ??= { code, message };
      const w = this.waiter;
      this.waiter = undefined;
      w?.(undefined);
    };
    call.on("error", (err: ServiceError) => end(err.code, err.details || err.message));
    call.on("end", () => end(undefined, "the server ended the stream"));
  }

  get end(): { code: number | undefined; message: string } {
    return this.ended ?? { code: undefined, message: "the stream ended" };
  }

  next(): Promise<ChunkAck | undefined> {
    const ack = this.queue.shift();
    if (ack) return Promise.resolve(ack);
    if (this.ended) return Promise.resolve(undefined);
    return new Promise((resolve) => (this.waiter = resolve));
  }
}

/** How often a stream answers a chunk again before the stream gives up. */
const MAX_REPEATS = 3;

/**
 * Sends one file on one Ingest.Upload stream, one chunk at a time, from
 * `startIndex` to the end or the first answer that ends the attempt.
 */
export async function sendFile(client: IngestClient, o: SendOptions): Promise<StreamOutcome> {
  const count = Math.max(1, Math.ceil(o.data.length / o.chunkBytes));
  const fileSha = o.fault?.wrongFileHash
    ? sha256(new TextEncoder().encode("wrong"))
    : sha256(o.data);
  const call = client.upload();
  const acks = new AckReader(call);
  let index = Math.min(o.startIndex, count - 1);
  let first = true;
  let corrupted = false;
  let shaRepeats = 0;
  let outOfOrder = 0;
  const finish = (outcome: StreamOutcome): StreamOutcome => {
    call.end();
    return outcome;
  };
  for (;;) {
    const data = o.data.subarray(index * o.chunkBytes, (index + 1) * o.chunkBytes);
    const last = index === count - 1;
    const corrupt = o.fault?.corruptChunk === index && !corrupted;
    if (corrupt) corrupted = true;
    const chunk: Chunk = {
      runId: o.runId,
      fileId: o.fileId,
      index,
      data,
      sha256: corrupt ? sha256(new Uint8Array([1, 2, 3])) : sha256(data),
      last,
      fileSha256: first || last ? fileSha : new Uint8Array(0),
      fileSize: first || last ? BigInt(o.data.length) : 0n,
    };
    first = false;
    call.write(chunk);
    const ack = await acks.next();
    if (!ack) return { kind: "interrupted", ...acks.end };
    if (ack.state === ChunkState.CHUNK_STATE_VERIFIED) return finish({ kind: "verified" });
    if (ack.state === ChunkState.CHUNK_STATE_RECEIVED) {
      o.onReceived?.(index);
      await o.afterReceived?.(index);
      if (last)
        return finish({
          kind: "interrupted",
          code: undefined,
          message: "the last chunk got RECEIVED",
        });
      if (o.fault?.dropAfterChunk === index) {
        call.cancel();
        return { kind: "interrupted", code: grpcStatus.CANCELLED, message: "dropped (fault)" };
      }
      outOfOrder = 0;
      index += 1;
      continue;
    }
    const reason = ack.rejectReason;
    if (
      reason === ChunkRejectReason.CHUNK_REJECT_REASON_CHUNK_SHA256_MISMATCH &&
      shaRepeats < MAX_REPEATS
    ) {
      shaRepeats += 1; // §4.6 row 1: send the chunk again at once
      continue;
    }
    if (reason === ChunkRejectReason.CHUNK_REJECT_REASON_OUT_OF_ORDER && outOfOrder < MAX_REPEATS) {
      outOfOrder += 1; // row 4: resume at the index the platform names
      index = Math.min(ack.index, count - 1);
      continue;
    }
    return finish({ kind: "rejected", reason, index: ack.index });
  }
}

/** An Ingest.Upload client on a robot's certificate; `serverName` defaults to the target's host. */
export function ingestClient(target: string, files: TlsFiles, serverName?: string): IngestClient {
  const name = serverName ?? target.split(":")[0] ?? "localhost";
  return new IngestClient(target, robotCredentials(files), {
    "grpc.ssl_target_name_override": name,
    "grpc.default_authority": name,
    ...LINK_KEEPALIVE.client,
  });
}

/**
 * Whether ingest accepts this robot's certificate now (tests): one manifest
 * chunk with a wrong SHA-256 on a new run, then the stream is cancelled. An
 * accepted stream answers CHUNK_SHA256_MISMATCH, which ingest does not record
 * as a refusal (§4.6), so the robot page shows nothing; a refused stream is
 * closed with its gRPC status. It leaves only an empty upload row.
 */
export async function probeIngest(
  client: IngestClient,
): Promise<{ accepted: true } | { accepted: false; code: number | undefined; message: string }> {
  const call = client.upload();
  const acks = new AckReader(call);
  call.write({
    runId: randomUUID(),
    fileId: "manifest.probe",
    index: 0,
    data: new Uint8Array([0]),
    sha256: new Uint8Array(32),
    last: false,
    fileSha256: new Uint8Array(0),
    fileSize: 0n,
  });
  const ack = await acks.next();
  call.cancel();
  return ack ? { accepted: true } : { accepted: false, ...acks.end };
}

// --- the uploader -------------------------------------------------------------

export interface UploaderOptions extends TlsFiles {
  /** host:port of ingest. */
  target: string;
  serverName?: string;
  store: FileStore;
  /** Chunk size; default and maximum 1 MiB. */
  chunkBytes?: number;
  /** Backoff after STORAGE_ERROR or a broken stream; default 1 s doubling to 30 s. */
  retryMinMs?: number;
  retryMaxMs?: number;
  /** The wait after SENSOR_NOT_ATTACHED (minutes, §4.6); default 2 min. */
  notAttachedRetryMs?: number;
  log?: (message: string) => void;
}

/** A capture as the robot records it. */
export interface CaptureInput {
  data: Uint8Array;
  slot: string;
  output: string;
  poi?: string | null;
  task?: string | null;
  capturedAt?: Date;
  metadata?: Record<string, unknown>;
}

type FileState = "pending" | "verified" | "lost";

interface FileUpload {
  fileId: FileId;
  state: FileState;
  /** The highest RECEIVED index plus one. */
  resumeFrom: number;
  /** FILE_SHA256_MISMATCH was answered once already (§4.6 row 2). */
  mismatchRetried: boolean;
  fault: UploadFault | undefined;
  failures: number;
  retryAt: number;
}

type RunState = "open" | "stopped";

interface RunUpload {
  runId: string;
  builder: ManifestBuilder;
  files: Map<FileId, FileUpload>;
  state: RunState;
  /** Why the run's uploads stopped (MANIFEST_INVALID, MANIFEST_CONFLICT, TOO_LARGE, UNKNOWN_RUN). */
  stoppedBy: ChunkRejectReason | undefined;
  failures: number;
  retryAt: number;
  captures: number;
}

/** A run's upload state, for tests and logs. */
export interface RunStatus {
  runId: string;
  state: RunState;
  stoppedBy: string | undefined;
  final: boolean;
  files: Record<FileId, FileState>;
}

type Work = { run: RunUpload; manifest: ManifestFile } | { run: RunUpload; file: FileUpload };

/**
 * A robot's upload queue: its runs' manifests and captures, sent in the
 * background by one worker. A run's newest unsent manifest goes before any
 * file it lists; files go in the order they were captured.
 */
export class Uploader {
  private readonly client: IngestClient;
  private readonly runs = new Map<string, RunUpload>();
  private readonly chunkBytes: number;
  private readonly log: (message: string) => void;
  private nextFault: UploadFault = {};
  private wake: (() => void) | undefined;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private busy = false;
  private readonly worker: Promise<void>;

  constructor(private readonly opts: UploaderOptions) {
    this.client = ingestClient(opts.target, opts, opts.serverName);
    this.chunkBytes = Math.min(opts.chunkBytes ?? MAX_CHUNK_BYTES, MAX_CHUNK_BYTES);
    this.log = opts.log ?? ((message) => console.warn(`robot-sim upload: ${message}`));
    this.worker = this.loop();
  }

  /** Stores a capture and lists it in the run's manifest; returns its file_id. */
  capture(runId: string, c: CaptureInput): FileId {
    const run = this.run(runId);
    run.captures += 1;
    const fileId = `capture-${run.captures}`;
    const fault = this.takeFault();
    run.builder.addFile({
      file_id: fileId,
      slot: c.slot,
      output: c.output,
      poi: c.poi ?? null,
      task: c.task ?? null,
      captured_at: (c.capturedAt ?? new Date()).toISOString(),
      pose: null,
      size: c.data.length,
      sha256: sha256(c.data).toString("hex"),
      metadata: c.metadata ?? {},
    });
    this.opts.store.put(runId, fileId, c.data);
    run.files.set(fileId, {
      fileId,
      state: "pending",
      resumeFrom: 0,
      mismatchRetried: false,
      fault,
      failures: 0,
      retryAt: 0,
    });
    this.kick();
    return fileId;
  }

  /** Records a skipped capture in the run's manifest. */
  skip(
    runId: string,
    s: {
      skipId: string;
      poi?: string | null;
      task?: string | null;
      slot?: string | null;
      reason: string;
    },
  ): void {
    this.run(runId).builder.addSkip({
      skip_id: s.skipId,
      poi: s.poi ?? null,
      task: s.task ?? null,
      slot: s.slot ?? null,
      reason: s.reason,
    });
    this.kick();
  }

  /** Declares a listed file lost and stops uploading it; the local copy is kept. */
  lose(runId: string, fileId: FileId, reason: string): void {
    const run = this.run(runId);
    const file = run.files.get(fileId);
    if (!file) throw new Error(`run ${runId} has no file ${fileId}`);
    if (file.state === "verified") throw new Error(`${fileId} is already verified`);
    run.builder.addLost(fileId, reason);
    file.state = "lost";
    this.kick();
  }

  /** Marks the run final: its last manifest says so. */
  finish(runId: string): void {
    this.run(runId).builder.finish();
    this.kick();
  }

  /** The next capture's upload gets these faults. */
  inject(fault: UploadFault): void {
    this.nextFault = { ...this.nextFault, ...fault };
  }

  /** The newest run that is open and not final, if any. */
  openRun(): string | undefined {
    const open = [...this.runs.values()].filter((r) => r.state === "open" && !r.builder.isFinal);
    return open.at(-1)?.runId;
  }

  status(runId: string): RunStatus | undefined {
    const run = this.runs.get(runId);
    if (!run) return undefined;
    return {
      runId,
      state: run.state,
      stoppedBy: run.stoppedBy === undefined ? undefined : ChunkRejectReason[run.stoppedBy],
      final: run.builder.isFinal,
      files: Object.fromEntries([...run.files.values()].map((f) => [f.fileId, f.state])),
    };
  }

  /** True when nothing is left to send or to retry. */
  get idle(): boolean {
    return !this.busy && this.nextWork(Number.POSITIVE_INFINITY).ready === undefined;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.kick();
    await this.worker;
    this.client.close();
  }

  private run(runId: string): RunUpload {
    let run = this.runs.get(runId);
    if (!run) {
      run = {
        runId,
        builder: new ManifestBuilder(runId),
        files: new Map(),
        state: "open",
        stoppedBy: undefined,
        failures: 0,
        retryAt: 0,
        captures: 0,
      };
      this.runs.set(runId, run);
    }
    return run;
  }

  private takeFault(): UploadFault | undefined {
    const fault = this.nextFault;
    this.nextFault = {};
    return Object.keys(fault).length > 0 ? fault : undefined;
  }

  private kick(): void {
    const w = this.wake;
    this.wake = undefined;
    w?.();
  }

  /** The next piece of work ready at `now`, and the earliest time one becomes ready. */
  private nextWork(now: number): { ready: Work | undefined; at: number } {
    let at = Number.POSITIVE_INFINITY;
    for (const run of this.runs.values()) {
      if (run.state !== "open") continue;
      const manifest = run.builder.pending();
      if (manifest) {
        if (run.retryAt <= now) return { ready: { run, manifest }, at: now };
        at = Math.min(at, run.retryAt);
        continue; // no file goes before the manifest that lists it
      }
      for (const file of run.files.values()) {
        if (file.state !== "pending" || !run.builder.isAccepted(file.fileId)) continue;
        if (file.retryAt <= now) return { ready: { run, file }, at: now };
        at = Math.min(at, file.retryAt);
      }
    }
    return { ready: undefined, at };
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      const { ready, at } = this.nextWork(Date.now());
      if (!ready) {
        await new Promise<void>((resolve) => {
          this.wake = resolve;
          if (Number.isFinite(at)) this.timer = setTimeout(resolve, Math.max(0, at - Date.now()));
        });
        clearTimeout(this.timer);
        continue;
      }
      this.busy = true;
      try {
        if ("manifest" in ready) await this.sendManifest(ready.run, ready.manifest);
        else await this.sendData(ready.run, ready.file);
      } catch (err) {
        this.log(`upload failed: ${(err as Error).message}`);
      } finally {
        this.busy = false;
      }
    }
  }

  private backoff(failures: number): number {
    const min = this.opts.retryMinMs ?? 1_000;
    const max = this.opts.retryMaxMs ?? 30_000;
    return Math.min(max, min * 2 ** Math.min(failures, 16));
  }

  private async sendManifest(run: RunUpload, manifest: ManifestFile): Promise<void> {
    const outcome = await sendFile(this.client, {
      runId: run.runId,
      fileId: manifest.fileId,
      data: manifest.bytes,
      startIndex: 0,
      chunkBytes: this.chunkBytes,
    });
    if (outcome.kind === "verified") {
      run.builder.markAccepted(manifest);
      run.failures = 0;
      run.retryAt = 0;
      return;
    }
    if (outcome.kind === "interrupted") {
      this.retryRun(run, `manifest ${manifest.fileId}: ${outcome.message}`);
      return;
    }
    const R = ChunkRejectReason;
    switch (outcome.reason) {
      case R.CHUNK_REJECT_REASON_SENSOR_NOT_ATTACHED:
        // Row 11: a person attaches the kit or fixes the configuration.
        run.retryAt = Date.now() + (this.opts.notAttachedRetryMs ?? 120_000);
        this.log(`run ${run.runId}: SENSOR_NOT_ATTACHED; retrying in minutes`);
        return;
      case R.CHUNK_REJECT_REASON_MANIFEST_INVALID:
      case R.CHUNK_REJECT_REASON_MANIFEST_CONFLICT:
      case R.CHUNK_REJECT_REASON_TOO_LARGE:
      case R.CHUNK_REJECT_REASON_UNKNOWN_RUN:
        // Rows 8 and 9: a software fault; row 5: F-34 decides, the simulator
        // stops the run. Every file of the run is kept.
        run.state = "stopped";
        run.stoppedBy = outcome.reason;
        this.log(`run ${run.runId}: uploads stopped (${R[outcome.reason]}); its files are kept`);
        return;
      default:
        this.retryRun(run, `manifest ${manifest.fileId}: ${R[outcome.reason]}`);
    }
  }

  private retryRun(run: RunUpload, why: string): void {
    run.failures += 1;
    run.retryAt = Date.now() + this.backoff(run.failures);
    this.log(`${why}; retrying`);
  }

  private retryFile(file: FileUpload, why: string): void {
    file.failures += 1;
    file.retryAt = Date.now() + this.backoff(file.failures);
    this.log(`${file.fileId}: ${why}; retrying`);
  }

  private async sendData(run: RunUpload, file: FileUpload): Promise<void> {
    const data = this.opts.store.read(run.runId, file.fileId);
    if (!data) {
      // The local copy is gone: the platform can never get it.
      this.markLost(run, file, "the local copy is missing");
      return;
    }
    const fault = file.fault;
    const send = (
      startIndex: number,
      afterReceived?: (index: number) => Promise<void>,
    ): Promise<StreamOutcome> =>
      sendFile(this.client, {
        runId: run.runId,
        fileId: file.fileId,
        data,
        startIndex,
        chunkBytes: this.chunkBytes,
        ...(fault ? { fault } : {}),
        onReceived: (i) => (file.resumeFrom = Math.max(file.resumeFrom, i + 1)),
        ...(afterReceived ? { afterReceived } : {}),
      });
    let outcome: StreamOutcome;
    if (fault?.parallelStream) {
      // After the first stream's first RECEIVED, a second stream for the same
      // file starts and takes the stream token; the first is closed (ABORTED,
      // superseded) at its next chunk, and the second finishes the file (§4.1).
      fault.parallelStream = false;
      let second: Promise<StreamOutcome> | undefined;
      const first = send(file.resumeFrom, async () => {
        if (second) return;
        let tookToken: () => void = () => undefined;
        const took = new Promise<void>((r) => (tookToken = r));
        second = send(0, () => {
          tookToken();
          return Promise.resolve();
        });
        void second.then(() => tookToken());
        await took;
      });
      const a = await first;
      const b = second ? await second : a;
      outcome = b.kind === "verified" ? b : a.kind === "verified" ? a : b;
    } else {
      outcome = await send(file.resumeFrom);
    }
    if (fault?.dropAfterChunk !== undefined) delete fault.dropAfterChunk;
    if (fault?.corruptChunk !== undefined) delete fault.corruptChunk;

    if (outcome.kind === "verified") {
      file.state = "verified";
      this.opts.store.delete(run.runId, file.fileId); // only now (rule 9)
      return;
    }
    if (outcome.kind === "interrupted") {
      // Resume from the highest RECEIVED index; a superseded or dropped stream
      // starts again at once, a broken one after a backoff.
      if (outcome.code === grpcStatus.CANCELLED || outcome.code === grpcStatus.ABORTED) {
        file.retryAt = 0;
        return;
      }
      this.retryFile(file, outcome.message);
      return;
    }
    const R = ChunkRejectReason;
    switch (outcome.reason) {
      case R.CHUNK_REJECT_REASON_FILE_SHA256_MISMATCH:
        // Row 2: re-read and send again from chunk 0, once.
        if (!file.mismatchRetried) {
          file.mismatchRetried = true;
          file.resumeFrom = 0;
          return;
        }
        this.markLost(run, file, "the platform refused its size or SHA-256 twice");
        return;
      case R.CHUNK_REJECT_REASON_FILE_SHA256_CONFLICT:
        this.markLost(run, file, "the file differs from its manifest entry");
        return;
      case R.CHUNK_REJECT_REASON_TOO_LARGE:
        this.markLost(run, file, "the file is larger than the platform takes");
        return;
      case R.CHUNK_REJECT_REASON_NOT_LISTED:
      case R.CHUNK_REJECT_REASON_UNKNOWN_RUN:
        // Rows 6 and 10: send the run's manifest first, then this file again.
        if (run.builder.isLost(file.fileId)) {
          file.state = "lost";
          return;
        }
        run.builder.resendNewest();
        this.retryFile(file, R[outcome.reason]);
        return;
      case R.CHUNK_REJECT_REASON_SENSOR_NOT_ATTACHED:
        file.retryAt = Date.now() + (this.opts.notAttachedRetryMs ?? 120_000);
        return;
      case R.CHUNK_REJECT_REASON_STORAGE_ERROR:
        // Row 7: back off and resume from the index named (0 after a reset).
        file.resumeFrom = outcome.index;
        this.retryFile(file, "STORAGE_ERROR");
        return;
      default:
        this.retryFile(file, R[outcome.reason] ?? String(outcome.reason));
    }
  }

  private markLost(run: RunUpload, file: FileUpload, reason: string): void {
    try {
      run.builder.addLost(file.fileId, reason);
    } catch (err) {
      this.log(`${file.fileId}: cannot declare it lost: ${(err as Error).message}`);
    }
    file.state = "lost";
    this.log(`${file.fileId}: lost (${reason}); the local copy is kept`);
  }
}
