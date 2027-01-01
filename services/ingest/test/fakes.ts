// In-memory twins of ingest's database entry points and object storage, for
// the unit tests (F-12 plan P4). They keep the rules the stream relies on —
// the stream token, next_index, the manifest comparison (the shared
// compareManifest) — and nothing else; the real ones are covered by
// services/api/test/db/uploads.int.test.ts and the ingest stack tests.
// Synthetic data only (CLAUDE.md §5.2).
import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import {
  captureObjectKey,
  type DeliveryFileLookup,
  manifestObjectKey,
  type ManifestResult,
  type OpenedUpload,
  type RecordedReason,
  type Scope,
} from "@humanagi/db";
import {
  compareManifest,
  type FileEntry,
  type LostEntry,
  type SkippedEntry,
} from "@humanagi/shared/manifest";
import type { Storage } from "../src/storage.js";
import type { IngestDb } from "../src/upload.js";

const sha = (b: Uint8Array): Buffer => createHash("sha256").update(b).digest();

interface FakeCapture {
  id: string;
  objectKey: string;
  size: number;
  sha256: Buffer;
  contentType: string;
  entry: FileEntry;
  state: "listed" | "verified" | "lost";
}

interface FakeRun {
  id: string;
  final: boolean;
  seq: number;
  captures: Map<string, FakeCapture>;
  lost: Map<string, LostEntry>;
  skips: Map<string, SkippedEntry>;
}

interface FakeUpload {
  id: string;
  kind: "manifest" | "capture";
  streamId: string;
  nextIndex: number;
  bytes: number;
  state: "receiving" | "verified";
  chunks: Map<number, { sha256: Buffer; size: number }>;
}

export class FakeDb implements IngestDb {
  readonly runs = new Map<string, FakeRun>();
  readonly uploads = new Map<string, FakeUpload>();
  readonly refusals: { fileId: string; reason: RecordedReason }[] = [];
  readonly ready: string[] = [];
  /** false: no kit is attached, so a new run's manifest is refused. */
  attached = true;
  /** The slots and outputs the run's kit resolves. */
  slots: Record<string, string[]> = { visual: ["image"] };
  /** Throws from the next call of this entry point (a database error). */
  failNext: keyof IngestDb | undefined;
  /** F-18a: offered files by delivery ID and SHA-256 hex, and whether the delivery is open. */
  readonly offered = new Map<string, { bytes: Buffer; open: boolean; robotId: string }>();

  async deliveryFileOpen(
    s: Scope,
    a: { deliveryId: string; sha256: Buffer },
  ): Promise<DeliveryFileLookup> {
    this.fail("deliveryFileOpen");
    await Promise.resolve();
    const f = this.offered.get(`${a.deliveryId}/${a.sha256.toString("hex")}`);
    if (f === undefined || f.robotId !== s.robotId) return { status: "not_offered" };
    if (!f.open) return { status: "closed" };
    return { status: "ok", bytes: f.bytes };
  }

  private fail(name: keyof IngestDb): void {
    if (this.failNext === name) {
      this.failNext = undefined;
      throw Object.assign(new Error("connection terminated (synthetic)"), { code: "57P01" });
    }
  }

  upload(robotRunId: string, fileId: string): FakeUpload | undefined {
    return this.uploads.get(`${robotRunId}/${fileId}`);
  }

  capture(robotRunId: string, fileId: string): FakeCapture | undefined {
    return this.runs.get(robotRunId)?.captures.get(fileId);
  }

  private byId(id: string): FakeUpload {
    const u = [...this.uploads.values()].find((x) => x.id === id);
    if (!u) throw new Error(`no upload ${id}`);
    return u;
  }

  openUpload(
    s: Scope,
    a: { robotRunId: string; fileId: string; kind: "manifest" | "capture"; streamId: string },
  ): Promise<OpenedUpload> {
    this.fail("openUpload");
    let capture: FakeCapture | undefined;
    if (a.kind === "capture") {
      const run = this.runs.get(a.robotRunId);
      if (!run) return Promise.resolve({ refused: "UNKNOWN_RUN" });
      capture = run.captures.get(a.fileId);
      if (!capture || capture.state === "lost") return Promise.resolve({ refused: "NOT_LISTED" });
    }
    const key = `${a.robotRunId}/${a.fileId}`;
    const u = this.uploads.get(key) ?? {
      id: randomUUID(),
      kind: a.kind,
      streamId: a.streamId,
      nextIndex: 0,
      bytes: 0,
      state: "receiving" as const,
      chunks: new Map(),
    };
    u.streamId = a.streamId;
    this.uploads.set(key, u);
    void s;
    return Promise.resolve({
      uploadId: u.id,
      nextIndex: u.nextIndex,
      bytesReceived: u.bytes,
      state: u.state,
      ...(capture
        ? {
            capture: {
              id: capture.id,
              objectKey: capture.objectKey,
              size: capture.size,
              sha256: capture.sha256,
              contentType: capture.contentType,
            },
          }
        : {}),
    });
  }

