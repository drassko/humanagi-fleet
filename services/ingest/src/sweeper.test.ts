// The sweeper (F-12 §6) against in-memory storage and scripted definer
// functions: idle uploads, orphan staging folders (list first, read second,
// grace) and abandoned captures. Synthetic IDs only.
import { describe, expect, it } from "vitest";
import { createLogger } from "@humanagi/shared";
import { MemoryStorage } from "../test/fakes.js";
import { Stats } from "./stats.js";
import { Sweeper, type SweepDb } from "./sweeper.js";

const T1 = "00000000-0000-4000-8000-0000000000a1";
const T2 = "00000000-0000-4000-8000-0000000000a2";
const log = createLogger("ingest-test", { write: () => undefined });
const HOUR = 3600 * 1000;

function storageWith(objects: Record<string, number>): MemoryStorage {
  const s = new MemoryStorage();
  for (const [key, age] of Object.entries(objects)) {
    s.objects.set(key, { body: Buffer.from("x"), modified: new Date(Date.now() - age) });
  }
  return s;
}

function sweeper(db: Partial<SweepDb>, storage: MemoryStorage): Sweeper {
  return new Sweeper({
    db: {
      sweepStale: () => Promise.resolve([]),
      receivingUploads: () => Promise.resolve([]),
      abandonedCaptures: () => Promise.resolve([]),
      ...db,
    },
    storage,
    stats: new Stats(),
    log,
    intervalS: 600,
    idleS: 86_400,
    graceS: 3_600,
  });
}

describe("Sweeper", () => {
  it("deletes the staging of uploads the database reset", async () => {
    const storage = storageWith({ [`t/${T1}/staging/u1/0`]: 0, [`t/${T1}/staging/u2/0`]: 0 });
    const idle: number[] = [];
    const s = sweeper(
      {
        sweepStale: (secs) => {
          idle.push(secs);
          return Promise.resolve([{ tenantId: T1, uploadId: "u1" }]);
        },
        receivingUploads: () => Promise.resolve([{ tenantId: T1, uploadId: "u2" }]),
      },
      storage,
    );
    expect(s.stagingFolders()).toBeNull();
    expect(await s.pass()).toEqual({ reset: 1, orphans: 0, abandoned: 0, staging: 1 });
    expect(s.stagingFolders()).toBe(1);
    expect(idle).toEqual([86_400]);
    expect(storage.keys(`t/${T1}/staging/`)).toEqual([`t/${T1}/staging/u2/0`]);
  });

  it("deletes an orphan folder older than the grace, keeps a newer one and one in progress", async () => {
    const storage = storageWith({
      [`t/${T1}/staging/old/0`]: 2 * HOUR,
      [`t/${T1}/staging/new/0`]: 2 * HOUR,
      [`t/${T1}/staging/new/1`]: 60_000, // its newest object is recent
      [`t/${T2}/staging/busy/0`]: 5 * HOUR,
    });
    const s = sweeper(
      {
        receivingUploads: () =>
          Promise.resolve([
            { tenantId: T1, uploadId: null },
            { tenantId: T2, uploadId: "busy" },
          ]),
      },
      storage,
    );
    // Three folders listed, one orphan deleted: two staging folders left.
    expect(await s.pass()).toMatchObject({ orphans: 1, staging: 2 });
    expect(storage.objects.has(`t/${T1}/staging/old/0`)).toBe(false);
    expect(storage.objects.has(`t/${T1}/staging/new/0`)).toBe(true);
    expect(storage.objects.has(`t/${T2}/staging/busy/0`)).toBe(true);
  });

  it("never deletes an upload that started between the listing and the second read", async () => {
    const storage = storageWith({ [`t/${T1}/staging/racer/0`]: 2 * HOUR });
    let reads = 0;
    const s = sweeper(
      {
        receivingUploads: () => {
          reads += 1;
          return Promise.resolve(
            reads === 1
              ? [{ tenantId: T1, uploadId: null }]
              : [{ tenantId: T1, uploadId: "racer" }],
          );
        },
      },
      storage,
    );
    await s.pass();
    expect(storage.objects.has(`t/${T1}/staging/racer/0`)).toBe(true);
  });

  it("deletes abandoned captures since the last pass (24 h back at first)", async () => {
    const key = `t/${T1}/robots/r/runs/x/raw/c`;
    const storage = storageWith({ [key]: 0 });
    const since: Date[] = [];
    const s = sweeper(
      {
        abandonedCaptures: (d) => {
          since.push(d);
          return Promise.resolve(since.length === 1 ? [{ tenantId: T1, objectKey: key }] : []);
        },
      },
      storage,
    );
    await s.pass();
    await s.pass();
    expect(storage.objects.has(key)).toBe(false);
    expect(Date.now() - (since[0]?.getTime() ?? 0)).toBeGreaterThan(23 * HOUR);
    expect(Date.now() - (since[1]?.getTime() ?? 0)).toBeLessThan(HOUR);
  });

  it("never throws: a failed pass is logged and the next one retries", async () => {
    const s = sweeper(
      { sweepStale: () => Promise.reject(new Error("db down")) },
      new MemoryStorage(),
    );
    expect(await s.pass()).toBeUndefined();
  });
});
