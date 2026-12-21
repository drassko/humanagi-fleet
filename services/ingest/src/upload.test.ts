// The upload state machine (F-12 §4) against in-memory twins of the database
// and object storage: each reject reason, the crash points of Goal 1, resume,
// superseding streams and resets. Synthetic payloads (CLAUDE.md §5.2).
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Chunk } from "@humanagi/proto";
import { chunks, harness, KB, listed, payload, sha, states, TENANT } from "../test/harness.js";
import { MAX_CHUNK_BYTES } from "./upload.js";

describe("UploadStream: data files (§4.1–§4.4)", () => {
  it("stages each chunk, assembles, reads back, commits and answers VERIFIED", async () => {
    const h = harness();
    const data = payload(10 * KB);
    const run = await listed(h, { "capture-1": data });
    const acks = await h.upload(run, "capture-1", data);
    expect(states(acks)).toEqual(["RECEIVED", "RECEIVED", "VERIFIED"]);
    const cap = h.db.capture(run, "capture-1");
    expect(cap?.state).toBe("verified");
    expect(h.storage.objects.get(cap?.objectKey ?? "")?.body.equals(data)).toBe(true);
    expect(h.db.ready).toEqual([cap?.id]);
    expect(h.storage.keys(`t/${TENANT}/staging/`)).toEqual([]);
    expect(h.stats.get("files_verified")).toBe(1);
  });

  it("writes a one-chunk file straight to its final key, with no staging", async () => {
    const h = harness();
    const data = payload(100);
    const run = await listed(h, { "capture-1": data });
    const puts: string[] = [];
    const put = h.storage.put.bind(h.storage);
    h.storage.put = (key, body) => {
      puts.push(key);
      return put(key, body);
    };
    expect(states(await h.upload(run, "capture-1", data))).toEqual(["VERIFIED"]);
    expect(puts).toEqual([h.db.capture(run, "capture-1")?.objectKey]);
  });

  it("refuses a data file before its run (UNKNOWN_RUN) or unlisted (NOT_LISTED), recorded", async () => {
    const h = harness();
    expect(states(await h.upload(randomUUID(), "capture-1", payload(10)))).toEqual(["UNKNOWN_RUN"]);
    expect(states(await h.upload("not-a-uuid", "capture-1", payload(10)))).toEqual(["UNKNOWN_RUN"]);
    const run = await listed(h, { "capture-1": payload(10) });
    expect(states(await h.upload(run, "capture-9", payload(10)))).toEqual(["NOT_LISTED"]);
    expect(h.db.refusals.map((r) => r.reason)).toEqual([
      "UNKNOWN_RUN",
      "UNKNOWN_RUN",
      "NOT_LISTED",
    ]);
  });

  it("answers CHUNK_SHA256_MISMATCH and keeps the stream for the chunk sent again", async () => {
    const h = harness();
    const data = payload(8 * KB);
    const run = await listed(h, { "capture-1": data });
    const [c0, c1] = chunks(run, "capture-1", data);
    if (!c0 || !c1) throw new Error("no chunks");
    const { s, acks, ends } = h.stream();
    await h.send(s, [{ ...c0, sha256: sha(Buffer.from("x")) }, c0, c1]);
    expect(states(acks)).toEqual(["CHUNK_SHA256_MISMATCH", "RECEIVED", "VERIFIED"]);
    expect(ends).toEqual([]);
    expect(h.db.refusals).toEqual([]);
  });

  it("resumes: a repeated chunk is RECEIVED again, a gap gets OUT_OF_ORDER with the index", async () => {
    const h = harness();
    const data = payload(16 * KB);
    const run = await listed(h, { "capture-1": data });
    const list = chunks(run, "capture-1", data);
    const first = h.stream();
    await h.send(first.s, list.slice(0, 2));
    // A new stream after a drop: chunk 3 is ahead, chunk 1 was already stored.
    const second = h.stream();
    await h.send(second.s, [list[3] as Chunk, list[1] as Chunk, ...list.slice(2)]);
    expect(states(second.acks)).toEqual(["OUT_OF_ORDER", "RECEIVED", "RECEIVED", "VERIFIED"]);
    expect(second.acks[0]?.index).toBe(2);
  });

  it("answers TOO_LARGE for a chunk over 1 MiB, or more bytes than the entry lists", async () => {
    const h = harness();
    const data = payload(10);
    const run = await listed(h, { "capture-1": data, "capture-2": payload(MAX_CHUNK_BYTES + 1) });
    const big = Buffer.alloc(MAX_CHUNK_BYTES + 1);
    const tooBig: Chunk = {
      ...(chunks(run, "capture-2", big, big.length)[0] as Chunk),
      last: false,
    };
    const one = h.stream();
    await h.send(one.s, [tooBig]);
    expect(states(one.acks)).toEqual(["TOO_LARGE"]);
    const longer = payload(20);
    expect(states(await h.upload(run, "capture-1", longer))).toEqual(["TOO_LARGE"]);
    expect(h.db.refusals.map((r) => r.reason)).toEqual(["TOO_LARGE", "TOO_LARGE"]);
  });

  it("resets on FILE_SHA256_MISMATCH (claimed hash) and on FILE_SHA256_CONFLICT (entry hash)", async () => {
    const h = harness();
    const data = payload(10 * KB);
    const other = payload(10 * KB, 9);
    const run = await listed(h, { "capture-1": data, "capture-2": data });
    const wrong = chunks(run, "capture-1", data).map((c) =>
      c.last ? { ...c, fileSha256: sha(Buffer.from("other")) } : c,
    );
    const a = h.stream();
    await h.send(a.s, wrong);
    expect(states(a.acks)).toEqual(["RECEIVED", "RECEIVED", "FILE_SHA256_MISMATCH"]);
    expect(h.db.upload(run, "capture-1")?.nextIndex).toBe(0);
    expect(h.storage.keys(`t/${TENANT}/staging/`)).toEqual([]);
    // Other bytes of the right size, claimed honestly: they differ from the entry.
    expect(states(await h.upload(run, "capture-2", other))).toEqual([
      "RECEIVED",
      "RECEIVED",
      "FILE_SHA256_CONFLICT",
    ]);
    expect(h.storage.objects.has(h.db.capture(run, "capture-2")?.objectKey ?? "")).toBe(false);
    expect(h.db.refusals.map((r) => r.reason)).toEqual([
      "FILE_SHA256_MISMATCH",
      "FILE_SHA256_CONFLICT",
    ]);
  });

  it("resets a file whose staging object is corrupt: STORAGE_ERROR, no final object; then it verifies", async () => {
    const h = harness();
    const data = payload(10 * KB);
    const run = await listed(h, { "capture-1": data });
    const list = chunks(run, "capture-1", data);
    const a = h.stream();
    await h.send(a.s, list.slice(0, 2));
    const staged = h.storage.keys(`t/${TENANT}/staging/`).find((k) => k.endsWith("/1")) ?? "";
    const body = h.storage.objects.get(staged)?.body ?? Buffer.alloc(0);
    body[0] = (body[0] ?? 0) ^ 1;
    await h.send(a.s, list.slice(2));
    expect(states(a.acks)).toEqual(["RECEIVED", "RECEIVED", "STORAGE_ERROR"]);
    expect(h.storage.objects.has(h.db.capture(run, "capture-1")?.objectKey ?? "")).toBe(false);
    expect(h.db.upload(run, "capture-1")?.nextIndex).toBe(0);
    expect(states(await h.upload(run, "capture-1", data))).toEqual([
      "RECEIVED",
      "RECEIVED",
      "VERIFIED",
    ]);
  });

  it("resets on a read-back mismatch and logs it", async () => {
    const h = harness();
    const data = payload(10 * KB);
    const run = await listed(h, { "capture-1": data });
    h.storage.flipOnRead.add(h.db.capture(run, "capture-1")?.objectKey ?? "");
    expect(states(await h.upload(run, "capture-1", data))).toEqual([
      "RECEIVED",
      "RECEIVED",
      "STORAGE_ERROR",
    ]);
    expect(h.stats.get("readback_mismatches")).toBe(1);
    expect(h.db.capture(run, "capture-1")?.state).toBe("listed");
  });

  it("resets on a store error during read-back: STORAGE_ERROR at index 0, no final object; then it verifies", async () => {
    const h = harness();
    const data = payload(10 * KB);
    const run = await listed(h, { "capture-1": data });
    h.storage.failNextHash = true;
    const a = h.stream();
    await h.send(a.s, chunks(run, "capture-1", data));
    expect(states(a.acks)).toEqual(["RECEIVED", "RECEIVED", "STORAGE_ERROR"]);
    expect(a.acks.at(-1)?.index).toBe(0);
    expect(h.db.upload(run, "capture-1")?.nextIndex).toBe(0);
    expect(h.storage.objects.has(h.db.capture(run, "capture-1")?.objectKey ?? "")).toBe(false);
    expect(h.storage.keys(`t/${TENANT}/staging/`)).toEqual([]);
    expect(h.db.capture(run, "capture-1")?.state).toBe("listed");
    expect(states(await h.upload(run, "capture-1", data))).toEqual([
      "RECEIVED",
      "RECEIVED",
      "VERIFIED",
    ]);
  });

  it("answers a one-chunk file's failed PUT with STORAGE_ERROR at index 0; then it verifies", async () => {
    const h = harness();
    const data = payload(100);
    const run = await listed(h, { "capture-1": data });
    h.storage.failNextPut = true;
    const a = h.stream();
    await h.send(a.s, chunks(run, "capture-1", data));
    expect(states(a.acks)).toEqual(["STORAGE_ERROR"]);
    expect(a.acks[0]?.index).toBe(0);
    expect(h.stats.get("storage_errors")).toBe(1);
    expect(states(await h.upload(run, "capture-1", data))).toEqual(["VERIFIED"]);
  });

  it("closes a superseded stream with nothing deleted; the newer stream finishes the file", async () => {
    const h = harness();
    const data = payload(12 * KB);
    const run = await listed(h, { "capture-1": data });
    const list = chunks(run, "capture-1", data);
    const older = h.stream();
    await h.send(older.s, list.slice(0, 1));
    const newer = h.stream();
    await h.send(newer.s, list.slice(0, 1));
    await h.send(older.s, list.slice(1, 2));
    expect(older.ends).toEqual([{ kind: "superseded" }]);
    expect(h.storage.keys(`t/${TENANT}/staging/`).length).toBeGreaterThan(0);
    await h.send(newer.s, list.slice(1));
    expect(states(newer.acks)).toEqual(["RECEIVED", "RECEIVED", "VERIFIED"]);
  });

  it("answers any chunk of a verified file VERIFIED, also with another claimed hash (RD7)", async () => {
    const h = harness();
    const data = payload(10 * KB);
    const run = await listed(h, { "capture-1": data });
    await h.upload(run, "capture-1", data);
    const again = chunks(run, "capture-1", data);
    const a = h.stream();
    await h.send(a.s, [again[1] as Chunk]);
    const b = h.stream();
    await h.send(b.s, [{ ...(again[0] as Chunk), fileSha256: sha(Buffer.from("changed")) }]);
    expect(states([...a.acks, ...b.acks])).toEqual(["VERIFIED", "VERIFIED"]);
    expect(h.db.ready).toHaveLength(1);
  });

  it("answers NOT_LISTED when the capture was declared lost during its upload", async () => {
    const h = harness();
    const data = payload(10 * KB);
    const run = await listed(h, { "capture-1": data });
    const list = chunks(run, "capture-1", data);
    const a = h.stream();
    await h.send(a.s, list.slice(0, 2));
    const cap = h.db.capture(run, "capture-1");
    if (cap) cap.state = "lost";
    await h.send(a.s, list.slice(2));
    expect(states(a.acks)).toEqual(["RECEIVED", "RECEIVED", "NOT_LISTED"]);
    expect(h.storage.objects.has(cap?.objectKey ?? "")).toBe(false);
  });

  it("ends with STORAGE_ERROR on a database or storage error", async () => {
    const h = harness();
    const data = payload(10 * KB);
    const run = await listed(h, { "capture-1": data });
    h.db.failNext = "recordChunk";
    const a = h.stream();
    await h.send(a.s, chunks(run, "capture-1", data));
    expect(states(a.acks)).toEqual(["STORAGE_ERROR"]);
    expect(a.ends).toHaveLength(1);
    h.storage.failNextPut = true;
    expect(states(await h.upload(run, "capture-1", data))).toEqual(["STORAGE_ERROR"]);
    expect(states(await h.upload(run, "capture-1", data))).toEqual([
      "RECEIVED",
      "RECEIVED",
      "VERIFIED",
    ]);
  });
});

describe("UploadStream: crash points (Goal 1)", () => {
  it.each([
    ["exit-after-staging", ["RECEIVED", "RECEIVED", "VERIFIED"]],
    ["exit-after-readback", ["RECEIVED", "RECEIVED", "VERIFIED"]],
    ["exit-after-commit", ["VERIFIED"]],
  ] as const)(
    "after %s, the robot sends again and the file verifies once",
    async (point, after) => {
      const h = harness();
      const data = payload(10 * KB);
      const run = await listed(h, { "capture-1": data });
      const list = chunks(run, "capture-1", data);
      h.crashAt = point;
      const a = h.stream();
      await h.send(a.s, list);
      // The robot never saw VERIFIED, so it still holds the file.
      expect(states(a.acks)).not.toContain("VERIFIED");
      const b = h.stream();
      await h.send(b.s, point === "exit-after-commit" ? list.slice(2) : list);
      expect(states(b.acks)).toEqual(after);
      expect(h.db.capture(run, "capture-1")?.state).toBe("verified");
      expect(h.db.ready).toHaveLength(1);
      expect(
        h.storage.objects.get(h.db.capture(run, "capture-1")?.objectKey ?? "")?.body.equals(data),
      ).toBe(true);
    },
  );
});
