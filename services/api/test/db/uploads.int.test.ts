// F-12 (design §2–§8, plan P2): ingest's tables and entry points against the
// real database, as humanagi_ingest. Runs, manifests, checksums and units are
// synthetic test data (CLAUDE.md §5.2); the descriptors are the launch ones.
import { createHash, randomUUID } from "node:crypto";
import {
  abandonedCaptures,
  acceptManifest,
  commitCaptureFile,
  createCoreDb,
  openDedicatedClient,
  openUpload,
  recordChunk,
  recordRefusal,
  receivingUploads,
  resetUpload,
  sweepStale,
  type CoreDb,
  type DedicatedClient,
  type Scope,
} from "@humanagi/db";
import type { LiveBus, LiveEvent } from "@humanagi/shared/live";
import type { FileEntry, RunManifest } from "@humanagi/shared/manifest";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db } from "../../src/db/index.js";
import {
  newRequestId,
  resetTenantTables,
  SEED,
  seedTwoTenants,
  type Seeded,
} from "./fixtures/synthetic/tenants.js";
import { connect, dbConfig, expectSqlState } from "./support/connections.js";
import { assignKit, attachKit, ensureLaunchCatalogue, seedVisualKit } from "./support/sensors.js";

let superuser: pg.Client;
let platform: pg.Client;
let db: Db;
let ingest: CoreDb;
let sweeper: DedicatedClient;
let seed: Seeded;
let assignmentA: string;
let events: LiveEvent[];

const live: LiveBus = {
  publish: (event, tx) => {
    if (tx) tx.afterCommit(() => events.push(event));
    else events.push(event);
    return Promise.resolve();
  },
  subscribe: () => () => undefined,
  close: () => Promise.resolve(),
};

function scope(tenant: "A" | "B" = "A"): Scope {
  const t = seed[tenant];
  return {
    tenantId: t.tenantId,
    robotId: t.robotId,
    siteId: t.siteIds[0],
    correlationId: `test-${randomUUID()}`,
  };
}

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

function file(id: string, poi = "poi-1", slot = "visual", output = "image"): FileEntry {
  return {
    kind: "file",
    file_id: id,
    slot,
    output,
    poi,
    task: null,
    captured_at: "2026-12-19T12:42:07.120+02:00",
    pose: { frame: "map", x: 1, y: 2, heading: 90, map_version: 3, confidence: 0.9 },
    size: 10,
    sha256: sha(id),
    metadata: { exposure_ms: 8 },
  };
}

function manifest(runId: string, entries: RunManifest["entries"], final = false): RunManifest {
  return { schema: "humanagi.run-manifest.v1", run_id: runId, final, entries };
}

/** Opens a manifest upload and accepts `m`, as ingest does after read-back. */
async function send(m: RunManifest, s: Scope = scope()) {
  const streamId = randomUUID();
  const fileId = `manifest.${randomUUID().slice(0, 8)}`;
  const opened = await openUpload(ingest, s, {
    robotRunId: m.run_id,
    fileId,
    kind: "manifest",
    streamId,
  });
  if ("refused" in opened) throw new Error(opened.refused);
  const written: string[] = [];
  const result = await acceptManifest(ingest, live, s, {
    uploadId: opened.uploadId,
    streamId,
    siteId: s.siteId,
    manifest: m,
    sha256: createHash("sha256").update(JSON.stringify(m)).digest(),
    size: 100,
    fileId,
    writeObject: (key) => {
      written.push(key);
      return Promise.resolve();
    },
  });
  return { result, written };
}

/** Uploads a listed file's one chunk and commits it. */
async function upload(runId: string, fileId: string, s: Scope = scope()) {
  const streamId = randomUUID();
  const opened = await openUpload(ingest, s, {
    robotRunId: runId,
    fileId,
    kind: "capture",
    streamId,
  });
  if ("refused" in opened) return opened;
  await recordChunk(ingest, s, {
    uploadId: opened.uploadId,
    streamId,
    index: 0,
    sha256: Buffer.alloc(32),
    size: 10,
  });
  const capture = opened.capture;
  if (!capture) throw new Error("no capture");
  return commitCaptureFile(ingest, live, s, {
    uploadId: opened.uploadId,
    streamId,
    captureId: capture.id,
  });
}

