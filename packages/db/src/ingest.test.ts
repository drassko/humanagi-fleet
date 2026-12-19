import { describe, expect, it } from "vitest";
import type { RunManifest } from "@humanagi/shared/manifest";
import type { LiveBus } from "@humanagi/shared/live";
import type { CoreDb, TenantContext } from "./core.js";
import type { Query, TxOptions } from "./audited-tx.js";
import {
  acceptManifest,
  commitCaptureFile,
  openUpload,
  recordChunk,
  resetUpload,
  sweepStale,
  type Scope,
} from "./ingest.js";
import type { DedicatedClient } from "./robot-link.js";

const SCOPE: Scope = {
  tenantId: "7e000000-0000-4000-8000-000000000001",
  robotId: "0b000000-0000-4000-8000-000000000001",
  siteId: "51000000-0000-4000-8000-000000000001",
  correlationId: "ingest-1",
};
const RUN_ID = "0c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f";
const STREAM = "5e000000-0000-4000-8000-000000000001";

type Answer = (sql: string, params: unknown[]) => unknown[] | undefined;

/** A core whose queries are answered by `answer` (first match wins; default: no rows). */
function scriptedCore(answer: Answer = () => undefined): {
  core: CoreDb;
  calls: { ctx: TenantContext; options?: TxOptions; sql: string[] }[];
} {
  const calls: { ctx: TenantContext; options?: TxOptions; sql: string[] }[] = [];
  const core = {
    tx: async <T>(ctx: TenantContext, fn: (q: Query) => Promise<T>, options?: TxOptions) => {
      const call = { ctx, ...(options ? { options } : {}), sql: [] as string[] };
      calls.push(call);
      const q: Query = {
        query: <R extends object>(sql: string, params: unknown[] = []) => {
          call.sql.push(sql);
          return Promise.resolve((answer(sql, params) ?? []) as R[]);
        },
        audit: () => ({ seq: 0n }),
        afterCommit: () => undefined,
        afterAudit: () => undefined,
      };
      return fn(q);
    },
  } as unknown as CoreDb;
  return { core, calls };
}

const live: LiveBus = { publish: () => Promise.resolve() } as unknown as LiveBus;

function manifest(): RunManifest {
  return {
    schema: "humanagi.run-manifest.v1",
    run_id: RUN_ID,
    final: false,
    entries: [
      {
        kind: "file",
        file_id: "img-0001",
        slot: "visual",
        output: "image",
        poi: "poi-1",
        task: null,
        captured_at: "2026-12-19T12:42:07.120+02:00",
        pose: null,
        size: 10,
        sha256: "a".repeat(64),
        metadata: {},
      },
    ],
  };
}

describe("every entry point", () => {
  it("runs as the robot, with the fixed exempt reason and the stream's correlation ID", async () => {
    const { core, calls } = scriptedCore();
    await recordChunk(core, SCOPE, {
      uploadId: "u1",
      streamId: STREAM,
      index: 0,
      sha256: Buffer.alloc(32),
      size: 1,
    });
    expect(calls[0]?.options?.auditExempt).toBe("robot uploads (F-12)");
    expect(calls[0]?.ctx.actor).toEqual({ kind: "robot", robotId: SCOPE.robotId });
    expect(calls[0]?.ctx.requestId).toBe("ingest-1");
  });
});

describe("the stream token", () => {
  it("recordChunk is superseded when the guarded update touches no row", async () => {
    const { core, calls } = scriptedCore();
    const result = await recordChunk(core, SCOPE, {
      uploadId: "u1",
      streamId: STREAM,
      index: 3,
      sha256: Buffer.alloc(32),
      size: 1,
    });
    expect(result).toBe("superseded");
    expect(calls[0]?.sql).toHaveLength(1);
    expect(calls[0]?.sql[0]).toContain("stream_id = $3 AND next_index = $4");
  });

  it("resetUpload is superseded when the token moved", async () => {
    const { core } = scriptedCore();
    expect(await resetUpload(core, SCOPE, { uploadId: "u1", streamId: STREAM })).toBe("superseded");
  });

  it("commitCaptureFile is superseded when the upload's token moved", async () => {
    const { core } = scriptedCore((sql) => {
      if (sql.includes("FOR UPDATE OF m"))
        return [{ id: "r1", site_id: SCOPE.siteId, robot_run_id: RUN_ID }];
      if (sql.includes("SELECT state, file_id")) return [{ state: "listed", file_id: "img-0001" }];
      return undefined;
    });
    expect(
      await commitCaptureFile(core, live, SCOPE, {
        uploadId: "u1",
        streamId: STREAM,
        captureId: "c1",
      }),
    ).toBe("superseded");
  });

  it("commitCaptureFile answers lost when the capture was declared lost meanwhile", async () => {
    const { core } = scriptedCore((sql) => {
      if (sql.includes("FOR UPDATE OF m"))
        return [{ id: "r1", site_id: SCOPE.siteId, robot_run_id: RUN_ID }];
      if (sql.includes("SELECT state, file_id")) return [{ state: "lost", file_id: "img-0001" }];
      return undefined;
    });
    expect(
      await commitCaptureFile(core, live, SCOPE, {
        uploadId: "u1",
        streamId: STREAM,
        captureId: "c1",
      }),
    ).toBe("lost");
  });
});

describe("openUpload", () => {
  it("refuses a data file of an unknown run", async () => {
    const { core } = scriptedCore();
    expect(
      await openUpload(core, SCOPE, {
        robotRunId: RUN_ID,
        fileId: "img-0001",
        kind: "capture",
        streamId: STREAM,
      }),
    ).toEqual({ refused: "UNKNOWN_RUN" });
  });

  it("refuses a data file no manifest lists", async () => {
    const { core } = scriptedCore((sql) =>
      sql.includes("FROM app.mission_runs") ? [{ id: "r1" }] : undefined,
    );
    expect(
      await openUpload(core, SCOPE, {
        robotRunId: RUN_ID,
        fileId: "img-0009",
        kind: "capture",
        streamId: STREAM,
      }),
    ).toEqual({ refused: "NOT_LISTED" });
  });
});

describe("acceptManifest", () => {
  const base = {
    uploadId: "u1",
    streamId: STREAM,
    siteId: SCOPE.siteId,
    sha256: Buffer.alloc(32),
    size: 100,
    fileId: "manifest.abc",
    writeObject: () => Promise.resolve(),
  };

  it("refuses a new run with no kit attached, writing nothing, and resets the upload", async () => {
    const { core, calls } = scriptedCore((sql) =>
      sql.startsWith("UPDATE app.upload_files SET next_index = 0") ? [{ id: "u1" }] : undefined,
    );
    const result = await acceptManifest(core, live, SCOPE, { ...base, manifest: manifest() });
    expect(result).toEqual({ refused: "SENSOR_NOT_ATTACHED" });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.sql.some((q) => q.includes("INSERT INTO app.mission_runs"))).toBe(false);
    expect(calls[1]?.sql[0]).toContain("SET next_index = 0");
  });
});

describe("sweepStale", () => {
  it("passes the idle time in seconds", async () => {
    const seen: unknown[][] = [];
    const client = {
      query: (_sql: string, params: unknown[] = []) => {
        seen.push(params);
        return Promise.resolve([{ out_tenant_id: SCOPE.tenantId, out_upload_id: "u1" }]);
      },
      close: () => Promise.resolve(),
    } as unknown as DedicatedClient;
    expect(await sweepStale(client, 86_400)).toEqual([
      { tenantId: SCOPE.tenantId, uploadId: "u1" },
    ]);
    expect(seen[0]).toEqual([86_400]);
  });
});
