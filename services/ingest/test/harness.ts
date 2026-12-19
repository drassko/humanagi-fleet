// A harness for ingest's stream tests (F-12 plan P4): UploadStream driven
// directly, against the in-memory database and storage twins. Synthetic
// payloads (CLAUDE.md §5.2).
import { createHash, randomUUID } from "node:crypto";
import { expect } from "vitest";
import { ChunkRejectReason, ChunkState, type Chunk, type ChunkAck } from "@humanagi/proto";
import { createLogger, type Logger } from "@humanagi/shared";
import { RUN_MANIFEST_SCHEMA, type FileEntry } from "@humanagi/shared/manifest";
import { FakeDb, MemoryStorage } from "./fakes.js";
import type { FaultPoint } from "../src/fault.js";
import { Stats } from "../src/stats.js";
import { MAX_CHUNK_BYTES, UploadStream, type StreamEnd } from "../src/upload.js";

export const TENANT = "00000000-0000-4000-8000-0000000000a1";
export const ROBOT = "00000000-0000-4000-8000-0000000000b1";
export const R = ChunkRejectReason;
export const S = ChunkState;
export const KB = 1024;

export const sha = (b: Uint8Array): Buffer => createHash("sha256").update(b).digest();
export const log: Logger = createLogger("ingest-test", { write: () => undefined });

export function payload(size: number, seed = 1): Buffer {
  const b = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1) b[i] = (i * 31 + seed * 17) & 0xff;
  return b;
}

/** A file as chunks of `size`, with file_sha256 and file_size on the first and last. */
export function chunks(runId: string, fileId: string, data: Buffer, size = 4 * KB): Chunk[] {
  const count = Math.max(1, Math.ceil(data.length / size));
  return Array.from({ length: count }, (_, i) => {
    const part = data.subarray(i * size, (i + 1) * size);
    const edge = i === 0 || i === count - 1;
    return {
      runId,
      fileId,
      index: i,
      data: part,
      sha256: sha(part),
      last: i === count - 1,
      fileSha256: edge ? sha(data) : new Uint8Array(0),
      fileSize: edge ? BigInt(data.length) : 0n,
    };
  });
}

export function entry(fileId: string, data: Buffer, slot = "visual"): FileEntry {
  return {
    kind: "file",
    file_id: fileId,
    slot,
    output: "image",
    poi: "1",
    task: null,
    captured_at: "2026-12-19T10:00:00.000Z",
    pose: null,
    size: data.length,
    sha256: sha(data).toString("hex"),
    metadata: {},
  };
}

export function manifest(runId: string, entries: unknown[], final = false): Buffer {
  return Buffer.from(
    JSON.stringify({ schema: RUN_MANIFEST_SCHEMA, run_id: runId, final, entries }),
  );
}

export interface Harness {
  db: FakeDb;
  storage: MemoryStorage;
  stats: Stats;
  faults: FaultPoint[];
  /** Opens a stream; its answers and how it ended. */
  stream(): { s: UploadStream; acks: ChunkAck[]; ends: StreamEnd[]; open: { v: boolean } };
  /** Sends chunks on a stream and waits for their answers. */
  send(s: UploadStream, list: Chunk[]): Promise<void>;
  /** Uploads a whole file on a new stream; returns its answers. */
  upload(runId: string, fileId: string, data: Buffer, size?: number): Promise<ChunkAck[]>;
  crashAt: FaultPoint | undefined;
}

export function harness(): Harness {
  const db = new FakeDb();
  const storage = new MemoryStorage();
  const stats = new Stats();
  const h: Harness = {
    db,
    storage,
    stats,
    faults: [],
    crashAt: undefined,
    stream() {
      const acks: ChunkAck[] = [];
      const ends: StreamEnd[] = [];
      const open = { v: true };
      const s = new UploadStream(
        randomUUID(),
        { tenantId: TENANT, robotId: ROBOT, siteId: randomUUID(), correlationId: "test" },
        {
          db,
          storage,
          stats,
          log,
          maxFileBytes: 64 * MAX_CHUNK_BYTES,
          fault: (point) => {
            h.faults.push(point);
            // A crash: the process is gone, so nothing more is answered.
            if (h.crashAt === point) {
              h.crashAt = undefined;
              open.v = false;
              throw new Error(`crash at ${point}`);
            }
          },
        },
        {
          send: (ack) => acks.push(ack),
          end: (how) => {
            open.v = false;
            ends.push(how);
          },
          isOpen: () => open.v,
        },
      );
      return { s, acks, ends, open };
    },
    async send(s, list) {
      for (const c of list) s.onChunk(c);
      await s.drain();
    },
    async upload(runId, fileId, data, size) {
      const { s, acks } = h.stream();
      await h.send(s, chunks(runId, fileId, data, size));
      return acks;
    },
  };
  return h;
}

export const states = (acks: ChunkAck[]): string[] =>
  acks.map((a) =>
    a.state === S.CHUNK_STATE_REJECTED
      ? (R[a.rejectReason] ?? "").replace("CHUNK_REJECT_REASON_", "")
      : (S[a.state] ?? "").replace("CHUNK_STATE_", ""),
  );

/** A run with `files` listed by an accepted manifest. */
export async function listed(
  h: Harness,
  files: Record<string, Buffer>,
  slot = "visual",
): Promise<string> {
  const run = randomUUID();
  const m = manifest(
    run,
    Object.entries(files).map(([id, d]) => entry(id, d, slot)),
  );
  const acks = await h.upload(run, `manifest.${sha(m).toString("hex").slice(0, 16)}`, m);
  expect(states(acks).at(-1)).toBe("VERIFIED");
  return run;
}