async function rows<R extends object>(sql: string, params: unknown[] = []): Promise<R[]> {
  return (await superuser.query<R>(sql, params)).rows;
}

beforeAll(async () => {
  superuser = await connect("postgres");
  platform = await connect("humanagi_platform");
  db = createDb(dbConfig("humanagi_api"));
  ingest = createCoreDb(dbConfig("humanagi_ingest"), {
    tenantRole: "humanagi_ingest_rw",
    applicationName: "humanagi-ingest-test",
    max: 4,
  });
  sweeper = openDedicatedClient(dbConfig("humanagi_ingest"), {
    applicationName: "ingest-test-sweep",
  });
});

afterAll(async () => {
  await sweeper.close();
  await ingest.close();
  await db.close();
  await platform.end();
  await superuser.end();
});

beforeEach(async () => {
  events = [];
  await resetTenantTables(superuser);
  seed = await seedTwoTenants(platform, db);
  await ensureLaunchCatalogue(superuser);
  for (const key of ["A", "B"] as const) {
    const t = seed[key];
    const assignment = await assignKit(platform, await seedVisualKit(superuser), t.tenantId);
    await attachKit(
      db,
      { tenantId: t.tenantId, siteId: t.siteIds[0], robotId: t.robotId, personId: seed.persons.p1 },
      assignment,
    );
    if (key === "A") assignmentA = assignment;
  }
});

describe("tenancy", () => {
  it("ingest's role in tenant A reads A's robots and kits and nothing of B's uploads", async () => {
    const runB = randomUUID();
    expect((await send(manifest(runB, [file("img-1")]), scope("B"))).result).toMatchObject({
      outcome: "appended",
    });
    const seen = await ingest.tx(
      { tenantId: seed.A.tenantId, requestId: newRequestId(), actor: { kind: "system" } },
      async (q) => ({
        runs: await q.query("SELECT id FROM app.mission_runs"),
        captures: await q.query("SELECT id FROM app.captures"),
        robots: await q.query<{ id: string }>("SELECT id FROM app.robots"),
        attachments: await q.query("SELECT id FROM app.sensor_attachments"),
      }),
      SEED,
    );
    expect(seen.runs).toEqual([]);
    expect(seen.captures).toEqual([]);
    expect(seen.robots.map((r) => r.id)).toEqual([seed.A.robotId]);
    expect(seen.attachments).toHaveLength(1);
  });

  it("api's role reads its own tenant's uploads only", async () => {
    await send(manifest(randomUUID(), [file("img-1")]), scope("A"));
    await send(manifest(randomUUID(), [file("img-1")]), scope("B"));
    const seen = await db.tx(
      { tenantId: seed.A.tenantId, requestId: newRequestId(), actor: { kind: "system" } },
      (q) => q.query<{ tenant_id: string }>("SELECT tenant_id FROM app.captures"),
    );
    expect(seen.map((r) => r.tenant_id)).toEqual([seed.A.tenantId]);
  });
});

