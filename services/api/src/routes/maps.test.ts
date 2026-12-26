// Synthetic test data: tenants, sites, people, IDs and hashes are not real
// (CLAUDE.md §5.2). The graph files are the real reduced fixtures in
// packages/shared/fixtures/maps.
/**
 * The F-13 map routes over the in-memory database (plan P3): the request shape
 * and file-name rule, the graph refusals and warnings on fixtures A and C, the
 * 4 MiB graph limit, each site-check reason's problem type, the signed upload,
 * no upload for the current Map's cloud, the reads and the graph export. The
 * same SQL against PostgreSQL is in test/db/maps.int.test.ts.
 */
import { readFileSync } from "node:fs";
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import type { Grant } from "@humanagi/shared/access";
import { MemoryLiveBus, type LiveEvent } from "@humanagi/shared/live";
import { encodeLiveEvent } from "@humanagi/shared/live/schema";
import { MAX_GRAPH_FILE_BYTES } from "@humanagi/shared/maps";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { SiteCheckReason } from "../db/maps.js";
import { buildServer } from "../server.js";
import { FakeDb, fakeTenantSession, TEST_AUTH } from "../testing/fakes.js";

const SITE = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e01";
const OTHER_SITE = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e02";
const CURRENT_MAP = "3a000000-0000-4000-8000-000000000001";
const IMPORT = "1c000000-0000-4000-8000-000000000001";
const NOW = new Date("2026-12-23T10:00:00Z");
const PCD_SHA = "ab".repeat(32);
const FIXTURES = new URL("../../../../packages/shared/fixtures/maps/", import.meta.url);
const graphFile = (name: string): Buffer => readFileSync(new URL(`${name}/graph.json`, FIXTURES));
const OBJECT_STORE = {
  endpoint: "https://objectstore:9000",
  bucket: "humanagi",
  accessKey: "access-synthetic",
  secretKey: "secret-synthetic",
};

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

interface State {
  reasons: SiteCheckReason[];
  /** The current Map's base SHA-256 (hex), if the site has one. */
  currentSha?: string;
  inserts: unknown[][];
  cancellable: boolean;
  /** The import's state for POST …/uploaded. */
  importState: string;
  /** Jobs queued through app.job_enqueue: [queue, data, options]. */
  jobs: unknown[][];
  /** P5: the INSERTs make-current ran. */
  copies: string[];
  /** Another import of the site was recorded meanwhile: the INSERT meets the unique index. */
  raced?: boolean;
}

