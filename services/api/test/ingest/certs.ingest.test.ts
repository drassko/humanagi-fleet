// F-12 §7 against the real ingest (plan P4): a revoked certificate closes an
// open stream with UNAUTHENTICATED within 60 s; a certificate that is not the
// robot's current one is refused at connection; with PostgreSQL stopped,
// ingest fails closed — streams close with UNAVAILABLE within 60 s — and
// uploads succeed again after it restarts. Synthetic robots and payloads.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  certificatesChanged,
  clients,
  docker,
  entry,
  GRPC as status,
  ingestHealthy,
  ingestLogs,
  issueFor,
  newRunId,
  payload,
  revoke,
  send,
  sendManifest,
  sleep,
  type Clients,
  type Fleet,
  type LinkRobot,
} from "./support.js";
import { seedUploadFleet } from "./support.js";

let c: Clients | undefined;
let fleet: Fleet;

beforeAll(async () => {
  c = await clients();
  fleet = await seedUploadFleet(c, 3, "certs");
  await ingestHealthy();
});

afterAll(async () => {
  await c?.close();
});

function robot(i: number): LinkRobot {
  const r = fleet.robots[i];
  if (!r) throw new Error("no robot");
  return r;
}

/**
 * Waits for ingest to log a stream of the robot closed for `reason`, at most
 * `limitMs` after `fromMs`; returns how long after `fromMs` it was logged.
 */
async function closedWithin(
  robotId: string,
  reason: string,
  sinceIso: string,
  fromMs: number,
  limitMs: number,
): Promise<number> {
  while (Date.now() - fromMs < limitMs) {
    const closed = ingestLogs(sinceIso).some(
      (l) =>
        l["event"] === "ingest.stream.closed" &&
        l["reason"] === reason &&
        l["robot_id"] === robotId,
    );
    if (closed) return Date.now() - fromMs;
    await sleep(500);
  }
  throw new Error(`no stream of ${robotId} closed for ${reason} within ${limitMs} ms`);
}

/** Retries until PostgreSQL accepts connections again, then opens the clients. */
async function reopen(): Promise<Clients> {
  for (;;) {
    try {
      return await clients();
    } catch {
      await sleep(1_000);
    }
  }
}

describe("certificates (§7)", () => {
  it("a certificate revoked mid-upload closes the stream with UNAUTHENTICATED within 60 s", async () => {
    const r = robot(0);
    const db = c;
    if (!db) throw new Error("no clients");
    const run = newRunId();
    const data = payload(3 * 1024 * 1024, 1);
    await sendManifest(r, run, (b) => b.addFile(entry("capture-1", data)));
    let waited = -1;
    const since = new Date().toISOString();
    const outcome = await send(r, {
      runId: run,
      fileId: "capture-1",
      data,
      startIndex: 0,
      afterReceived: async (i) => {
        if (i !== 0) return;
        // The stream stays open, as on a slow link, while the certificate is revoked.
        await revoke(db, r.robotId);
        await certificatesChanged(r);
        waited = await closedWithin(r.robotId, "certificate", since, Date.now(), 60_000);
      },
    });
    expect(waited).toBeGreaterThanOrEqual(0);
    expect(outcome).toMatchObject({ kind: "interrupted", code: status.UNAUTHENTICATED });
  });

  it("a certificate that is not the robot's current one is refused at connection", async () => {
    const r = robot(1);
    // A second certificate for the same robot, never stored as current.
    const other = await issueFor(r.tenantId, r.robotId);
    const outcome = await send(
      { ...r, files: other.files },
      { runId: newRunId(), fileId: "capture-1", data: Buffer.from("x"), startIndex: 0 },
    );
    expect(outcome).toMatchObject({ kind: "interrupted", code: status.UNAUTHENTICATED });
  });
});

describe("a PostgreSQL stop (ADR-0045 note: ingest fails closed)", () => {
  it("closes streams with UNAVAILABLE within 60 s, and uploads succeed after the restart", async () => {
    const r = robot(2);
    const run = newRunId();
    const data = payload(2 * 1024 * 1024, 2);
    await sendManifest(r, run, (b) => b.addFile(entry("capture-1", data)));
    await c?.close();
    c = undefined; // closed: afterAll must not close it again
    let waited = -1;
    const since = new Date().toISOString();
    try {
      const outcome = await send(r, {
        runId: run,
        fileId: "capture-1",
        data,
        startIndex: 0,
        afterReceived: async (i) => {
          if (i !== 0) return;
          // The list goes stale 60 s after its last load (before the stop), and
          // staleness is checked every second: 62 s allows for the check and logging.
          const stoppedAt = Date.now();
          docker("stop", "postgres");
          waited = await closedWithin(r.robotId, "outage", since, stoppedAt, 62_000);
        },
      });
      // The certificate list goes stale at most 60 s after its last load: ingest fails closed.
      expect(waited).toBeGreaterThanOrEqual(0);
      expect(outcome).toMatchObject({ kind: "interrupted", code: status.UNAVAILABLE });
      // A new stream is refused while the list is stale.
      const refused = await send(r, { runId: run, fileId: "capture-1", data, startIndex: 0 });
      expect(refused).toMatchObject({ kind: "interrupted", code: status.UNAVAILABLE });
    } finally {
      docker("start", "postgres");
    }
    c = await reopen();
    await ingestHealthy(120_000);
    const again = await send(r, { runId: run, fileId: "capture-1", data, startIndex: 0 });
    expect(again).toEqual({ kind: "verified" });
  });
});