  recordChunk(
    _s: Scope,
    a: { uploadId: string; streamId: string; index: number; sha256: Buffer; size: number },
  ): Promise<"recorded" | "superseded"> {
    this.fail("recordChunk");
    const u = this.byId(a.uploadId);
    if (u.streamId !== a.streamId || u.nextIndex !== a.index || u.state !== "receiving") {
      return Promise.resolve("superseded");
    }
    u.chunks.set(a.index, { sha256: a.sha256, size: a.size });
    u.nextIndex += 1;
    u.bytes += a.size;
    return Promise.resolve("recorded");
  }

  storedChunks(_s: Scope, uploadId: string) {
    this.fail("storedChunks");
    const u = this.byId(uploadId);
    return Promise.resolve(
      [...u.chunks].sort(([a], [b]) => a - b).map(([index, c]) => ({ index, ...c })),
    );
  }

  resetUpload(
    _s: Scope,
    a: { uploadId: string; streamId: string },
  ): Promise<"reset" | "superseded"> {
    this.fail("resetUpload");
    const u = this.byId(a.uploadId);
    if (u.streamId !== a.streamId || u.state !== "receiving") return Promise.resolve("superseded");
    u.chunks.clear();
    u.nextIndex = 0;
    u.bytes = 0;
    return Promise.resolve("reset");
  }

  commitCaptureFile(
    _s: Scope,
    a: { uploadId: string; streamId: string; captureId: string },
  ): Promise<"verified" | "superseded" | "lost"> {
    this.fail("commitCaptureFile");
    const cap = [...this.runs.values()]
      .flatMap((r) => [...r.captures.values()])
      .find((c) => c.id === a.captureId);
    if (!cap || cap.state === "lost") return Promise.resolve("lost");
    const u = this.byId(a.uploadId);
    if (u.streamId !== a.streamId || u.state !== "receiving") return Promise.resolve("superseded");
    u.state = "verified";
    u.chunks.clear();
    cap.state = "verified";
    this.ready.push(cap.id);
    return Promise.resolve("verified");
  }

  recordRefusal(
    _s: Scope,
    a: { robotRunId: string; fileId: string; reason: RecordedReason; runId: string | null },
  ): Promise<void> {
    this.refusals.push({ fileId: a.fileId, reason: a.reason });
    return Promise.resolve();
  }

  async acceptManifest(
    s: Scope,
    a: Parameters<IngestDb["acceptManifest"]>[1],
  ): Promise<ManifestResult> {
    this.fail("acceptManifest");
    const robotRunId = a.manifest.run_id;
    const existing = this.runs.get(robotRunId);
    const refuse = (
      reason: "MANIFEST_CONFLICT" | "SENSOR_NOT_ATTACHED" | "TOO_LARGE",
    ): ManifestResult => {
      const u = this.byId(a.uploadId);
      if (u.streamId !== a.streamId) return "superseded";
      u.chunks.clear();
      u.nextIndex = 0;
      u.bytes = 0;
      return { refused: reason };
    };
    if (!existing && !this.attached) return refuse("SENSOR_NOT_ATTACHED");
    const run: FakeRun = existing ?? {
      id: randomUUID(),
      final: false,
      seq: 1,
      captures: new Map(),
      lost: new Map(),
      skips: new Map(),
    };
    const outcome = compareManifest(
      {
        final: run.final,
        files: new Map(
          [...run.captures].map(([k, c]) => [k, { entry: c.entry, state: c.state }] as const),
        ),
        lost: run.lost,
        skips: run.skips,
      },
      a.manifest,
    );
    if (outcome.kind === "conflict") return refuse("MANIFEST_CONFLICT");
    if (outcome.kind === "too_large") return refuse("TOO_LARGE");
    const u = this.byId(a.uploadId);
    if (u.streamId !== a.streamId || u.state !== "receiving") return "superseded";
    if (outcome.kind === "duplicate") {
      u.state = "verified";
      return { outcome: "duplicate", runId: run.id, lostObjectKeys: [] };
    }
    for (const f of outcome.files) {
      if (!this.slots[f.slot]?.includes(f.output)) return refuse("SENSOR_NOT_ATTACHED");
    }
    for (const f of outcome.files) {
      const id = randomUUID();
      run.captures.set(f.file_id, {
        id,
        objectKey: captureObjectKey(s.tenantId, s.robotId, run.id, id),
        size: f.size,
        sha256: Buffer.from(f.sha256, "hex"),
        contentType: "image/jpeg",
        entry: f,
        state: "listed",
      });
    }
    const lostObjectKeys: string[] = [];
    for (const l of outcome.lost) {
      run.lost.set(l.file_id, l);
      const c = run.captures.get(l.file_id);
      if (c && c.state === "listed") {
        c.state = "lost";
        lostObjectKeys.push(c.objectKey);
      }
    }
    for (const k of outcome.skips) run.skips.set(k.skip_id, k);
    run.final ||= outcome.final;
    await a.writeObject(manifestObjectKey(s.tenantId, s.robotId, run.id, run.seq));
    run.seq += 1;
    this.runs.set(robotRunId, run);
    u.state = "verified";
    return { outcome: "appended", runId: run.id, lostObjectKeys };
  }
}

