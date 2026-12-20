// The upload client (F-12 §4, §11) against the fake Ingest server, over
// mutual TLS on loopback, with synthetic payloads.
import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChunkRejectReason, IngestClient } from "@humanagi/proto";
import { MIB, syntheticBytes, syntheticJpeg } from "../fixtures/synthetic/payloads.js";
import { TestIngestServer } from "./testing/ingest.js";
import { robotCredentials } from "./tls.js";
import {
  MemoryFileStore,
  probeIngest,
  sendFile,
  Uploader,
  type UploaderOptions,
} from "./upload.js";
import { ROBOT_ID, robotFiles, SERVER, until } from "./test/helpers.js";

const hex = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

let server: TestIngestServer;
let port: number;
const uploaders: Uploader[] = [];

beforeEach(async () => {
  server = new TestIngestServer(SERVER);
  port = await server.listen();
});

afterEach(async () => {
  await Promise.all(uploaders.splice(0).map((u) => u.stop()));
  await server.close();
});

function uploader(opts: Partial<UploaderOptions> = {}): { up: Uploader; store: MemoryFileStore } {
  const store = new MemoryFileStore();
  const up = new Uploader({
    target: `localhost:${port}`,
    ...robotFiles(),
    store,
    retryMinMs: 20,
    retryMaxMs: 100,
    notAttachedRetryMs: 100,
    log: () => undefined,
    ...opts,
  });
  uploaders.push(up);
  return { up, store };
}

const capture = (data: Uint8Array, slot = "visual") => ({ data, slot, output: "image", poi: "1" });

const settled = (up: Uploader): Promise<void> => until(() => up.idle, 20_000, "the uploads");