describe("acceptManifest (§2, §3)", () => {
  it("creates the run with the robot's kit and lists its captures with resolved sensors", async () => {
    const runId = randomUUID();
    const { result, written } = await send(
      manifest(runId, [file("img-1"), file("th-1", "poi-2", "thermal", "radiometric_frame")]),
    );
    expect(result).toMatchObject({ outcome: "appended", lostObjectKeys: [] });
    const runs = await rows<{
      id: string;
      assignment_id: string;
      data_status: string;
      site_id: string;
    }>(
      "SELECT id, assignment_id, data_status, site_id FROM app.mission_runs WHERE robot_run_id = $1",
      [runId],
    );
    expect(runs).toEqual([
      expect.objectContaining({
        assignment_id: assignmentA,
        data_status: "awaiting_files",
        site_id: seed.A.siteIds[0],
      }),
    ]);
    const caps = await rows<{
      file_id: string;
      descriptor_version: string;
      content_type: string;
      state: string;
      captured_at: Date;
    }>(
      "SELECT file_id, descriptor_version, content_type, state, captured_at FROM app.captures ORDER BY file_id",
    );
    expect(
      caps.map((c) => ({
        file_id: c.file_id,
        descriptor_version: c.descriptor_version,
        content_type: c.content_type,
        state: c.state,
      })),
    ).toEqual([
      { file_id: "img-1", descriptor_version: "1.1", content_type: "image/jpeg", state: "listed" },
      {
        file_id: "th-1",
        descriptor_version: "1.0",
        content_type: "application/octet-stream",
        state: "listed",
      },
    ]);
    expect(caps[0]?.captured_at.toISOString()).toBe("2026-12-19T10:42:07.120Z");
    expect(written).toEqual([
      `t/${seed.A.tenantId}/robots/${seed.A.robotId}/runs/${runs[0]?.id}/manifests/1.json`,
    ]);
    expect(events.map((e) => e.type)).toEqual(["robot.captures.changed"]);
  });

  it("refuses a first manifest when no kit is attached, and writes no run", async () => {
    await superuser.query(
      "UPDATE app.sensor_attachments SET detached_at = now(), detached_by = $2, detach_reason = 'detached' WHERE robot_id = $1",
      [seed.A.robotId, seed.persons.p1],
    );
    const runId = randomUUID();
    expect((await send(manifest(runId, [file("img-1")]))).result).toEqual({
      refused: "SENSOR_NOT_ATTACHED",
    });
    expect(await rows("SELECT id FROM app.mission_runs")).toEqual([]);
    expect(await rows<{ next_index: number }>("SELECT next_index FROM app.upload_files")).toEqual([
      { next_index: 0 },
    ]);
  });

  it("refuses a slot or output the kit doesn't have, and writes nothing", async () => {
    for (const entry of [
      file("x-1", "poi-1", "acoustic", "acoustic_map"),
      file("x-2", "poi-1", "visual", "nope"),
    ]) {
      expect((await send(manifest(randomUUID(), [entry]))).result).toEqual({
        refused: "SENSOR_NOT_ATTACHED",
      });
    }
    expect(await rows("SELECT id FROM app.mission_runs")).toEqual([]);
  });

  it("answers a repeated or older manifest as a duplicate and stores nothing", async () => {
    const runId = randomUUID();
    const first = manifest(runId, [file("img-1")]);
    const second = manifest(runId, [file("img-1"), file("img-2")]);
    await send(first);
    await send(second);
    expect((await send(second)).result).toMatchObject({ outcome: "duplicate" });
    // The robot re-sends its timestamp in another offset: the same instant.
    const shifted = manifest(runId, [
      { ...file("img-1"), captured_at: "2026-12-19T10:42:07.120Z" },
    ]);
    expect((await send(shifted)).result).toMatchObject({ outcome: "duplicate" });
    expect(await rows("SELECT seq FROM app.run_manifests ORDER BY seq")).toEqual([
      { seq: 1 },
      { seq: 2 },
    ]);
  });

  it("refuses a manifest that changes or drops an accepted entry", async () => {
    const runId = randomUUID();
    await send(manifest(runId, [file("img-1"), file("img-2")]));
    const changed = manifest(runId, [{ ...file("img-1"), size: 11 }, file("img-2")]);
    expect((await send(changed)).result).toEqual({ refused: "MANIFEST_CONFLICT" });
    const dropped = manifest(runId, [file("img-2"), file("img-3")]);
    expect((await send(dropped)).result).toEqual({ refused: "MANIFEST_CONFLICT" });
  });

  it("keeps resolving against the run's kit after it is detached, and records the change", async () => {
    const runId = randomUUID();
    await send(manifest(runId, [file("img-1")]));
    await superuser.query(
      "UPDATE app.sensor_attachments SET detached_at = now(), detached_by = $2, detach_reason = 'detached' WHERE robot_id = $1",
      [seed.A.robotId, seed.persons.p1],
    );
    expect((await send(manifest(runId, [file("img-1"), file("img-2")]))).result).toMatchObject({
      outcome: "appended",
    });
    expect(await rows("SELECT kit_changed FROM app.mission_runs")).toEqual([{ kit_changed: true }]);
    expect(
      await rows("SELECT count(*)::int AS n FROM app.captures WHERE assignment_id = $1", [
        assignmentA,
      ]),
    ).toEqual([{ n: 2 }]);
  });

  it("creates one run when two first manifests race", async () => {
    const runId = randomUUID();
    const m = manifest(runId, [file("img-1")]);
    const results = await Promise.all([send(m), send(m)]);
    expect(results.map((r) => (r.result as { outcome: string }).outcome).sort()).toEqual([
      "appended",
      "duplicate",
    ]);
    expect(await rows("SELECT id FROM app.mission_runs")).toHaveLength(1);
  });

  it("refuses passing 1,000 file entries in a run", async () => {
    const entries = Array.from({ length: 1001 }, (_, i) => file(`img-${i}`));
    expect((await send(manifest(randomUUID(), entries))).result).toEqual({ refused: "TOO_LARGE" });
  });
});

