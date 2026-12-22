// F-12 against the real ingest, PostgreSQL and object store (plan P4): the
// journeys (CUJ 1–5), resume and restarts at each crash point (Goal 1: the
// robot never deletes a file the platform doesn't hold), corruption, and the
// answers of §4. The simulator's client and synthetic payloads (CLAUDE.md §5.2).
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { S3Client } from "@aws-sdk/client-s3";
import { ChunkRejectReason } from "@humanagi/proto";
import { ManifestBuilder, type Uploader } from "@humanagi/robot-sim";
import {
  armFault,
  captureRow,
  clients,
  disarm,
  entry,
  exists,
  getObject,
  ingestHealthy,
  keys,
  MIB,
  newRunId,
  payload,
  putObject,
  readyRows,
  refusals,
  runRow,
  s3,
  send,
  sendManifest,
  settled,
  uploader,
  type Clients,
  type Fleet,
  type LinkRobot,
} from "./support.js";
import { seedUploadFleet } from "./support.js";

const R = ChunkRejectReason;
let c: Clients;
let fleet: Fleet;
let store: S3Client;
const ups: Uploader[] = [];

beforeAll(async () => {
  c = await clients();
  fleet = await seedUploadFleet(c, 3, "upload");
  store = s3();
  await ingestHealthy();
});

afterEach(async () => {
  disarm();
  await Promise.all(ups.splice(0).map((u) => u.stop()));
});

afterAll(async () => {
  store?.destroy();
  await c?.close();
});

function robot(i = 0): LinkRobot {
  const r = fleet.robots[i];
  if (!r) throw new Error("no robot");
  return r;
}

function track<T extends { up: Uploader }>(u: T): T {
  ups.push(u.up);
  return u;
}

const staging = (r: LinkRobot) => `t/${r.tenantId}/staging/`;

describe("journeys", () => {
  it("CUJ 1: a run uploads while the robot inspects; every capture is verified, ready and stored", async () => {
    const r = robot();
    const { up, store: files } = track(uploader(r));
    const run = newRunId();
    const a = payload(3 * MIB + 17, 1);
    const b = payload(200 * 1024, 2);
    const fa = up.capture(run, { data: a, slot: "visual", output: "image", poi: "1" });
    const fb = up.capture(run, { data: b, slot: "visual", output: "image", poi: "2" });
    up.skip(run, { skipId: "skip-1", poi: "3", slot: "visual", reason: "Door closed (synthetic)" });
    up.finish(run);
    await settled(up);
    expect(up.status(run)?.files).toEqual({ [fa]: "verified", [fb]: "verified" });
    expect(files.size).toBe(0);
    for (const [id, data] of [
      [fa, a],
      [fb, b],
    ] as const) {
      const cap = await captureRow(c, r.robotId, run, id);
      expect(cap?.state).toBe("verified");
      expect(cap?.content_type).toBe("image/jpeg");
      const obj = await getObject(store, cap?.object_key ?? "");
      expect(obj.body.equals(data)).toBe(true);
      expect(obj.type).toBe("image/jpeg");
      expect(await readyRows(c, cap?.id ?? "")).toBe(1);
    }
    const runRowNow = await runRow(c, r.robotId, run);
    expect(runRowNow?.data_status).toBe("all_accounted_for");
    expect(runRowNow?.final_manifest_sha256).not.toBeNull();
    expect(
      await keys(store, `t/${r.tenantId}/robots/${r.robotId}/runs/${runRowNow?.id}/manifests/`),
    ).not.toEqual([]);
  });

  it("CUJ 3a: a capture from a slot the kit doesn't have is refused SENSOR_NOT_ATTACHED and kept", async () => {
    const r = robot(1);
    const { up, store: files } = track(uploader(r));
    const run = newRunId();
    const id = up.capture(run, { data: payload(1000, 3), slot: "acoustic", output: "image" });
    await until(async () =>
      (await refusals(c, r.robotId)).some((x) => x.reason === "SENSOR_NOT_ATTACHED"),
    );
    expect(up.status(run)?.files[id]).toBe("pending");
    expect(files.read(run, id)).toBeDefined();
    expect(await runRow(c, r.robotId, run)).toBeUndefined();
  });

  it("CUJ 3b: a file that differs from its manifest entry is refused, declared lost and the run ends", async () => {
    const r = robot();
    const run = newRunId();
    const listedBytes = payload(2 * MIB, 4);
    const otherBytes = payload(2 * MIB, 5);
    const { builder } = await sendManifest(r, run, (b) =>
      b.addFile(entry("capture-1", listedBytes)),
    );
    const sent = await send(r, {
      runId: run,
      fileId: "capture-1",
      data: otherBytes,
      startIndex: 0,
    });
    expect(sent).toMatchObject({
      kind: "rejected",
      reason: R.CHUNK_REJECT_REASON_FILE_SHA256_CONFLICT,
    });
    expect((await refusals(c, r.robotId)).map((x) => x.reason)).toContain("FILE_SHA256_CONFLICT");
    const cap = await captureRow(c, r.robotId, run, "capture-1");
    expect(await exists(store, cap?.object_key ?? "")).toBe(false);
    // The robot declares it lost and finishes the run (§4.6 row 3).
    const { outcome } = await sendManifest(
      r,
      run,
      (b) => {
        b.addLost("capture-1", "differs from its entry (synthetic)");
        b.finish();
      },
      builder,
    );
    expect(outcome).toEqual({ kind: "verified" });
    expect((await captureRow(c, r.robotId, run, "capture-1"))?.state).toBe("lost");
    expect((await runRow(c, r.robotId, run))?.data_status).toBe("all_accounted_for");
  });

  it("CUJ 5: a run finishes with a capture that failed; the others still verify", async () => {
    const r = robot();
    const { up } = track(uploader(r));
    const run = newRunId();
    const ok = up.capture(run, { data: payload(4000, 6), slot: "visual", output: "image" });
    await settled(up);
    // The robot's copy of the second file is bad: refused twice, then declared lost (§4.6 row 2).
    up.inject({ wrongFileHash: true });
    const bad = up.capture(run, { data: payload(2 * MIB, 7), slot: "visual", output: "image" });
    await settled(up);
    expect(up.status(run)?.files[bad]).toBe("lost");
    up.finish(run);
    await settled(up);
    expect((await captureRow(c, r.robotId, run, ok))?.state).toBe("verified");
    expect((await captureRow(c, r.robotId, run, bad))?.state).toBe("lost");
    expect((await runRow(c, r.robotId, run))?.data_status).toBe("all_accounted_for");
  });
});