describe("Uploader", () => {
  it("sends the manifest before the file, and deletes the file only after VERIFIED", async () => {
    const { up, store } = uploader();
    const run = randomUUID();
    const data = syntheticBytes(MIB + 1, 3);
    const fileId = up.capture(run, capture(data));
    expect(store.read(run, fileId)).toBeDefined();
    await settled(up);
    expect(up.status(run)?.files).toEqual({ [fileId]: "verified" });
    expect(hex(server.verified(ROBOT_ID, run, fileId) ?? new Uint8Array())).toBe(hex(data));
    expect(store.size).toBe(0);
    expect(server.run(ROBOT_ID, run)?.manifests).toHaveLength(1);
    expect(server.refusals).toEqual([]);
  });

  it("appends: a later capture, a skip and finish each send the whole manifest again", async () => {
    const { up } = uploader();
    const run = randomUUID();
    up.capture(run, capture(syntheticJpeg()));
    await settled(up);
    up.capture(run, capture(syntheticJpeg(4096, 9)));
    up.skip(run, { skipId: "skip-1", poi: "3", slot: "visual", reason: "Door closed (synthetic)" });
    up.finish(run);
    await settled(up);
    const stored = server.run(ROBOT_ID, run);
    expect(stored?.final).toBe(true);
    expect([...(stored?.files.keys() ?? [])]).toEqual(["capture-1", "capture-2"]);
    expect([...(stored?.skips.keys() ?? [])]).toEqual(["skip-1"]);
    expect(up.status(run)).toMatchObject({ final: true, state: "open" });
  });

  it("resumes from the highest RECEIVED index after a dropped stream", async () => {
    const { up } = uploader();
    up.inject({ dropAfterChunk: 3 });
    const run = randomUUID();
    const data = syntheticBytes(8 * MIB, 4);
    const fileId = up.capture(run, capture(data));
    await settled(up);
    expect(up.status(run)?.files[fileId]).toBe("verified");
    expect(server.streams.get(`${ROBOT_ID}/${run}/${fileId}`)).toBe(2);
    expect(hex(server.verified(ROBOT_ID, run, fileId) ?? new Uint8Array())).toBe(hex(data));
  });

  it("sends a chunk again after CHUNK_SHA256_MISMATCH", async () => {
    const { up } = uploader();
    up.inject({ corruptChunk: 1 });
    const run = randomUUID();
    const data = syntheticBytes(3 * MIB, 5);
    const fileId = up.capture(run, capture(data));
    await settled(up);
    expect(up.status(run)?.files[fileId]).toBe("verified");
    expect(hex(server.verified(ROBOT_ID, run, fileId) ?? new Uint8Array())).toBe(hex(data));
  });

  it("re-sends once after FILE_SHA256_MISMATCH, then declares the file lost and keeps it", async () => {
    const { up, store } = uploader();
    up.inject({ wrongFileHash: true });
    const run = randomUUID();
    const fileId = up.capture(run, capture(syntheticJpeg()));
    await settled(up);
    expect(up.status(run)?.files[fileId]).toBe("lost");
    expect(server.refusals.map((r) => r.reason)).toEqual([
      "CHUNK_REJECT_REASON_FILE_SHA256_MISMATCH",
      "CHUNK_REJECT_REASON_FILE_SHA256_MISMATCH",
    ]);
    expect(server.run(ROBOT_ID, run)?.lost.get(fileId)?.reason).toMatch(/refused/);
    expect(store.read(run, fileId)).toBeDefined();
  });

  it("backs off after STORAGE_ERROR and sends the file again from the index named", async () => {
    const { up } = uploader();
    server.failNextChunk(ChunkRejectReason.CHUNK_REJECT_REASON_STORAGE_ERROR);
    const run = randomUUID();
    up.capture(run, capture(syntheticJpeg())); // the manifest's chunk fails first
    await settled(up);
    expect(up.status(run)?.files["capture-1"]).toBe("verified");
  });

  it("finishes the file on a second stream that supersedes the first", async () => {
    const { up } = uploader({ chunkBytes: 256 * 1024 });
    up.inject({ parallelStream: true });
    const run = randomUUID();
    const data = syntheticBytes(4 * MIB, 6);
    const fileId = up.capture(run, capture(data));
    await settled(up);
    expect(up.status(run)?.files[fileId]).toBe("verified");
    expect(server.superseded).toBeGreaterThanOrEqual(1);
    expect(hex(server.verified(ROBOT_ID, run, fileId) ?? new Uint8Array())).toBe(hex(data));
  });

  it("waits while no kit is attached, and uploads once one is", async () => {
    const { up, store } = uploader();
    server.attached = false;
    const run = randomUUID();
    const fileId = up.capture(run, capture(syntheticJpeg()));
    await until(
      () => server.refusals.some((r) => r.reason === "CHUNK_REJECT_REASON_SENSOR_NOT_ATTACHED"),
      10_000,
      "SENSOR_NOT_ATTACHED",
    );
    expect(store.read(run, fileId)).toBeDefined();
    server.attached = true;
    await settled(up);
    expect(up.status(run)?.files[fileId]).toBe("verified");
  });

  it("refuses a slot the kit doesn't have with SENSOR_NOT_ATTACHED and keeps the file", async () => {
    const { up, store } = uploader();
    const run = randomUUID();
    const fileId = up.capture(run, capture(syntheticJpeg(), "no_such_slot"));
    await until(() => server.refusals.length > 0, 10_000, "a refusal");
    expect(server.refusals[0]?.reason).toBe("CHUNK_REJECT_REASON_SENSOR_NOT_ATTACHED");
    expect(up.status(run)?.files[fileId]).toBe("pending");
    expect(store.read(run, fileId)).toBeDefined();
  });

  it("stops a run whose manifest conflicts, and keeps its files", async () => {
    const run = randomUUID();
    const first = uploader();
    first.up.capture(run, capture(syntheticJpeg(2048, 1)));
    await settled(first.up);
    // A reflashed robot reuses the run and the file_id with other bytes.
    const second = uploader();
    const fileId = second.up.capture(run, capture(syntheticJpeg(2048, 2)));
    await settled(second.up);
    expect(second.up.status(run)).toMatchObject({
      state: "stopped",
      stoppedBy: "CHUNK_REJECT_REASON_MANIFEST_CONFLICT",
    });
    expect(second.store.read(run, fileId)).toBeDefined();
  });

  it("declares a file lost on request, stops sending it and keeps it", async () => {
    const { up, store } = uploader({ retryMinMs: 60_000, retryMaxMs: 60_000 });
    const run = randomUUID();
    // The file's first chunk fails, so it waits a minute to be sent again.
    server.failNextChunk(ChunkRejectReason.CHUNK_REJECT_REASON_STORAGE_ERROR, "capture-1");
    const fileId = up.capture(run, capture(syntheticJpeg()));
    await until(() => server.run(ROBOT_ID, run)?.files.has(fileId) === true, 10_000, "the listing");
    await until(() => !up.idle && up.status(run)?.files[fileId] === "pending", 5_000, "the retry");
    up.lose(run, fileId, "Sensor fault (synthetic)");
    await settled(up);
    expect(up.status(run)?.files[fileId]).toBe("lost");
    expect(server.run(ROBOT_ID, run)?.lost.get(fileId)?.reason).toBe("Sensor fault (synthetic)");
    expect(server.verified(ROBOT_ID, run, fileId)).toBeUndefined();
    expect(store.read(run, fileId)).toBeDefined();
  });
});

describe("probeIngest", () => {
  it("answers accepted for a robot the server takes, and records no refusal", async () => {
    const client = new IngestClient(`localhost:${port}`, robotCredentials(robotFiles()), {});
    expect(await probeIngest(client)).toEqual({ accepted: true });
    expect(server.refusals).toEqual([]);
    client.close();
  });
});

describe("sendFile", () => {
  const client = (): IngestClient =>
    new IngestClient(`localhost:${port}`, robotCredentials(robotFiles()), {});

  it("gets UNKNOWN_RUN for a data file before any manifest", async () => {
    const outcome = await sendFile(client(), {
      runId: randomUUID(),
      fileId: "capture-1",
      data: syntheticBytes(10),
      startIndex: 0,
      chunkBytes: MIB,
    });
    expect(outcome).toMatchObject({
      kind: "rejected",
      reason: ChunkRejectReason.CHUNK_REJECT_REASON_UNKNOWN_RUN,
    });
  });

  it("gets VERIFIED on the first chunk of a file already verified (§4.4)", async () => {
    const { up } = uploader();
    const run = randomUUID();
    const data = syntheticBytes(3 * MIB, 11);
    const fileId = up.capture(run, capture(data));
    await settled(up);
    const received: number[] = [];
    const outcome = await sendFile(client(), {
      runId: run,
      fileId,
      data,
      startIndex: 0,
      chunkBytes: MIB,
      onReceived: (i) => received.push(i),
    });
    expect(outcome).toEqual({ kind: "verified" });
    expect(received).toEqual([]);
  });
});