describe("committing files (§4.3, §5)", () => {
  it("writes the verified capture, its ready row and the run's status in one transaction", async () => {
    const runId = randomUUID();
    const s = scope();
    await send(manifest(runId, [file("img-1"), file("img-2")], true), s);
    expect(await upload(runId, "img-1", s)).toBe("verified");
    expect(await rows("SELECT data_status FROM app.mission_runs")).toEqual([
      { data_status: "awaiting_files" },
    ]);
    expect(await upload(runId, "img-2", s)).toBe("verified");
    expect(await rows("SELECT data_status FROM app.mission_runs")).toEqual([
      { data_status: "all_accounted_for" },
    ]);
    const ready = await rows<{ correlation_id: string }>(
      "SELECT correlation_id FROM app.analysis_ready",
    );
    expect(ready).toHaveLength(2);
    expect(ready.every((r) => r.correlation_id === s.correlationId)).toBe(true);
    expect(await rows("SELECT 1 FROM app.upload_chunks")).toEqual([]);
  });

  it("leaves a final run all_accounted_for when its last two files commit at once", async () => {
    const runId = randomUUID();
    await send(manifest(runId, [file("img-1"), file("img-2")], true));
    expect(await Promise.all([upload(runId, "img-1"), upload(runId, "img-2")])).toEqual([
      "verified",
      "verified",
    ]);
    expect(await rows("SELECT data_status FROM app.mission_runs")).toEqual([
      { data_status: "all_accounted_for" },
    ]);
  });

  it("refuses every write of a stream that lost the token", async () => {
    const runId = randomUUID();
    const s = scope();
    await send(manifest(runId, [file("img-1")]), s);
    const old = randomUUID();
    const opened = await openUpload(ingest, s, {
      robotRunId: runId,
      fileId: "img-1",
      kind: "capture",
      streamId: old,
    });
    if ("refused" in opened || !opened.capture) throw new Error("not opened");
    await openUpload(ingest, s, {
      robotRunId: runId,
      fileId: "img-1",
      kind: "capture",
      streamId: randomUUID(),
    });
    expect(
      await recordChunk(ingest, s, {
        uploadId: opened.uploadId,
        streamId: old,
        index: 0,
        sha256: Buffer.alloc(32),
        size: 1,
      }),
    ).toBe("superseded");
    expect(
      await commitCaptureFile(ingest, live, s, {
        uploadId: opened.uploadId,
        streamId: old,
        captureId: opened.capture.id,
      }),
    ).toBe("superseded");
    expect(await rows("SELECT state FROM app.captures")).toEqual([{ state: "listed" }]);
  });

  it("refuses acceptManifest and resetUpload from a stream that lost the token", async () => {
    const s = scope();
    const runId = randomUUID();
    const fileId = "manifest.stale";
    const old = randomUUID();
    const opened = await openUpload(ingest, s, {
      robotRunId: runId,
      fileId,
      kind: "manifest",
      streamId: old,
    });
    if ("refused" in opened) throw new Error(opened.refused);
    await openUpload(ingest, s, {
      robotRunId: runId,
      fileId,
      kind: "manifest",
      streamId: randomUUID(),
    });
    const accept = (m: RunManifest) =>
      acceptManifest(ingest, live, s, {
        uploadId: opened.uploadId,
        streamId: old,
        siteId: s.siteId,
        manifest: m,
        sha256: createHash("sha256").update(JSON.stringify(m)).digest(),
        size: 100,
        fileId,
        writeObject: () => Promise.resolve(),
      });
    // An acceptable manifest, and one refused (its reset is guarded too).
    expect(await accept(manifest(runId, [file("img-1")]))).toBe("superseded");
    expect(
      await accept(
        manifest(
          runId,
          Array.from({ length: 1001 }, (_, i) => file(`img-${i}`)),
        ),
      ),
    ).toBe("superseded");
    expect(await resetUpload(ingest, s, { uploadId: opened.uploadId, streamId: old })).toBe(
      "superseded",
    );
    expect(await rows("SELECT 1 FROM app.mission_runs WHERE robot_run_id = $1", [runId])).toEqual(
      [],
    );
    expect(
      await rows("SELECT state FROM app.upload_files WHERE id = $1", [opened.uploadId]),
    ).toEqual([{ state: "receiving" }]);
  });

  it("leaves no capture change, ready row or status change when the commit fails", async () => {
    const runId = randomUUID();
    const s = scope();
    await send(manifest(runId, [file("img-1")], true), s);
    const streamId = randomUUID();
    const opened = await openUpload(ingest, s, {
      robotRunId: runId,
      fileId: "img-1",
      kind: "capture",
      streamId,
    });
    if ("refused" in opened || !opened.capture) throw new Error("not opened");
    // The live event is the commit's last write: failing it rolls back everything before it.
    const failing: LiveBus = {
      ...live,
      publish: () => Promise.reject(new Error("forced failure (synthetic)")),
    };
    await expect(
      commitCaptureFile(ingest, failing, s, {
        uploadId: opened.uploadId,
        streamId,
        captureId: opened.capture.id,
      }),
    ).rejects.toThrow("forced failure");
    expect(await rows("SELECT state FROM app.captures")).toEqual([{ state: "listed" }]);
    expect(await rows("SELECT 1 FROM app.analysis_ready")).toEqual([]);
    expect(await rows("SELECT data_status FROM app.mission_runs")).toEqual([
      { data_status: "awaiting_files" },
    ]);
    expect(
      await rows("SELECT state FROM app.upload_files WHERE id = $1", [opened.uploadId]),
    ).toEqual([{ state: "receiving" }]);
    // The same stream can still commit.
    expect(
      await commitCaptureFile(ingest, live, s, {
        uploadId: opened.uploadId,
        streamId,
        captureId: opened.capture.id,
      }),
    ).toBe("verified");
  });

  it("finishes a run whose remaining file is declared lost, and returns its object key", async () => {
    const runId = randomUUID();
    await send(manifest(runId, [file("img-1"), file("img-2")]));
    await upload(runId, "img-1");
    const { result } = await send(
      manifest(
        runId,
        [file("img-1"), file("img-2"), { kind: "lost", file_id: "img-2", reason: "Disk error" }],
        true,
      ),
    );
    expect(result).toMatchObject({ outcome: "appended" });
    expect((result as { lostObjectKeys: string[] }).lostObjectKeys).toHaveLength(1);
    expect(await rows("SELECT data_status FROM app.mission_runs")).toEqual([
      { data_status: "all_accounted_for" },
    ]);
    expect(await upload(runId, "img-2")).toEqual({ refused: "NOT_LISTED" });
  });

  it("refuses a data file of an unknown run or not listed", async () => {
    expect(await upload(randomUUID(), "img-1")).toEqual({ refused: "UNKNOWN_RUN" });
    const runId = randomUUID();
    await send(manifest(runId, [file("img-1")]));
    expect(await upload(runId, "img-9")).toEqual({ refused: "NOT_LISTED" });
  });
});

