// F-12 §6 against the real ingest (plan P4), with the dev override's short
// sweeper timings (INGEST_SWEEP_INTERVAL_S=2, INGEST_STAGING_IDLE_S=5,
// INGEST_ORPHAN_GRACE_S=5): an idle upload is reset and its staging deleted;
// an orphan staging folder older than the grace is deleted and a newer one
// kept; an abandoned run's listed objects are deleted. Synthetic data.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { S3Client } from "@aws-sdk/client-s3";
import { SEED } from "../db/fixtures/synthetic/tenants.js";
import {
  captureRow,
  clients,
  entry,
  exists,
  ingestHealthy,
  keys,
  newRunId,
  payload,
  putObject,
  s3,
  send,
  sendManifest,
  sleep,
  type Clients,
  type Fleet,
  type LinkRobot,
} from "./support.js";
import { seedUploadFleet } from "./support.js";

let c: Clients;
let fleet: Fleet;
let store: S3Client;

beforeAll(async () => {
  c = await clients();
  fleet = await seedUploadFleet(c, 2, "sweep");
  store = s3();
  await ingestHealthy();
});

afterAll(async () => {
  store?.destroy();
  await c?.close();
});

function robot(i: number): LinkRobot {
  const r = fleet.robots[i];
  if (!r) throw new Error("no robot");
  return r;
}

async function until(check: () => Promise<boolean>, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(500);
  }
}

describe("the sweeper (§6)", () => {
  it("resets an idle upload and deletes its staging objects", async () => {
    const r = robot(0);
    const run = newRunId();
    const data = payload(3 * 1024 * 1024, 1);
    const listed = await sendManifest(r, run, (b) => b.addFile(entry("capture-1", data)));
    expect(listed.outcome).toEqual({ kind: "verified" });
    const dropped = await send(r, {
      runId: run,
      fileId: "capture-1",
      data,
      startIndex: 0,
      fault: { dropAfterChunk: 1 },
    });
    expect(dropped).toMatchObject({ kind: "interrupted" });
    const upload = await c.superuser.query<{ id: string; next_index: number }>(
      "SELECT id, next_index FROM app.upload_files WHERE robot_id = $1 AND robot_run_id = $2 AND file_id = 'capture-1'",
      [r.robotId, run],
    );
    const id = upload.rows[0]?.id ?? "";
    expect(upload.rows[0]?.next_index).toBe(2);
    const prefix = `t/${r.tenantId}/staging/${id}/`;
    expect(await keys(store, prefix)).toHaveLength(2);
    await until(async () => {
      const row = await c.superuser.query<{ next_index: number }>(
        "SELECT next_index FROM app.upload_files WHERE id = $1",
        [id],
      );
      return row.rows[0]?.next_index === 0 && (await keys(store, prefix)).length === 0;
    });
    // The robot still holds the bytes: resuming at chunk 2 it is told
    // OUT_OF_ORDER with index 0, sends the file again and it verifies.
    expect(await send(r, { runId: run, fileId: "capture-1", data, startIndex: 2 })).toEqual({
      kind: "verified",
    });
  });

  it("deletes an orphan staging folder older than the grace and keeps a newer one", async () => {
    const r = robot(0);
    const old = `t/${r.tenantId}/staging/${randomUUID()}/0`;
    await putObject(store, old, Buffer.from("orphan (synthetic)"));
    await sleep(6_000);
    const newer = `t/${r.tenantId}/staging/${randomUUID()}/0`;
    await putObject(store, newer, Buffer.from("orphan (synthetic)"));
    await until(async () => !(await exists(store, old)), 15_000);
    // The newer folder is under 5 s old when the older one goes.
    expect(await exists(store, newer)).toBe(true);
    await until(async () => !(await exists(store, newer)), 20_000);
  });

  it("deletes the objects listed in a run abandoned when its robot is retired", async () => {
    const r = robot(1);
    const run = newRunId();
    const data = payload(1000, 3);
    const listed = await sendManifest(r, run, (b) => b.addFile(entry("capture-1", data)));
    expect(listed.outcome).toEqual({ kind: "verified" });
    const cap = await captureRow(c, r.robotId, run, "capture-1");
    if (!cap) throw new Error("no capture");
    // A complete object whose commit never happened (a crash after the PUT).
    await putObject(store, cap.object_key, data);
    await c.db.tx(
      { tenantId: r.tenantId, requestId: randomUUID(), actor: { kind: "system" } },
      (q) =>
        q.query(
          `UPDATE app.robots SET retired_at = now(), retired_by = $2, site_id = NULL,
             site_name_at_retire = 'Sweep site (synthetic)', current_certificate_id = NULL WHERE id = $1`,
          [r.robotId, fleet.personId],
        ),
      SEED,
    );
    const status = await c.superuser.query<{ data_status: string }>(
      "SELECT data_status FROM app.mission_runs WHERE id = $1",
      [cap.run_id],
    );
    expect(status.rows[0]?.data_status).toBe("abandoned");
    await until(async () => !(await exists(store, cap.object_key)), 20_000);
  });
});
