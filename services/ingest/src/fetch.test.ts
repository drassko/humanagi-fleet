import { createHash } from "node:crypto";
import { status } from "@grpc/grpc-js";
import type { FetchChunk } from "@humanagi/proto";
import { createLogger } from "@humanagi/shared";
import { describe, expect, it } from "vitest";
import { FakeDb } from "../test/fakes.js";
import { FETCH_CHUNK_BYTES, serveFetch } from "./fetch.js";
import { Stats } from "./stats.js";

const DELIVERY = "7c6b5a49-3827-4615-8a04-f3e2d1c0b9a8";
const SCOPE = { tenantId: "t1", robotId: "r1", siteId: "s1", correlationId: "c1" };
const log = createLogger("ingest-test");
log.level = "silent";

function harness() {
  const db = new FakeDb();
  const chunks: FetchChunk[] = [];
  const result: { ended: boolean; failed?: { code: status; details: string } } = { ended: false };
  const io = {
    write: (c: FetchChunk) => chunks.push(c),
    end: () => {
      result.ended = true;
    },
    fail: (code: status, details: string) => {
      result.failed = { code, details };
    },
    isOpen: () => true,
  };
  return { db, chunks, result, io, deps: { db, stats: new Stats(), log } };
}

const offer = (db: FakeDb, bytes: Buffer, open = true, robotId = "r1"): Buffer => {
  const sha = createHash("sha256").update(bytes).digest();
  db.offered.set(`${DELIVERY}/${sha.toString("hex")}`, { bytes, open, robotId });
  return sha;
};

describe("Ingest.Fetch", () => {
  it("serves an offered file in 1 MiB chunks, each with its SHA-256", async () => {
    const h = harness();
    const bytes = Buffer.alloc(FETCH_CHUNK_BYTES + 10, 7);
    const sha256 = offer(h.db, bytes);
    await serveFetch(h.deps, SCOPE, { deliveryId: DELIVERY, sha256, fromIndex: 0 }, h.io);
    expect(h.result).toEqual({ ended: true });
    expect(h.chunks.map((c) => [c.index, c.data.length, c.last])).toEqual([
      [0, FETCH_CHUNK_BYTES, false],
      [1, 10, true],
    ]);
    for (const c of h.chunks) {
      expect(Buffer.from(c.sha256)).toEqual(createHash("sha256").update(c.data).digest());
    }
    expect(Buffer.concat(h.chunks.map((c) => Buffer.from(c.data)))).toEqual(bytes);
  });

  it("resumes from an index", async () => {
    const h = harness();
    const sha256 = offer(h.db, Buffer.alloc(FETCH_CHUNK_BYTES * 2 + 1, 1));
    await serveFetch(h.deps, SCOPE, { deliveryId: DELIVERY, sha256, fromIndex: 2 }, h.io);
    expect(h.chunks.map((c) => c.index)).toEqual([2]);
    expect(h.chunks[0]?.last).toBe(true);
  });

  it("refuses a file no delivery of this robot offered", async () => {
    const h = harness();
    const sha256 = offer(h.db, Buffer.from("x"), true, "another-robot");
    await serveFetch(h.deps, SCOPE, { deliveryId: DELIVERY, sha256, fromIndex: 0 }, h.io);
    expect(h.result.failed).toEqual({ code: status.NOT_FOUND, details: "not_offered" });
    expect(h.chunks).toEqual([]);
  });

  it("refuses a closed delivery", async () => {
    const h = harness();
    const sha256 = offer(h.db, Buffer.from("x"), false);
    await serveFetch(h.deps, SCOPE, { deliveryId: DELIVERY, sha256, fromIndex: 0 }, h.io);
    expect(h.result.failed).toEqual({
      code: status.FAILED_PRECONDITION,
      details: "delivery_closed",
    });
  });

  it("refuses an index past the file's end", async () => {
    const h = harness();
    const sha256 = offer(h.db, Buffer.from("x"));
    await serveFetch(h.deps, SCOPE, { deliveryId: DELIVERY, sha256, fromIndex: 1 }, h.io);
    expect(h.result.failed).toEqual({ code: status.OUT_OF_RANGE, details: "bad_index" });
  });

  it("answers UNAVAILABLE when the database fails", async () => {
    const h = harness();
    const sha256 = offer(h.db, Buffer.from("x"));
    h.db.failNext = "deliveryFileOpen";
    await serveFetch(h.deps, SCOPE, { deliveryId: DELIVERY, sha256, fromIndex: 0 }, h.io);
    expect(h.result.failed?.code).toBe(status.UNAVAILABLE);
  });
});