export class MemoryStorage implements Storage {
  readonly objects = new Map<string, { body: Buffer; modified: Date }>();
  /** Keys whose next read returns other bytes (a read-back mismatch). */
  readonly flipOnRead = new Set<string>();
  /** Throws from the next put (a storage error). */
  failNextPut = false;

  put(key: string, body: Buffer): Promise<void> {
    if (this.failNextPut) {
      this.failNextPut = false;
      return Promise.reject(new Error("storage unavailable (synthetic)"));
    }
    this.objects.set(key, { body: Buffer.from(body), modified: new Date() });
    return Promise.resolve();
  }

  async putStream(
    key: string,
    body: Readable,
    length: number,
    _contentType?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const parts: Buffer[] = [];
    for await (const part of body) parts.push(Buffer.from(part as Uint8Array));
    if (signal?.aborted) throw new Error("aborted");
    const whole = Buffer.concat(parts);
    if (whole.length !== length) throw new Error("length mismatch");
    await this.put(key, whole);
  }

  get(key: string): Promise<Buffer> {
    const o = this.objects.get(key);
    if (!o) return Promise.reject(new Error(`no object ${key}`));
    if (this.flipOnRead.delete(key)) {
      const copy = Buffer.from(o.body);
      copy[0] = (copy[0] ?? 0) ^ 0xff;
      return Promise.resolve(copy);
    }
    return Promise.resolve(o.body);
  }

  /** Throws from the next hash (a store error during read-back). */
  failNextHash = false;

  async hash(key: string): Promise<{ sha256: Buffer; size: number }> {
    if (this.failNextHash) {
      this.failNextHash = false;
      throw new Error("storage unavailable (synthetic)");
    }
    const body = await this.get(key);
    return { sha256: sha(body), size: body.length };
  }

  deleteObject(key: string): Promise<void> {
    this.objects.delete(key);
    return Promise.resolve();
  }

  deletePrefix(prefix: string): Promise<number> {
    let n = 0;
    for (const key of [...this.objects.keys()]) {
      if (key.startsWith(prefix)) {
        this.objects.delete(key);
        n += 1;
      }
    }
    return Promise.resolve(n);
  }

  stagingFolders(tenantId: string): Promise<{ uploadId: string; newest: Date }[]> {
    const prefix = `t/${tenantId}/staging/`;
    const folders = new Map<string, Date>();
    for (const [key, o] of this.objects) {
      if (!key.startsWith(prefix)) continue;
      const id = key.slice(prefix.length).split("/")[0] ?? "";
      const seen = folders.get(id);
      if (!seen || o.modified > seen) folders.set(id, o.modified);
    }
    return Promise.resolve([...folders].map(([uploadId, newest]) => ({ uploadId, newest })));
  }

  ensureBucket(): Promise<void> {
    return Promise.resolve();
  }

  keys(prefix: string): string[] {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix));
  }
}

/** Makes a Readable of a buffer (tests of putStream). */
export const readable = (b: Buffer): Readable => Readable.from([b]);
