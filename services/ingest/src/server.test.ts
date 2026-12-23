// IngestServer over real mutual TLS 1.3 on loopback (F-12 §4, §7), with the
// certificate cache, the in-memory database and storage twins, and the
// simulator's upload client. Development robot CA certificates; synthetic
// payloads.
import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { status } from "@grpc/grpc-js";
import { IngestClient } from "@humanagi/proto";
import { CertificateCache, type CertificateRow } from "@humanagi/robot-identity/cache";
import { linkServerCredentials } from "@humanagi/robot-identity/tls";
import {
  ManifestBuilder,
  MemoryFileStore,
  robotCredentials,
  sendFile,
  Uploader,
} from "@humanagi/robot-sim";
import { createLogger } from "@humanagi/shared";
import { FakeDb, MemoryStorage } from "../test/fakes.js";
import {
  fingerprintOf,
  robotFiles,
  ROBOT_IDS,
  SERVER_TLS,
  SITE_ID,
  TENANT_ID,
  until,
} from "../test/helpers.js";
import { IngestServer } from "./server.js";
import { Stats } from "./stats.js";

const log = createLogger("ingest-test", { write: () => undefined });
const ROBOT = ROBOT_IDS[0];

function row(robotId: string, certName: string = robotId): CertificateRow {
  return {
    tenantId: TENANT_ID,
    robotId,
    siteId: SITE_ID,
    fingerprintSha256: fingerprintOf(robotFiles(certName).cert),
    notAfter: new Date(Date.now() + 30 * 24 * 3600 * 1000),
  };
}

interface Running {
  server: IngestServer;
  cache: CertificateCache;
  db: FakeDb;
  storage: MemoryStorage;
  port: number;
  rows: CertificateRow[];
  clock: { now: number };
  stop(): Promise<void>;
}

const running: Running[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((r) => r.stop()));
});

async function start(rows: CertificateRow[] = [row(ROBOT)]): Promise<Running> {
  const db = new FakeDb();
  const storage = new MemoryStorage();
  const clock = { now: Date.now() };
  const state = { rows, fail: false };
  const cache = new CertificateCache({
    load: () => (state.fail ? Promise.reject(new Error("db down")) : Promise.resolve(state.rows)),
    log,
    now: () => clock.now,
    staleMs: 60_000,
    ceilingMs: 60_000,
    tickMs: 50,
    debounceMs: 10,
    eventPrefix: "ingest",
  });
  const server = new IngestServer({
    credentials: linkServerCredentials(SERVER_TLS),
    cache,
    db,
    storage,
    stats: new Stats(),
    log,
    maxFileBytes: 64 * 1024 * 1024,
    fault: () => undefined,
  });
  await cache.start();
  const port = await server.listen(0, "127.0.0.1");
  const r: Running = {
    server,
    cache,
    db,
    storage,
    port,
    get rows() {
      return state.rows;
    },
    set rows(v) {
      state.rows = v;
    },
    clock,
    async stop() {
      cache.stop();
      await server.close();
    },
  };
  running.push(r);
  return r;
}

const client = (port: number, name: string = ROBOT): IngestClient =>
  new IngestClient(`localhost:${port}`, robotCredentials(robotFiles(name)), {});

describe("IngestServer", () => {
  it("takes a run's manifest and capture from the simulator and verifies them", async () => {
    const r = await start();
    const store = new MemoryFileStore();
    const up = new Uploader({
      target: `localhost:${r.port}`,
      ...robotFiles(ROBOT),
      store,
      retryMinMs: 20,
      log: () => undefined,
    });
    try {
      const run = randomUUID();
      const data = Buffer.alloc(3 * 1024 * 1024 + 5, 7);
      const fileId = up.capture(run, { data, slot: "visual", output: "image", poi: "1" });
      up.finish(run);
      await until(() => up.idle, 20_000);
      expect(up.status(run)?.files[fileId]).toBe("verified");
      const cap = r.db.capture(run, fileId);
      expect(cap?.state).toBe("verified");
      expect(r.storage.objects.get(cap?.objectKey ?? "")?.body.equals(data)).toBe(true);
      expect(r.db.runs.get(run)?.final).toBe(true);
      expect(store.size).toBe(0);
    } finally {
      await up.stop();
    }
  });

  it("refuses a certificate that is not the robot's current one with UNAUTHENTICATED", async () => {
    const r = await start([row(ROBOT, "superseded")]);
    const outcome = await sendFile(client(r.port), {
      runId: randomUUID(),
      fileId: "capture-1",
      data: Buffer.from("x"),
      startIndex: 0,
      chunkBytes: 1024,
    });
    expect(outcome).toMatchObject({ kind: "interrupted", code: status.UNAUTHENTICATED });
  });

  it("closes an open stream with UNAUTHENTICATED when the certificate is revoked", async () => {
    const r = await start();
    const run = randomUUID();
    // A listed file, so its stream stays open between chunks.
    const data = Buffer.alloc(10, 3);
    const builder = new ManifestBuilder(run);
    builder.addFile({
      file_id: "capture-1",
      slot: "visual",
      output: "image",
      poi: null,
      task: null,
      captured_at: new Date().toISOString(),
      pose: null,
      size: data.length,
      sha256: createHash("sha256").update(data).digest("hex"),
      metadata: {},
    });
    const m = builder.pending();
    if (!m) throw new Error("no manifest");
    const listed = await sendFile(client(r.port), {
      runId: run,
      fileId: m.fileId,
      data: m.bytes,
      startIndex: 0,
      chunkBytes: 1024,
    });
    expect(listed).toEqual({ kind: "verified" });
    let release: () => void = () => undefined;
    const paused = new Promise<void>((resolve) => (release = resolve));
    let revoked = false;
    const sent = sendFile(client(r.port), {
      runId: run,
      fileId: "capture-1",
      data,
      startIndex: 0,
      chunkBytes: 4,
      afterReceived: async () => {
        r.rows = []; // revoked
        r.cache.reloadSoon();
        revoked = true;
        await paused;
      },
    });
    // The stream count is also 0 before the server has counted the stream:
    // wait for the revocation first, then for the server to close the stream.
    await until(() => revoked, 10_000);
    await until(() => r.server.streamCount() === 0, 10_000);
    release();
    expect(await sent).toMatchObject({ kind: "interrupted", code: status.UNAUTHENTICATED });
  });

  it("fails closed: with the certificate list stale, streams are refused with UNAVAILABLE", async () => {
    const r = await start();
    r.clock.now += 61_000;
    const outcome = await sendFile(client(r.port), {
      runId: randomUUID(),
      fileId: "capture-1",
      data: Buffer.from("x"),
      startIndex: 0,
      chunkBytes: 1024,
    });
    expect(outcome).toMatchObject({ kind: "interrupted", code: status.UNAVAILABLE });
  });

  it("refuses a client certificate of another robot's tenant row it does not match", async () => {
    const r = await start([row(ROBOT)]);
    const outcome = await sendFile(client(r.port, ROBOT_IDS[1]), {
      runId: randomUUID(),
      fileId: "capture-1",
      data: Buffer.from("x"),
      startIndex: 0,
      chunkBytes: 1024,
    });
    expect(outcome).toMatchObject({ kind: "interrupted", code: status.UNAUTHENTICATED });
  });
});