describe("resume and restarts", () => {
  it.each([0, 1, 2])("a stream dropped after chunk %i resumes and verifies", async (k) => {
    const r = robot(2);
    const { up } = track(uploader(r));
    up.inject({ dropAfterChunk: k });
    const run = newRunId();
    const data = payload(4 * MIB, 10 + k);
    const id = up.capture(run, { data, slot: "visual", output: "image" });
    await settled(up);
    const cap = await captureRow(c, r.robotId, run, id);
    expect(cap?.state).toBe("verified");
    expect((await getObject(store, cap?.object_key ?? "")).body.equals(data)).toBe(true);
  });

  it("a second stream for the same file supersedes the first and finishes it", async () => {
    const r = robot(2);
    const { up } = track(uploader(r, { chunkBytes: 256 * 1024 }));
    up.inject({ parallelStream: true });
    const run = newRunId();
    const data = payload(3 * MIB, 20);
    const id = up.capture(run, { data, slot: "visual", output: "image" });
    await settled(up);
    const cap = await captureRow(c, r.robotId, run, id);
    expect(cap?.state).toBe("verified");
    expect(await readyRows(c, cap?.id ?? "")).toBe(1);
    expect((await getObject(store, cap?.object_key ?? "")).body.equals(data)).toBe(true);
  });

  it.each(["exit-after-staging", "exit-after-readback", "exit-after-commit"] as const)(
    "ingest exits %s; after the restart the robot completes, and kept the file until VERIFIED",
    async (point) => {
      const r = robot(2);
      const { up, store: files } = track(uploader(r));
      const run = newRunId();
      // A run already going; the fault hits the next capture's manifest or file.
      const first = up.capture(run, { data: payload(1000, 30), slot: "visual", output: "image" });
      await settled(up);
      expect(up.status(run)?.files[first]).toBe("verified");
      const restarted = armFault(point);
      const data = payload(3 * MIB, 31);
      const id = up.capture(run, { data, slot: "visual", output: "image" });
      await restarted();
      // Until VERIFIED the robot still holds its copy (rule 9).
      if (up.status(run)?.files[id] !== "verified") expect(files.read(run, id)).toBeDefined();
      await settled(up, 120_000);
      const cap = await captureRow(c, r.robotId, run, id);
      expect(cap?.state).toBe("verified");
      expect(await readyRows(c, cap?.id ?? "")).toBe(1);
      expect((await getObject(store, cap?.object_key ?? "")).body.equals(data)).toBe(true);
      expect(files.read(run, id)).toBeUndefined();
    },
  );
});