describe("retirement and the sweeper (§5, §6)", () => {
  it("abandons a retired robot's open runs and returns their listed objects", async () => {
    const runId = randomUUID();
    const since = new Date(Date.now() - 60_000);
    await send(manifest(runId, [file("img-1")]));
    await db.tx(
      {
        tenantId: seed.A.tenantId,
        requestId: newRequestId(),
        personId: seed.persons.p1,
        actor: { kind: "person" },
      },
      (q) =>
        q.query(
          `UPDATE app.robots SET retired_at = now(), retired_by = $2, site_id = NULL,
             site_name_at_retire = 'Plant A1', current_certificate_id = NULL WHERE id = $1`,
          [seed.A.robotId, seed.persons.p1],
        ),
      SEED,
    );
    expect(await rows("SELECT data_status FROM app.mission_runs")).toEqual([
      { data_status: "abandoned" },
    ]);
    const keys = await abandonedCaptures(sweeper, since);
    expect(keys).toEqual([
      { tenantId: seed.A.tenantId, objectKey: expect.stringMatching(/\/raw\//) as string },
    ]);
  });

  it("resets idle uploads, lists every tenant's receiving uploads, and expires old refusals", async () => {
    const runId = randomUUID();
    const s = scope();
    await send(manifest(runId, [file("img-1")]), s);
    const streamId = randomUUID();
    const opened = await openUpload(ingest, s, {
      robotRunId: runId,
      fileId: "img-1",
      kind: "capture",
      streamId,
    });
    if ("refused" in opened) throw new Error("not opened");
    await recordChunk(ingest, s, {
      uploadId: opened.uploadId,
      streamId,
      index: 0,
      sha256: Buffer.alloc(32),
      size: 1,
    });
    const receiving = await receivingUploads(sweeper);
    expect(receiving).toEqual(
      expect.arrayContaining([
        { tenantId: seed.A.tenantId, uploadId: opened.uploadId },
        { tenantId: seed.B.tenantId, uploadId: null },
      ]),
    );
    await superuser.query("UPDATE app.upload_files SET last_chunk_at = now() - interval '2 days'");
    await recordRefusal(ingest, live, s, {
      robotRunId: "not-a-uuid",
      fileId: "f",
      reason: "UNKNOWN_RUN",
      runId: null,
    });
    await superuser.query("UPDATE app.upload_refusals SET last_at = now() - interval '31 days'");
    expect(await sweepStale(sweeper, 86_400)).toEqual([
      { tenantId: seed.A.tenantId, uploadId: opened.uploadId },
    ]);
    expect(
      await rows("SELECT next_index FROM app.upload_files WHERE id = $1", [opened.uploadId]),
    ).toEqual([{ next_index: 0 }]);
    expect(await rows("SELECT 1 FROM app.upload_chunks")).toEqual([]);
    expect(await rows("SELECT 1 FROM app.upload_refusals")).toEqual([]);
  });
});

describe("the sweeper and idle uploads with no chunk (§6, drift report 2026-12-21)", () => {
  it("resets an idle upload at index 0 once per idle period; opening a stream counts as activity", async () => {
    const s = scope();
    const runId = randomUUID();
    await send(manifest(runId, [file("img-1")]), s);
    const open = () =>
      openUpload(ingest, s, {
        robotRunId: runId,
        fileId: "img-1",
        kind: "capture",
        streamId: randomUUID(),
      });
    const opened = await open();
    if ("refused" in opened) throw new Error(opened.refused);
    const idle =
      "UPDATE app.upload_files SET last_chunk_at = now() - interval '2 days' WHERE id = $1";
    await superuser.query(idle, [opened.uploadId]);
    expect(await sweepStale(sweeper, 86_400)).toEqual([
      { tenantId: seed.A.tenantId, uploadId: opened.uploadId },
    ]);
    // Visited again only after another idle period.
    expect(await sweepStale(sweeper, 86_400)).toEqual([]);
    // A robot that opens a stream on an idle upload is not swept from under it.
    await superuser.query(idle, [opened.uploadId]);
    await open();
    expect(await sweepStale(sweeper, 86_400)).toEqual([]);
  });
});

describe("refusals (§4.6)", () => {
  it("records a run-less refusal with a text run ID and clears a file's refusal when it verifies", async () => {
    const s = scope();
    await recordRefusal(ingest, live, s, {
      robotRunId: "not-a-uuid",
      fileId: "img-1",
      reason: "UNKNOWN_RUN",
      runId: null,
    });
    await recordRefusal(ingest, live, s, {
      robotRunId: "not-a-uuid",
      fileId: "img-1",
      reason: "UNKNOWN_RUN",
      runId: null,
    });
    expect(await rows("SELECT robot_run_id, count FROM app.upload_refusals")).toEqual([
      { robot_run_id: "not-a-uuid", count: 2 },
    ]);
    const runId = randomUUID();
    await send(manifest(runId, [file("img-1")]), s);
    await recordRefusal(ingest, live, s, {
      robotRunId: runId,
      fileId: "img-1",
      reason: "FILE_SHA256_MISMATCH",
      runId: null,
    });
    expect(await upload(runId, "img-1", s)).toBe("verified");
    expect(await rows("SELECT reason FROM app.upload_refusals")).toEqual([
      { reason: "UNKNOWN_RUN" },
    ]);
  });
});

describe("refusals of a known run (§4.6, found in P5)", () => {
  it("records the run found by the robot's run ID, and clears the refusal when the run ends", async () => {
    const s = scope();
    const runId = randomUUID();
    await send(manifest(runId, [file("img-1")]), s);
    await recordRefusal(ingest, live, s, {
      robotRunId: runId,
      fileId: "img-1",
      reason: "FILE_SHA256_CONFLICT",
      runId: null,
    });
    const run = await rows<{ id: string }>(
      "SELECT id FROM app.mission_runs WHERE robot_run_id = $1",
      [runId],
    );
    expect(await rows("SELECT run_id FROM app.upload_refusals")).toEqual([{ run_id: run[0]?.id }]);
    // The robot declares the file lost and finishes the run: the run ends, its refusals go.
    await send(
      manifest(
        runId,
        [file("img-1"), { kind: "lost", file_id: "img-1", reason: "differs (synthetic)" }],
        true,
      ),
      s,
    );
    expect(
      await rows("SELECT data_status FROM app.mission_runs WHERE id = $1", [run[0]?.id]),
    ).toEqual([{ data_status: "all_accounted_for" }]);
    expect(await rows("SELECT 1 FROM app.upload_refusals")).toEqual([]);
  });
});

describe("refusals of a run's manifests (§4.6)", () => {
  it("clears them when the robot resends a manifest already stored (a duplicate)", async () => {
    const s = scope();
    const runId = randomUUID();
    const m = manifest(runId, [file("img-1")]);
    expect((await send(m, s)).result).toMatchObject({ outcome: "appended" });
    await recordRefusal(ingest, live, s, {
      robotRunId: runId,
      fileId: "manifest.refused",
      reason: "MANIFEST_INVALID",
      runId: null,
    });
    expect(await rows("SELECT file_id FROM app.upload_refusals")).toEqual([
      { file_id: "manifest.refused" },
    ]);
    events = [];
    expect((await send(m, s)).result).toMatchObject({ outcome: "duplicate" });
    expect(await rows("SELECT 1 FROM app.upload_refusals")).toEqual([]);
    expect(events.map((e) => e.type)).toEqual(["robot.captures.changed"]);
  });
});

describe("immutability (§5)", () => {
  it("refuses changing a manifest, a verified capture, or a relayed ready row", async () => {
    const runId = randomUUID();
    await send(manifest(runId, [file("img-1")]));
    await upload(runId, "img-1");
    for (const sql of [
      "UPDATE app.run_manifests SET final = true",
      "DELETE FROM app.run_manifests",
      "UPDATE app.captures SET poi_ref = 'x'",
      "DELETE FROM app.analysis_ready",
    ]) {
      const err = await expectSqlState(superuser.query(sql), "P0001");
      expect(err.hint, sql).toBe("humanagi:immutable");
    }
    await superuser.query("UPDATE app.analysis_ready SET relayed_at = now()");
    const err = await expectSqlState(
      superuser.query("UPDATE app.analysis_ready SET relayed_at = now()"),
      "P0001",
    );
    expect(err.hint).toBe("humanagi:immutable");
  });
});