async function start(opts: { objectStore?: boolean; maxPcdBytes?: number } = {}) {
  const db = new FakeDb();
  const bus = new MemoryLiveBus(encodeLiveEvent);
  const events: LiveEvent[] = [];
  bus.subscribe(
    (e) => events.push(e),
    () => undefined,
  );
  db.audits = [];
  const state: State = {
    reasons: [],
    inserts: [],
    cancellable: true,
    importState: "awaiting_upload",
    jobs: [],
    copies: [],
  };
  db.onQuery = (text, params) => {
    if (text.includes("app.current_grants()")) return undefined;
    if (text.includes("FROM app.sites WHERE id"))
      return params[0] === SITE ? [{ "?column?": 1 }] : [];
    if (text.includes("app.map_site_checks")) return [{ reasons: state.reasons }];
    if (text.includes("app.tenant_people()")) {
      return [{ started_by: "Ana Example", created_at: new Date("2026-12-23T09:42:00Z") }];
    }
    if (text.includes("JOIN app.map_versions v ON v.id = m.current_version_id")) {
      return state.currentSha === undefined
        ? []
        : [{ map_id: CURRENT_MAP, sha256: Buffer.from(state.currentSha, "hex") }];
    }
    if (text.includes("INSERT INTO app.map_imports")) {
      if (state.raced) throw Object.assign(new Error("duplicate key"), { code: "23505" });
      state.inserts.push(params);
      return [];
    }
    // F-14a: the site's current periods.
    if (text.includes("FROM app.site_map_periods")) {
      return [{ number: 1, map_id: CURRENT_MAP, current_from: new Date("2026-12-20T08:00:00Z") }];
    }
    // P5: make-current and the cloud export.
    if (text.includes("FROM app.site_maps WHERE site_id = $1 FOR UPDATE")) {
      return params[0] === SITE ? [{ current_map_id: CURRENT_MAP, next_version: 3 }] : [];
    }
    if (text.includes("FROM app.map_versions v JOIN app.maps m ON m.id = v.map_id")) {
      if (params[1] === 1)
        return [
          { id: "4b000000-0000-4000-8000-000000000000", map_id: CURRENT_MAP, current: false },
        ];
      if (params[1] === 2)
        return [{ id: "4b000000-0000-4000-8000-000000000001", map_id: CURRENT_MAP, current: true }];
      return [];
    }
    if (text.includes("SELECT v.id, b.object_key, b.file_name, b.sha256")) {
      return params[1] === 2
        ? [
            {
              id: "4b000000-0000-4000-8000-000000000001",
              object_key: "t/x/bases/b.pcd",
              file_name: "site-c.pcd",
              sha256: Buffer.from(PCD_SHA, "hex"),
            },
          ]
        : [];
    }
    if (
      text.startsWith("INSERT INTO app.map_versions") ||
      text.includes("INSERT INTO app.route_")
    ) {
      state.copies.push(text.split("(")[0] ?? "");
      return [];
    }
    if (text.includes("UPDATE app.map_imports SET state = 'verifying'")) {
      if (params[0] !== IMPORT || state.importState !== "awaiting_upload") return [];
      state.importState = "verifying";
      return [{ id: IMPORT }];
    }
    if (text.includes("SELECT state FROM app.map_imports WHERE id")) {
      return params[0] === IMPORT ? [{ state: state.importState }] : [];
    }
    if (text.includes("app.job_enqueue")) {
      state.jobs.push(params);
      return [{ id: "9b000000-0000-4000-8000-000000000001" }];
    }
    if (text.includes("UPDATE app.map_imports SET job_id")) return [];
    if (text.includes("UPDATE app.map_imports SET state = 'cancelled'")) {
      return state.cancellable && params[0] === IMPORT ? [{ incoming_key: "k" }] : [];
    }
    if (text.includes("FROM app.map_imports i LEFT JOIN app.map_versions v")) {
      return params[0] === IMPORT
        ? [
            {
              id: IMPORT,
              state: "failed",
              failure_reason: "frame_mismatch",
              failure_detail: { nodes: [3, 4] },
              version_number: null,
            },
          ]
        : [];
    }
    if (text.includes("FROM app.maps m")) {
      return [
        {
          id: CURRENT_MAP,
          robot_map_id: null,
          robot_graph_id: null,
          replaced_by_map_id: null,
          current_version: 2,
          is_current: true,
          versions: [
            {
              number: 2,
              origin: "import",
              createdAt: "2026-12-23T09:00:00.123456+00:00",
              createdBy: "0e000000-0000-4000-8000-000000000001",
            },
          ],
        },
      ];
    }
    if (text.includes("FROM app.map_versions v JOIN app.map_bases b")) {
      return params[1] === 2
        ? [
            {
              id: "4b000000-0000-4000-8000-000000000001",
              number: 2,
              map_id: CURRENT_MAP,
              origin: "import",
              made_current_from: null,
              graph_header: {
                graph_id: null,
                graph_name: null,
                map_id: null,
                map_name: null,
                next_node_id: null,
              },
              edge_settings: null,
              warnings: [{ code: "identity_missing", detail: "x" }],
              settings: { assumed_robot_speed_mps: 0.5 },
              findings: null,
              graph_file_name: "graph.json",
              graph_file_key: "t/x/graphs/g.json",
              base_file_name: "cloud.pcd",
              base_size: "1666840",
              base_sha256: Buffer.from(PCD_SHA, "hex"),
              base_points: 138882,
              base_key: "t/x/bases/b.pcd",
              node_count: 38,
              edge_count: 48,
              blind_edges: [[0, 1]],
              speed_edges: [{ a: 1, b: 2, speed: 0.5 }],
              grid: {
                state: "ready",
                warnings: [],
                object_key: "t/x/grids/g.png",
                width: 100,
                height: 80,
                resolution_m: 0.05,
                origin_x: -2.5,
                origin_y: -1.0,
                ground_key: "t/x/grids/g-ground.bin",
              },
            },
          ]
        : [];
    }
    if (text.includes("SELECT graph_file_name, graph_file_key FROM app.map_versions")) {
      return params[1] === 2
        ? [{ graph_file_name: "site-c.json", graph_file_key: "t/x/graphs/g.json" }]
        : [];
    }
    return [];
  };
  const tenantId = db.addTenant("Tenant (synthetic)").tenantId;
  app = await buildServer({
    config: { nodeEnv: "production", auth: TEST_AUTH },
    db,
    live: { bus },
    logger: createLogger("api", new Writable({ write: (_c, _e, cb) => cb() })),
    now: () => NOW,
    ...(opts.objectStore === false ? {} : { objectStore: OBJECT_STORE }),
    ...(opts.maxPcdBytes === undefined ? {} : { maps: { maxPcdBytes: opts.maxPcdBytes } }),
  });
  await app.ready();
  const headers = (grants: Grant[]) =>
    fakeTenantSession(db, { tenantId, grants, now: NOW }).headers;
  const manager = headers([{ role: "site_manager", siteId: SITE }]);
  const viewer = headers([{ role: "viewer", siteId: SITE }]);
  const send = (
    method: "GET" | "POST" | "DELETE",
    url: string,
    payload?: unknown,
    as: Record<string, string> = manager,
  ) =>
    (app as FastifyInstance).inject({
      method,
      url,
      headers: as,
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  return { db, state, tenantId, send, viewer, events };
}

function body(graph: Buffer = graphFile("site-c"), pcd: Record<string, unknown> = {}) {
  return {
    pcd: { fileName: "cloud.pcd", size: 1_666_840, sha256: PCD_SHA, points: 138_882, ...pcd },
    graph: { fileName: "graph.json", fileBase64: graph.toString("base64") },
  };
}

const IMPORTS = `/v1/sites/${SITE}/map-imports`;

interface ProblemBody {
  type: string;
  status: number;
  detail?: string;
  reasons?: { code: string; detail: string; nodes?: number[] }[];
}

describe("POST …/map-imports", () => {
  it("records a new cloud's import and signs one PUT of its size to its incoming key", async () => {
    const { db, state, tenantId, send } = await start();
    const res = await send("POST", IMPORTS, body());
    expect(res.statusCode).toBe(201);
    const out = res.json<{
      importId: string;
      state: string;
      upload: { url: string; method: string; headers: Record<string, string> };
      warnings: { code: string }[];
    }>();
    expect(out.state).toBe("awaiting_upload");
    expect(out.warnings.map((w) => w.code)).toEqual(["identity_missing"]);
    const insert = state.inserts[0] ?? [];
    const mapId = insert[2] as string;
    expect(mapId).not.toBe(CURRENT_MAP);
    const key = `t/${tenantId}/sites/${SITE}/maps/${mapId}/incoming/${out.importId}.pcd`;
    expect(insert[0]).toBe(out.importId);
    expect(insert[7]).toBe(key);
    expect(out.upload.method).toBe("PUT");
    expect(out.upload.headers).toEqual({ "content-type": "application/octet-stream" });
    expect(out.upload.url.startsWith(`/files/humanagi/${key}?`)).toBe(true);
    const p = new URL(out.upload.url, "https://console.example").searchParams;
    expect(p.get("X-Amz-SignedHeaders")).toBe("content-length;content-type;host");
    expect(p.get("X-Amz-Expires")).toBe("900");
    expect(db.audits).toEqual([
      expect.objectContaining({
        action: "maps.import.requested",
        stage: "requested",
        target: { kind: "map_import", id: out.importId },
      }),
    ]);
  });

  it("signs no upload for the current Map's cloud and imports into that Map", async () => {
    const { state, send } = await start();
    state.currentSha = PCD_SHA;
    const res = await send("POST", IMPORTS, body(graphFile("site-c-header")));
    expect(res.statusCode).toBe(201);
    expect(res.json<{ upload: unknown; warnings: unknown[] }>()).toMatchObject({
      upload: null,
      warnings: [],
    });
    expect(state.inserts[0]?.[2]).toBe(CURRENT_MAP);
    expect(state.inserts[0]?.[7]).toBeNull();
  });

  it("answers site A's graph with its warnings", async () => {
    const { send } = await start();
    const res = await send("POST", IMPORTS, body(graphFile("site-a")));
    expect(res.statusCode).toBe(201);
    expect(res.json<{ warnings: { code: string }[] }>().warnings.map((w) => w.code)).toEqual([
      "identity_missing",
      "graph_islands",
    ]);
  });

  it("refuses a file name outside the rule, and an unknown field, as invalid requests", async () => {
    const { send } = await start();
    const badName = await send("POST", IMPORTS, body(undefined, { fileName: "../cloud.pcd" }));
    expect(badName.statusCode).toBe(400);
    const wrongExtension = await send("POST", IMPORTS, body(undefined, { fileName: "cloud.json" }));
    expect(wrongExtension.statusCode).toBe(400);
    const extra = await send("POST", IMPORTS, { ...body(), note: "x" });
    expect(extra.statusCode).toBe(400);
    const badSha = await send("POST", IMPORTS, body(undefined, { sha256: "AB".repeat(32) }));
    expect(badSha.statusCode).toBe(400);
  });

  it("refuses a graph the platform cannot represent, naming the nodes, and stores nothing", async () => {
    const { db, state, send } = await start();
    const graph = JSON.parse(graphFile("site-c").toString("utf8")) as {
      graph: { id: number; neighbors: number[] }[];
    };
    const first = graph.graph[0];
    if (first === undefined) throw new Error("empty fixture");
    first.neighbors.push(9999);
    const res = await send("POST", IMPORTS, body(Buffer.from(JSON.stringify(graph))));
    expect(res.statusCode).toBe(422);
    const problem = res.json<ProblemBody>();
    expect(problem.type).toBe("urn:humanagi:problem:map-import-refused");
    expect(problem.reasons?.map((r) => r.code)).toEqual(["bad_neighbour"]);
    expect(problem.reasons?.[0]?.nodes).toContain(first.id);
    expect(state.inserts).toEqual([]);
    expect(db.audits).toEqual([]);
  });

  it("refuses a graph that is not base64 or not JSON as graph_invalid", async () => {
    const { send } = await start();
    const notBase64 = body();
    notBase64.graph.fileBase64 = "not base64!";
    const a = await send("POST", IMPORTS, notBase64);
    expect(a.json<ProblemBody>().reasons?.map((r) => r.code)).toEqual(["graph_invalid"]);
    const b = await send("POST", IMPORTS, body(Buffer.from("{")));
    expect(b.json<ProblemBody>().reasons?.map((r) => r.code)).toEqual(["graph_invalid"]);
  });

  it("accepts a decoded graph of exactly 4 MiB and refuses one byte more (graph_too_large)", async () => {
    const { send } = await start();
    const source = graphFile("site-c");
    const pad = (size: number) => Buffer.concat([source, Buffer.alloc(size - source.length, 0x20)]);
    const exact = await send("POST", IMPORTS, body(pad(MAX_GRAPH_FILE_BYTES)));
    expect(exact.statusCode).toBe(201);
    const over = await send("POST", IMPORTS, body(pad(MAX_GRAPH_FILE_BYTES + 1)));
    expect(over.statusCode).toBe(422);
    expect(over.json<ProblemBody>().reasons?.map((r) => r.code)).toEqual(["graph_too_large"]);
  });

  it("refuses a point cloud over the configured limit (pcd_too_large)", async () => {
    const { send } = await start({ maxPcdBytes: 1_000_000 });
    const res = await send("POST", IMPORTS, body());
    expect(res.statusCode).toBe(422);
    expect(res.json<ProblemBody>().reasons?.map((r) => r.code)).toEqual(["pcd_too_large"]);
  });

  it("answers an import in flight alone, with 409 naming who started it and when", async () => {
    const { state, send } = await start();
    state.reasons = ["import_in_progress"];
    const res = await send("POST", IMPORTS, body(Buffer.from("{")));
    expect(res.statusCode).toBe(409);
    const problem = res.json<ProblemBody>();
    expect(problem.type).toBe("urn:humanagi:problem:import-in-progress");
    expect(problem.detail).toBe("Started by Ana Example at 2026-12-23T09:42:00.000Z.");
    expect(problem).not.toHaveProperty("reasons");
  });

  it("answers a race with another import as 409, still naming who started it", async () => {
    const { state, send } = await start();
    state.raced = true;
    const res = await send("POST", IMPORTS, body());
    expect(res.statusCode).toBe(409);
    expect(res.json<ProblemBody>().detail).toBe(
      "Started by Ana Example at 2026-12-23T09:42:00.000Z.",
    );
  });

  it.each<SiteCheckReason>([
    "map_on_other_site",
    "replaced_map",
    "map_id_conflict",
    "second_graph",
  ])("maps %s to a map-import-refused reason", async (reason) => {
    const { state, send } = await start();
    state.reasons = [reason];
    const res = await send("POST", IMPORTS, body());
    expect(res.statusCode).toBe(422);
    expect(res.json<ProblemBody>().reasons?.map((r) => r.code)).toEqual([reason]);
    expect(state.inserts).toEqual([]);
  });

  it("gives every refusal together, the graph's first, and already_current only alone", async () => {
    const { state, send } = await start();
    state.reasons = ["replaced_map", "already_current"];
    const together = await send("POST", IMPORTS, body(Buffer.from("{")));
    expect(together.statusCode).toBe(422);
    expect(together.json<ProblemBody>().reasons?.map((r) => r.code)).toEqual([
      "graph_invalid",
      "replaced_map",
    ]);
    state.reasons = ["already_current"];
    const current = await send("POST", IMPORTS, body());
    expect(current.statusCode).toBe(409);
    expect(current.json<ProblemBody>().type).toBe("urn:humanagi:problem:already-current");
  });

  it("answers 403 at a site the person has no grant at, and to a viewer", async () => {
    const { send, viewer } = await start();
    const other = await send("POST", `/v1/sites/${OTHER_SITE}/map-imports`, body());
    expect(other.statusCode).toBe(403);
    const asViewer = await send("POST", IMPORTS, body(), viewer);
    expect(asViewer.statusCode).toBe(403);
  });

  it("answers 503 for a new cloud when no object storage is configured", async () => {
    const { state, send } = await start({ objectStore: false });
    const res = await send("POST", IMPORTS, body());
    expect(res.statusCode).toBe(503);
    expect(state.inserts).toEqual([]);
  });
});

describe("POST …/map-imports/{importId}/uploaded (P4)", () => {
  it("starts verification once: queues map.import with a 30-minute deadline, audited", async () => {
    const { db, state, send, viewer } = await start();
    const res = await send("POST", `${IMPORTS}/${IMPORT}/uploaded`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ importId: IMPORT, state: "verifying" });
    expect(state.jobs).toHaveLength(1);
    const [queue, data, options] = state.jobs[0] as [string, string, string];
    expect(queue).toBe("map.import");
    expect(JSON.parse(data)).toEqual({
      importId: IMPORT,
      requestedBy: expect.any(String) as unknown,
    });
    expect(JSON.parse(options)).toEqual({
      uniqueKey: `map-import:${IMPORT}`,
      expireInSeconds: 1800,
    });
    expect(db.audits).toEqual([
      expect.objectContaining({
        action: "maps.import.uploaded",
        target: { kind: "map_import", id: IMPORT },
        details: { site_id: SITE },
      }),
    ]);
    // A second call answers the state and queues nothing.
    const again = await send("POST", `${IMPORTS}/${IMPORT}/uploaded`);
    expect(again.json()).toEqual({ importId: IMPORT, state: "verifying" });
    expect(state.jobs).toHaveLength(1);
    expect(db.audits).toHaveLength(1);
    expect((await send("POST", `${IMPORTS}/${SITE}/uploaded`)).statusCode).toBe(404);
    expect(
      (await send("POST", `${IMPORTS}/${IMPORT}/uploaded`, undefined, viewer)).statusCode,
    ).toBe(403);
  });
});

describe("DELETE and GET …/map-imports/{importId}", () => {
  it("cancels an import awaiting its upload, with its audit row; 404 otherwise", async () => {
    const { db, state, send } = await start();
    const res = await send("DELETE", `${IMPORTS}/${IMPORT}`);
    expect(res.statusCode).toBe(204);
    expect(db.audits).toEqual([
      expect.objectContaining({
        action: "maps.import.cancelled",
        target: { kind: "map_import", id: IMPORT },
      }),
    ]);
    state.cancellable = false;
    expect((await send("DELETE", `${IMPORTS}/${IMPORT}`)).statusCode).toBe(404);
  });

  it("reads an import's state and failure", async () => {
    const { send, viewer } = await start();
    const res = await send("GET", `${IMPORTS}/${IMPORT}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      importId: IMPORT,
      state: "failed",
      failureReason: "frame_mismatch",
      failureDetail: { nodes: [3, 4] },
      versionNumber: null,
    });
    expect((await send("GET", `${IMPORTS}/${IMPORT}`, undefined, viewer)).statusCode).toBe(403);
    expect((await send("GET", `${IMPORTS}/${SITE}`)).statusCode).toBe(404);
  });
});

describe("the map reads", () => {
  it("lists the site's maps to a viewer, the current one first", async () => {
    const { send, viewer } = await start();
    const res = await send("GET", `/v1/sites/${SITE}/maps`, undefined, viewer);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      currentMapId: CURRENT_MAP,
      periods: [{ number: 1, mapId: CURRENT_MAP, currentFrom: "2026-12-20T08:00:00.000Z" }],
      maps: [
        {
          id: CURRENT_MAP,
          robotMapId: null,
          robotGraphId: null,
          replacedBy: null,
          currentVersion: 2,
          versions: [
            {
              number: 2,
              origin: "import",
              note: null,
              createdAt: "2026-12-23T09:00:00.123Z",
              createdBy: "0e000000-0000-4000-8000-000000000001",
            },
          ],
        },
      ],
    });
  });

  it("reads a version with its base, its grid's signed link and its edge lists", async () => {
    const { send, viewer } = await start();
    const res = await send("GET", `/v1/sites/${SITE}/map-versions/2`, undefined, viewer);
    expect(res.statusCode).toBe(200);
    const v = res.json<Record<string, unknown> & { grid: { url: string } }>();
    expect(v).toMatchObject({
      number: 2,
      mapId: CURRENT_MAP,
      base: { fileName: "cloud.pcd", size: 1_666_840, sha256: PCD_SHA, points: 138_882 },
      nodeCount: 38,
      edgeCount: 48,
      blindEdges: [{ a: 0, b: 1 }],
      speedEdges: [{ a: 1, b: 2, speed: 0.5 }],
      graphHeader: { graphId: null, mapId: null, nextNodeId: null },
    });
    expect(v.grid.url.startsWith("/files/humanagi/t/x/grids/g.png?")).toBe(true);
    // F-15a: the ground index behind its own signed link, and the version's settings.
    expect(
      (v.grid as unknown as { groundUrl: string }).groundUrl.startsWith(
        "/files/humanagi/t/x/grids/g-ground.bin?",
      ),
    ).toBe(true);
    expect(v).toMatchObject({ settings: { assumedRobotSpeedMps: 0.5 }, findings: null });
    expect((await send("GET", `/v1/sites/${SITE}/map-versions/3`)).statusCode).toBe(404);
  });

  it("signs the graph export under its original file name", async () => {
    const { send, viewer } = await start();
    const res = await send(
      "GET",
      `/v1/sites/${SITE}/map-versions/2/export/graph`,
      undefined,
      viewer,
    );
    expect(res.statusCode).toBe(200);
    const url = res.json<{ url: string }>().url;
    expect(url.startsWith("/files/humanagi/t/x/graphs/g.json?")).toBe(true);
    expect(new URL(url, "https://c.example").searchParams.get("response-content-disposition")).toBe(
      'attachment; filename="site-c.json"',
    );
  });
});

describe("make-current and the cloud export (P5)", () => {
  it("makes version 1 current again under the next number, copying its rows, audited", async () => {
    const { db, state, send, viewer, events, tenantId } = await start();
    const res = await send("POST", `/v1/sites/${SITE}/map-versions/1/make-current`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ number: 3 });
    // F-14a: the new version's current period, and site.maps.changed on commit.
    expect(state.copies.length).toBeGreaterThan(0);
    expect(events).toEqual([
      expect.objectContaining({ type: "site.maps.changed", tenantId, siteId: SITE }),
    ]);
    expect(state.copies.map((c) => c.trim())).toEqual([
      "INSERT INTO app.map_versions",
      "INSERT INTO app.route_nodes",
      "INSERT INTO app.route_edges",
    ]);
    expect(db.audits).toEqual([
      expect.objectContaining({
        action: "maps.version.made_current",
        target: { kind: "map_version", id: expect.any(String) as unknown },
        details: { site_id: SITE, map_id: CURRENT_MAP, from_number: 1, new_number: 3 },
      }),
    ]);
    expect(
      (await send("POST", `/v1/sites/${SITE}/map-versions/1/make-current`, undefined, viewer))
        .statusCode,
    ).toBe(403);
  });

  it("refuses the current version (already-current), an import in flight, and an unknown version", async () => {
    const { state, send } = await start();
    const current = await send("POST", `/v1/sites/${SITE}/map-versions/2/make-current`);
    expect(current.statusCode).toBe(409);
    expect(current.json<ProblemBody>().type).toMatch(/already-current$/);
    expect((await send("POST", `/v1/sites/${SITE}/map-versions/9/make-current`)).statusCode).toBe(
      404,
    );
    state.reasons = ["import_in_progress"];
    const busy = await send("POST", `/v1/sites/${SITE}/map-versions/1/make-current`);
    expect(busy.statusCode).toBe(409);
    expect(busy.json<ProblemBody>().type).toMatch(/import-in-progress$/);
    expect(state.copies).toEqual([]);
  });

  it("signs the cloud export as a download under its original file name, audited first", async () => {
    const { db, send, viewer } = await start();
    const res = await send("POST", `/v1/sites/${SITE}/map-versions/2/export/cloud`);
    expect(res.statusCode).toBe(200);
    const url = new URL(res.json<{ url: string }>().url, "https://c.example");
    expect(url.pathname).toBe("/files/humanagi/t/x/bases/b.pcd");
    expect(url.searchParams.get("response-content-disposition")).toBe(
      'attachment; filename="site-c.pcd"',
    );
    expect(url.searchParams.get("response-content-type")).toBe("application/octet-stream");
    expect(db.audits).toEqual([
      expect.objectContaining({
        action: "maps.cloud.exported",
        details: { site_id: SITE, number: 2, sha256: PCD_SHA },
      }),
    ]);
    // maps.manage only: a viewer may export the graph, not the cloud.
    expect(
      (await send("POST", `/v1/sites/${SITE}/map-versions/2/export/cloud`, undefined, viewer))
        .statusCode,
    ).toBe(403);
    expect((await send("POST", `/v1/sites/${SITE}/map-versions/9/export/cloud`)).statusCode).toBe(
      404,
    );
  });

  it("answers 503 for the cloud export without object storage, recording nothing", async () => {
    const { db, send } = await start({ objectStore: false });
    expect((await send("POST", `/v1/sites/${SITE}/map-versions/2/export/cloud`)).statusCode).toBe(
      503,
    );
    expect(db.audits).toEqual([]);
  });
});