describe("corruption", () => {
  it("a byte flipped in a staging object resets the file, leaves no raw object, and the re-sent file verifies", async () => {
    const r = robot(2);
    const run = newRunId();
    const data = payload(3 * MIB, 40);
    await sendManifest(r, run, (b) => b.addFile(entry("capture-1", data)));
    // Chunks 0 and 1 staged; the stream pauses before the last.
    let flipped = false;
    const outcome = await send(r, {
      runId: run,
      fileId: "capture-1",
      data,
      startIndex: 0,
      afterReceived: async (i) => {
        if (i !== 1 || flipped) return;
        flipped = true;
        // This upload's own chunk 1: the tenant's staging prefix may also hold
        // an earlier test's objects, so the key comes from the upload's row.
        const upload = await c.superuser.query<{ id: string }>(
          `SELECT id FROM app.upload_files
           WHERE robot_id = $1 AND robot_run_id = $2 AND file_id = 'capture-1'`,
          [r.robotId, run],
        );
        const id = upload.rows[0]?.id;
        if (id === undefined) throw new Error("no upload row");
        const k = `${staging(r)}${id}/1`;
        if (!(await keys(store, k)).includes(k)) throw new Error("no staging object");
        const obj = await getObject(store, k);
        obj.body[0] = (obj.body[0] ?? 0) ^ 0xff;
        await putObject(store, k, obj.body);
      },
    });
    expect(outcome).toMatchObject({
      kind: "rejected",
      reason: R.CHUNK_REJECT_REASON_STORAGE_ERROR,
      index: 0,
    });
    const cap = await captureRow(c, r.robotId, run, "capture-1");
    expect(cap?.state).toBe("listed");
    expect(await exists(store, cap?.object_key ?? "")).toBe(false);
    const again = await send(r, { runId: run, fileId: "capture-1", data, startIndex: 0 });
    expect(again).toEqual({ kind: "verified" });
    expect((await getObject(store, cap?.object_key ?? "")).body.equals(data)).toBe(true);
  });
});

describe("answers", () => {
  it("any chunk of a verified file is VERIFIED, also with a differing claimed hash (RD7)", async () => {
    const r = robot();
    const { up } = track(uploader(r));
    const run = newRunId();
    const data = payload(2 * MIB + 3, 50);
    const id = up.capture(run, { data, slot: "visual", output: "image" });
    await settled(up);
    const same = await send(r, { runId: run, fileId: id, data, startIndex: 1 });
    expect(same).toEqual({ kind: "verified" });
    const changed = await send(r, {
      runId: run,
      fileId: id,
      data,
      startIndex: 0,
      fault: { wrongFileHash: true },
    });
    expect(changed).toEqual({ kind: "verified" });
  });

  it("refuses more bytes than the entry lists with TOO_LARGE, recorded", async () => {
    const r = robot();
    const run = newRunId();
    const data = payload(1000, 60);
    await sendManifest(r, run, (b) => b.addFile(entry("capture-1", data)));
    const longer = Buffer.concat([data, Buffer.alloc(10)]);
    const outcome = await send(r, { runId: run, fileId: "capture-1", data: longer, startIndex: 0 });
    expect(outcome).toMatchObject({ kind: "rejected", reason: R.CHUNK_REJECT_REASON_TOO_LARGE });
    expect(
      (await refusals(c, r.robotId)).some(
        (x) => x.file_id === "capture-1" && x.reason === "TOO_LARGE",
      ),
    ).toBe(true);
  });

  it("an older manifest arriving late is VERIFIED and stores nothing", async () => {
    const r = robot();
    const run = newRunId();
    const old = new ManifestBuilder(run);
    old.addFile(entry("capture-1", payload(100, 70)));
    const m1 = old.pending();
    if (!m1) throw new Error("no manifest");
    const newer = new ManifestBuilder(run);
    newer.addFile(entry("capture-1", payload(100, 70)));
    newer.addFile(entry("capture-2", payload(100, 71)));
    const m2 = newer.pending();
    if (!m2) throw new Error("no manifest");
    expect(await send(r, { runId: run, fileId: m2.fileId, data: m2.bytes, startIndex: 0 })).toEqual(
      {
        kind: "verified",
      },
    );
    const runId = (await runRow(c, r.robotId, run))?.id;
    const prefix = `t/${r.tenantId}/robots/${r.robotId}/runs/${runId}/manifests/`;
    const before = await keys(store, prefix);
    expect(await send(r, { runId: run, fileId: m1.fileId, data: m1.bytes, startIndex: 0 })).toEqual(
      {
        kind: "verified",
      },
    );
    expect(await keys(store, prefix)).toEqual(before);
  });

  it("a refused manifest leaves no object behind", async () => {
    const r = robot();
    const run = newRunId();
    await sendManifest(r, run, (b) => b.addFile(entry("capture-1", payload(100, 80))));
    const runId = (await runRow(c, r.robotId, run))?.id;
    const prefix = `t/${r.tenantId}/robots/${r.robotId}/runs/${runId}/manifests/`;
    const before = await keys(store, prefix);
    const { outcome } = await sendManifest(r, run, (b) =>
      b.addFile(entry("capture-1", payload(100, 81))),
    );
    expect(outcome).toMatchObject({
      kind: "rejected",
      reason: R.CHUNK_REJECT_REASON_MANIFEST_CONFLICT,
    });
    expect(await keys(store, prefix)).toEqual(before);
    await until(async () => (await keys(store, staging(r))).length === 0);
  });
});

async function until(check: () => Promise<boolean> | boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 200));
  }
}
